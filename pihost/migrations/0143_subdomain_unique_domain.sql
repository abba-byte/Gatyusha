-- A subdomain asset is one hostname: DNS record_type/record_value describe the
-- host, they are not part of its identity. Earlier keys included record_type,
-- so a seed row without a record type and an agent/sync row with e.g. CNAME
-- coexisted and surfaced as two identical subdomains in the asset directory.
-- Merge duplicate subdomain rows into the lowest id, repoint every reference,
-- then key subdomain uniqueness on domain alone.

DROP INDEX IF EXISTS uq_av2_subdomain;

DO $$
DECLARE
  grp RECORD;
  keep_id BIGINT;
  dup_id BIGINT;
  merged RECORD;
  explicit_found BOOLEAN;
  merged_extra JSONB;
BEGIN
  FOR grp IN
    SELECT domain, array_agg(id ORDER BY id) AS ids
    FROM assets
    WHERE type = 'subdomain' AND domain IS NOT NULL AND domain <> ''
    GROUP BY domain
    HAVING count(*) > 1
  LOOP
    keep_id := grp.ids[1];

    SELECT
      (SELECT d.record_type FROM assets d
        WHERE d.id = ANY(grp.ids) AND COALESCE(d.record_type,'') <> ''
        ORDER BY d.id LIMIT 1) AS record_type,
      COALESCE((SELECT ARRAY(
          SELECT DISTINCT v
          FROM assets d, LATERAL unnest(COALESCE(d.record_value,'{}'::text[])) AS v
          WHERE d.id = ANY(grp.ids)
        )), '{}'::text[]) AS record_value,
      (SELECT d.ip FROM assets d
        WHERE d.id = ANY(grp.ids) AND COALESCE(d.ip,'') <> ''
        ORDER BY d.id LIMIT 1) AS ip,
      (SELECT d.c_segment FROM assets d
        WHERE d.id = ANY(grp.ids) AND d.c_segment IS NOT NULL
        ORDER BY d.id LIMIT 1) AS c_segment,
      (SELECT d.icp FROM assets d
        WHERE d.id = ANY(grp.ids) AND COALESCE(d.icp,'') <> ''
        ORDER BY d.id LIMIT 1) AS icp,
      COALESCE(
        (SELECT d.company_id FROM assets d
          WHERE d.id = ANY(grp.ids) AND d.company_source = 'explicit' AND d.company_id IS NOT NULL
          ORDER BY d.id LIMIT 1),
        (SELECT d.company_id FROM assets d
          WHERE d.id = ANY(grp.ids) AND d.company_id IS NOT NULL
          ORDER BY d.id LIMIT 1)
      ) AS company_id,
      COALESCE((SELECT ARRAY(
          SELECT DISTINCT t
          FROM assets d, LATERAL unnest(d.task_ids) AS t
          WHERE d.id = ANY(grp.ids)
        )), '{}'::bigint[]) AS task_ids,
      (SELECT max(d.last_seen) FROM assets d WHERE d.id = ANY(grp.ids)) AS last_seen
    INTO merged;

    explicit_found := EXISTS (
      SELECT 1 FROM assets d
      WHERE d.id = ANY(grp.ids) AND d.company_source = 'explicit' AND d.company_id IS NOT NULL
    );

    merged_extra := '{}'::jsonb;
    FOREACH dup_id IN ARRAY grp.ids LOOP
      merged_extra := merged_extra || COALESCE((SELECT extra FROM assets WHERE id = dup_id), '{}'::jsonb);
    END LOOP;

    UPDATE assets SET
      record_type    = COALESCE(NULLIF(record_type,''), merged.record_type),
      record_value   = merged.record_value,
      ip             = COALESCE(ip, merged.ip),
      c_segment      = COALESCE(c_segment, merged.c_segment),
      icp            = COALESCE(icp, merged.icp),
      company_id     = CASE WHEN explicit_found THEN merged.company_id ELSE COALESCE(company_id, merged.company_id) END,
      company_source = CASE WHEN explicit_found THEN 'explicit' ELSE company_source END,
      task_ids       = merged.task_ids,
      extra          = merged_extra,
      last_seen      = GREATEST(last_seen, merged.last_seen),
      updated_at     = now()
    WHERE id = keep_id;

    FOREACH dup_id IN ARRAY grp.ids[2:] LOOP
      -- task_assets (unique task_id, asset_id)
      INSERT INTO task_assets(task_id, asset_id, rel)
        SELECT task_id, keep_id, rel FROM task_assets WHERE asset_id = dup_id
        ON CONFLICT (task_id, asset_id) DO NOTHING;
      DELETE FROM task_assets WHERE asset_id = dup_id;

      -- task_asset_links (pk task_id, asset_id); prefer agent provenance
      INSERT INTO task_asset_links(task_id, asset_id, source, source_summary, source_node_id, created_at, updated_at)
        SELECT task_id, keep_id, source, source_summary, source_node_id, created_at, updated_at
        FROM task_asset_links WHERE asset_id = dup_id
        ON CONFLICT (task_id, asset_id) DO UPDATE SET
          source = CASE WHEN EXCLUDED.source = 'agent' THEN 'agent' ELSE task_asset_links.source END,
          source_summary = CASE WHEN EXCLUDED.source = 'agent' THEN EXCLUDED.source_summary ELSE task_asset_links.source_summary END,
          source_node_id = COALESCE(EXCLUDED.source_node_id, task_asset_links.source_node_id),
          created_at = LEAST(task_asset_links.created_at, EXCLUDED.created_at),
          updated_at = GREATEST(task_asset_links.updated_at, EXCLUDED.updated_at);
      DELETE FROM task_asset_links WHERE asset_id = dup_id;

      -- exploration_anchors (pk node_id, asset_id)
      INSERT INTO exploration_anchors(node_id, asset_id)
        SELECT node_id, keep_id FROM exploration_anchors WHERE asset_id = dup_id
        ON CONFLICT DO NOTHING;
      DELETE FROM exploration_anchors WHERE asset_id = dup_id;

      -- asset_test_evidence (unique task_id, asset_id, fact_id, receipt_id)
      INSERT INTO asset_test_evidence(task_id, asset_id, fact_id, tool_call_id, receipt_id, receipt, created_at)
        SELECT task_id, keep_id, fact_id, tool_call_id, receipt_id, receipt, created_at
        FROM asset_test_evidence WHERE asset_id = dup_id
        ON CONFLICT DO NOTHING;
      DELETE FROM asset_test_evidence WHERE asset_id = dup_id;

      UPDATE business_systems SET asset_id = keep_id WHERE asset_id = dup_id;
      UPDATE fingerprint_materials SET asset_id = keep_id WHERE asset_id = dup_id;
      UPDATE poc_candidates SET asset_id = keep_id WHERE asset_id = dup_id;

      -- findings.asset_ids is a jsonb array of asset ids without an FK
      UPDATE findings f SET asset_ids = (
        SELECT COALESCE(jsonb_agg(DISTINCT elem), '[]'::jsonb)
        FROM (
          SELECT CASE
            WHEN (e #>> '{}') ~ '^[0-9]+$'
              THEN (CASE WHEN (e #>> '{}')::bigint = dup_id THEN keep_id ELSE (e #>> '{}')::bigint END)::text::jsonb
            ELSE e
          END AS elem
          FROM jsonb_array_elements(f.asset_ids) AS e
        ) s
      )
      WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(f.asset_ids) AS e
        WHERE (e #>> '{}') = dup_id::text
      );

      DELETE FROM assets WHERE id = dup_id;
    END LOOP;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_av2_subdomain_domain ON assets(domain) WHERE type='subdomain';
