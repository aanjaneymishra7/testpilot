-- Phase 0: AI calls made while a run executes (plans made at run start, element picks, AI checks) count per org too.
ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_kind_check;
ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_kind_check CHECK (kind IN ('improve', 'plan', 'run'));
