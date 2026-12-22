-- Passive claim recording from record_fact: assertions may originate from facts without an owning intent.
ALTER TABLE task_assertions ALTER COLUMN intent_id DROP NOT NULL;
