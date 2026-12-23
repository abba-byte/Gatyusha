-- Target aliases discovered by reachability preflight at task intake, plus
-- delivery/submission contract support (derived at runtime from task text).
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS target_aliases JSONB NOT NULL DEFAULT '[]'::jsonb;
