-- Model scheduler issue visible to task progress while upstream retries/cooldown are active.
CREATE TABLE IF NOT EXISTS task_model_scheduler_status (
  task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  state text NOT NULL,
  attempt integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 0,
  message text NOT NULL DEFAULT '',
  last_error text NOT NULL DEFAULT '',
  next_retry_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
