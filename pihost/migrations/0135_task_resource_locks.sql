-- Per-task resource semaphores for target tool execution.
-- Rows are lease holders; concurrency is the active row count per (task_id, resource_key).
CREATE TABLE IF NOT EXISTS task_resource_locks (
  id                BIGSERIAL PRIMARY KEY,
  task_id           BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  resource_key      TEXT NOT NULL CHECK (char_length(resource_key) BETWEEN 1 AND 300),
  holder_intent_id  BIGINT REFERENCES exploration_nodes(id) ON DELETE SET NULL,
  holder_token      TEXT NOT NULL UNIQUE,
  tool_key          TEXT,
  acquired_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS task_resource_locks_active_idx
  ON task_resource_locks (task_id, resource_key, expires_at);

CREATE INDEX IF NOT EXISTS task_resource_locks_expires_idx
  ON task_resource_locks (expires_at);
