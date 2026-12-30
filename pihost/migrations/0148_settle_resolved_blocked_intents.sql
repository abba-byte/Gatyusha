-- Record structured obligations for currently blocked intents.
WITH open_intents AS (
  SELECT n.id,
    jsonb_build_object(
      'hypothesis_ids', COALESCE((
        SELECT jsonb_agg(x.id ORDER BY x.id) FROM (
          SELECT DISTINCT h.id FROM task_hypotheses h
          WHERE h.task_id=n.task_id AND h.state<>'resolved'
            AND (h.assigned_intent_id=n.id OR h.producer_intent_id=n.id)
        ) x
      ),'[]'::jsonb),
      'follow_up_ids', COALESCE((
        SELECT jsonb_agg(x.id ORDER BY x.id) FROM (
          SELECT DISTINCT f.id FROM exploration_nodes f
          WHERE f.task_id=n.task_id AND f.kind='fact'
            AND COALESCE(f.assessment_state,'active')='active'
            AND f.payload#>>'{follow_up,state}' IN('pending','dispatched')
            AND (
              f.payload#>>'{follow_up,intent_id}'=n.id::text
              OR EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=n.id AND e.dst_id=f.id AND e.rel='yields')
            )
        ) x
      ),'[]'::jsonb)
    ) AS blocked_on
  FROM exploration_nodes n
  WHERE n.kind='intent' AND n.state='blocked' AND COALESCE(n.assessment_state,'active')='active'
)
UPDATE exploration_nodes n
SET payload=n.payload || jsonb_build_object('blocked_on',o.blocked_on), updated_at=now()
FROM open_intents o
WHERE n.id=o.id
  AND ((o.blocked_on->'hypothesis_ids')<>'[]'::jsonb OR (o.blocked_on->'follow_up_ids')<>'[]'::jsonb);

-- Historical blocked intents whose produced follow-ups/hypotheses were all resolved
-- by child intents no longer represent pending manual work.
WITH candidates AS (
  SELECT n.id,n.task_id,n.attempts,n.content_version,n.payload
  FROM exploration_nodes n
  WHERE n.kind='intent' AND n.state='blocked' AND COALESCE(n.assessment_state,'active')='active'
    AND EXISTS (
      SELECT 1 FROM exploration_edges e
      JOIN exploration_nodes f ON f.id=e.dst_id AND f.task_id=n.task_id
      WHERE e.src_id=n.id AND e.rel='yields' AND f.kind='fact'
        AND COALESCE(f.assessment_state,'active')='active'
        AND f.payload#>>'{follow_up,state}'='resolved'
    )
    AND NOT EXISTS (
      SELECT 1 FROM task_hypotheses h
      WHERE h.task_id=n.task_id AND h.state<>'resolved'
        AND (h.assigned_intent_id=n.id OR h.producer_intent_id=n.id)
    )
    AND NOT EXISTS (
      SELECT 1 FROM exploration_nodes f
      WHERE f.task_id=n.task_id AND f.kind='fact'
        AND COALESCE(f.assessment_state,'active')='active'
        AND f.payload#>>'{follow_up,state}' IN('pending','dispatched')
        AND (
          f.payload#>>'{follow_up,intent_id}'=n.id::text
          OR EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=n.id AND e.dst_id=f.id AND e.rel='yields')
        )
    )
), updated AS (
  UPDATE exploration_nodes n
  SET state='stopped',blocked_reason=NULL,completed_at=COALESCE(n.completed_at,now()),
      content_version=n.content_version+1,
      payload=n.payload || jsonb_build_object(
        'auto_settled',jsonb_build_object('reason','obligations_resolved_backfill','at',now()),
        'completion_disposition',jsonb_build_object(
          'action','abandon','state','stopped','attempts',n.attempts::text,
          'content_version',(n.content_version+1)::text,
          'reason','阻塞的 follow-up 与假设均已由后继意图解决，自动收口'
        )
      ),
      updated_at=now()
  FROM candidates c
  WHERE n.id=c.id
  RETURNING n.id,n.task_id,n.payload->'auto_settled' AS auto_settled
)
INSERT INTO business_events(business_kind,business_id,event_type,payload)
SELECT 'task',u.task_id::text,'intent_auto_settled',jsonb_build_object('intent_id',u.id,'reason','obligations_resolved_backfill')
FROM updated u;