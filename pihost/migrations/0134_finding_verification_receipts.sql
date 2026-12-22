-- Independent finding verification must rest on three completed execution receipts
-- (baseline, proof and negative control) from the review intent's current attempt.
ALTER TABLE finding_verifications ADD COLUMN IF NOT EXISTS evidence_receipts jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Keep the strengthened gate when 0127's function already exists; a database
-- that recorded 0127 without applying it gets the function when 0127 runs.
DO $migration$
BEGIN
 IF to_regprocedure('finding_report_verification_passed(bigint,bigint)') IS NOT NULL THEN
  EXECUTE $definition$CREATE OR REPLACE FUNCTION finding_report_verification_passed(fid bigint,version bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
   SELECT EXISTS(SELECT 1 FROM finding_verifications v
    WHERE v.finding_id=fid AND v.evidence_version=version AND v.state='verified'
     AND jsonb_array_length(COALESCE(v.evidence_receipts,'[]'::jsonb))=3
     AND (v.evidence_roles->>'baseline_id') ~ '^[1-9][0-9]*$'
     AND (v.evidence_roles->>'proof_id') ~ '^[1-9][0-9]*$'
     AND (v.evidence_roles->>'control_id') ~ '^[1-9][0-9]*$'
     AND v.evidence_roles->>'baseline_id' NOT IN(v.evidence_roles->>'proof_id',v.evidence_roles->>'control_id')
     AND v.evidence_roles->>'proof_id'<>v.evidence_roles->>'control_id');
  $$$definition$;
 END IF;
END $migration$;

-- Legacy confirmations recorded before receipt snapshots existed are not confirmed evidence.
UPDATE finding_verifications SET state='needs_evidence',
 summary=CASE WHEN btrim(summary)='' THEN '缺少基线/证明/负对照三条有效执行回执，需重新独立复核' ELSE summary END,
 finished_at=COALESCE(finished_at,now())
 WHERE state='verified' AND jsonb_array_length(COALESCE(evidence_receipts,'[]'::jsonb))<>3;

UPDATE findings f SET verification_status='needs_evidence'
 FROM finding_verifications v
 WHERE v.finding_id=f.id AND v.evidence_version=f.evidence_version AND v.state='needs_evidence'
  AND f.verification_status='verified';
