-- 0137: independent-source provenance + quorum policy for convergence certificates.
-- Observed claims remember which model / worker session / lineage produced the
-- underlying fact; proof obligations may require k independent sources.

ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS producer_model TEXT;

ALTER TABLE reasoning_claims ADD COLUMN IF NOT EXISTS source_model TEXT;
ALTER TABLE reasoning_claims ADD COLUMN IF NOT EXISTS source_agent TEXT;
ALTER TABLE reasoning_claims ADD COLUMN IF NOT EXISTS source_lineage TEXT;
ALTER TABLE reasoning_claims ADD COLUMN IF NOT EXISTS source_attempt INTEGER;

ALTER TABLE reasoning_obligations ADD COLUMN IF NOT EXISTS quorum INTEGER NOT NULL DEFAULT 1
  CHECK (quorum BETWEEN 1 AND 8);
ALTER TABLE reasoning_obligations ADD COLUMN IF NOT EXISTS min_models INTEGER NOT NULL DEFAULT 1
  CHECK (min_models BETWEEN 1 AND 8);
ALTER TABLE reasoning_obligations ADD COLUMN IF NOT EXISTS min_lineages INTEGER NOT NULL DEFAULT 1
  CHECK (min_lineages BETWEEN 1 AND 8);
