-- 180 seconds was still too tight for specialists when the first evidence
-- query and scenario writing happen in the same round. Raise stored copies of
-- the previous default to the new 240-second default; explicit operator
-- overrides are left untouched.
UPDATE strategic_settings
SET config = jsonb_set(config, '{round_seconds}', '240'::jsonb),
    revision = revision + 1
WHERE config->>'round_seconds' = '180';
