-- 旧证据版本的独立复核意图应明确标记为 superseded，而不是 requires_review：
-- 它们由新版本复核替代，不再属于需要 Worker 重跑的待处理工作。
UPDATE exploration_nodes n
SET assessment_state='superseded', updated_at=now()
WHERE n.kind='intent'
  AND n.state IN ('blocked','exhausted','stopped')
  AND EXISTS (
    SELECT 1 FROM finding_verifications v JOIN findings f ON f.id=v.finding_id
    WHERE v.review_intent_id=n.id AND v.evidence_version<>f.evidence_version
  );

CREATE OR REPLACE FUNCTION enqueue_finding_verification() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t tasks%ROWTYPE; src bigint; review bigint; v bigint;
BEGIN
 IF current_setting('gatyusha.finding_report_restore',true)='on' THEN RETURN NEW; END IF;
 SELECT * INTO t FROM tasks WHERE id=NEW.task_id;
 IF NOT FOUND OR NEW.task_id IS NULL OR NEW.node_id IS NULL OR t.exploration_id IS NULL OR t.status<>'running' OR t.paused OR t.queued OR t.deleted_at IS NOT NULL OR t.kind<>'pentest' THEN RETURN NEW; END IF;
 SELECT e.src_id INTO src FROM exploration_edges e JOIN exploration_nodes n ON n.id=e.src_id
  WHERE e.dst_id=NEW.node_id AND e.rel='yields' AND n.kind='intent' ORDER BY e.src_id DESC LIMIT 1;
 UPDATE exploration_nodes SET state='blocked',blocked_reason='finding_evidence_changed',assessment_state='superseded' WHERE id IN(SELECT review_intent_id FROM finding_verifications WHERE finding_id=NEW.id AND evidence_version<>NEW.evidence_version AND state IN('pending','running')) AND state IN('open','running');
 UPDATE finding_verifications SET state='superseded',finished_at=now() WHERE finding_id=NEW.id AND state IN('pending','running') AND evidence_version<>NEW.evidence_version;
 INSERT INTO finding_verifications(finding_id,task_id,evidence_version,source_intent_id)
 VALUES(NEW.id,NEW.task_id,NEW.evidence_version,src) ON CONFLICT DO NOTHING RETURNING id INTO v;
 IF v IS NULL THEN RETURN NEW; END IF;
 INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
 VALUES(t.id,t.exploration_id,'intent','open','verification',7,
 '独立复核发现 #'||NEW.id||'：'||COALESCE(NEW.name,NEW.vulnclass),
 jsonb_build_object('summary','读取verification_context，使用独立会话核对发现 #'||NEW.id||' 的前置、基线、证明与负对照。复用同任务会话材料；先读后测，遵守原任务范围和风险门。使用record_fact保存新证据，再submit_finding_verification。无法安全复现则needs_evidence，不宣称漏洞已修复或不成立。不重复report_finding。',
 'verification_id',v,'finding_id',NEW.id,'source_intent_id',src,'scheduling_class','verification',
 'test_key','finding-verification-'||NEW.id||'-'||NEW.evidence_version)) RETURNING id INTO review;
 UPDATE finding_verifications SET review_intent_id=review WHERE id=v;
 INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES(t.exploration_id,NEW.node_id,'derived_from',review) ON CONFLICT DO NOTHING;
 UPDATE findings SET verification_status='pending' WHERE id=NEW.id;
 RETURN NEW;
END $$;