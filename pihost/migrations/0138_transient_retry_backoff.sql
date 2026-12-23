-- Transient model/network failures must not consume the same attempt budget as
-- semantic failures, and retries need a host-side backoff marker.
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ;
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS transient_failures INTEGER NOT NULL DEFAULT 0;

ALTER TABLE finding_report_jobs ADD COLUMN IF NOT EXISTS transient_failures INTEGER NOT NULL DEFAULT 0;
