-- The old 75-second default cut off strategic planning rounds before slow
-- models could finish a strategy_context call plus record_strategy_review.
-- Raise stored copies of the legacy default to the new 180-second default.
-- Explicitly customized values are left untouched.
UPDATE strategic_settings
SET config = jsonb_set(config, '{round_seconds}', '180'::jsonb),
    revision = revision + 1
WHERE config->>'round_seconds' = '75';
