-- Business modeling needs a longer wall clock: slow LLM providers can take
-- 20-100s per call, so the old 900s default cut off runs that had already
-- collected evidence. Raise the modeler default run_seconds to match the new
-- 1800s modeling task timeout, preserving any explicit operator override.
UPDATE agents SET run_seconds=1800, updated_at=now() WHERE key='modeler' AND run_seconds=900;
