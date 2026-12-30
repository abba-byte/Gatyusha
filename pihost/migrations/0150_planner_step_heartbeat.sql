ALTER TABLE task_planner_recovery
  ADD COLUMN IF NOT EXISTS round_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS step_state TEXT,
  ADD COLUMN IF NOT EXISTS step_detail JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE task_planner_recovery
SET round_started_at=COALESCE(round_started_at,updated_at),heartbeat_at=COALESCE(heartbeat_at,updated_at)
WHERE last_outcome='planning';