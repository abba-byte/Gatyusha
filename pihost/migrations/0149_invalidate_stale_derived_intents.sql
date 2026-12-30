-- Active intents derived from a fact/finding that has since become non-active
-- can never be claimed. Reflect that state explicitly and release calibration mappings.
WITH invalidated AS (
  SELECT n.id
  FROM exploration_nodes n
  WHERE n.kind='intent' AND COALESCE(n.assessment_state,'active')='active'
    AND n.state IN('open','paused','running')
    AND EXISTS(
      SELECT 1 FROM exploration_edges e
      JOIN exploration_nodes basis ON basis.id=e.src_id
      WHERE e.dst_id=n.id AND e.rel='derived_from'
        AND basis.kind IN('fact','finding')
        AND COALESCE(basis.assessment_state,'active')<>'active'
    )
), updated AS (
  UPDATE exploration_nodes n
  SET assessment_state='requires_review',
      state=CASE WHEN n.state IN('open','paused') THEN 'blocked' ELSE n.state END,
      blocked_reason=CASE WHEN n.state IN('open','paused') THEN 'evidence_superseded' ELSE n.blocked_reason END,
      content_version=n.content_version+1,
      updated_at=now()
  FROM invalidated i
  WHERE n.id=i.id
  RETURNING n.id
)
DELETE FROM task_calibration_reviews r
USING updated u
WHERE r.review_intent_id=u.id;

DELETE FROM task_calibration_reviews r
USING exploration_nodes n
WHERE r.review_intent_id=n.id
  AND COALESCE(n.assessment_state,'active')<>'active';