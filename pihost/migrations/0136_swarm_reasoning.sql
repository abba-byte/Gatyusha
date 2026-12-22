-- 0136: swarm exploration board + typed reasoning / proof layers.
-- Reasoning claims are host-validated typed propositions. LLM workers may only
-- submit observed atoms or instantiate a host-owned rule; derivations and
-- acceptance are recomputed deterministically by the host.

CREATE TABLE IF NOT EXISTS reasoning_claims (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  claim_key TEXT NOT NULL,
  predicate TEXT NOT NULL,
  args JSONB NOT NULL DEFAULT '{}'::jsonb,
  scope TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL CHECK (origin IN ('observed', 'derived')),
  status TEXT NOT NULL DEFAULT 'undecided' CHECK (status IN ('accepted', 'rejected', 'undecided')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'stale', 'superseded')),
  fact_id BIGINT,
  receipt_hash TEXT,
  intent_id BIGINT,
  derivations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, claim_key)
);
CREATE INDEX IF NOT EXISTS reasoning_claims_task_state ON reasoning_claims(task_id, state, origin);

CREATE TABLE IF NOT EXISTS reasoning_attacks (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attacker_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, attacker_key, target_key, reason)
);
CREATE INDEX IF NOT EXISTS reasoning_attacks_task_target ON reasoning_attacks(task_id, target_key);

CREATE TABLE IF NOT EXISTS reasoning_obligations (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  goal_key TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'waived')),
  certificate_digest TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  UNIQUE (task_id, goal_key)
);

CREATE TABLE IF NOT EXISTS reasoning_challenges (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  claim_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_fact_id BIGINT,
  intent_id BIGINT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS reasoning_challenges_open ON reasoning_challenges(task_id, claim_key) WHERE state = 'open';

CREATE TABLE IF NOT EXISTS reasoning_certificates (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  goal_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  certificate JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, digest)
);

-- Swarm board: shared pheromone signal and lineage population state.
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS lineage_id TEXT;
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS pheromone DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS visit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS last_visited_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS task_swarm_state (
  task_id BIGINT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  total_scouts INTEGER NOT NULL DEFAULT 6 CHECK (total_scouts BETWEEN 1 AND 32),
  max_scouts INTEGER NOT NULL DEFAULT 16 CHECK (max_scouts BETWEEN 1 AND 32),
  evaporation_seconds INTEGER NOT NULL DEFAULT 900 CHECK (evaporation_seconds BETWEEN 30 AND 86400),
  ucb_exploration DOUBLE PRECISION NOT NULL DEFAULT 1.2 CHECK (ucb_exploration BETWEEN 0 AND 10),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS swarm_lineages (
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  lineage_id TEXT NOT NULL,
  viewpoint TEXT NOT NULL DEFAULT 'general',
  pheromone DOUBLE PRECISION NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  yields INTEGER NOT NULL DEFAULT 0,
  scouts INTEGER NOT NULL DEFAULT 1,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, lineage_id)
);
