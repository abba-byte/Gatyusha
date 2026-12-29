-- Automatically retry failed modeling runs with a bounded attempt chain.
-- The submitted draft stays in business_model_runs and is re-seeded into the retry run.
ALTER TABLE business_model_runs ADD COLUMN IF NOT EXISTS auto_retry_attempt INTEGER NOT NULL DEFAULT 0 CHECK (auto_retry_attempt >= 0);
ALTER TABLE business_model_runs ADD COLUMN IF NOT EXISTS retry_of BIGINT REFERENCES business_model_runs(task_id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS business_model_runs_retry_of ON business_model_runs(retry_of);
