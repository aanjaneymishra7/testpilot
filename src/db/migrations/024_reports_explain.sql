-- Phase 13: report branding per org; AI explanations of findings (cached).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS report_brand jsonb;
CREATE TABLE IF NOT EXISTS finding_explanations (
  finding_id bigint PRIMARY KEY REFERENCES findings(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_kind_check;
ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_kind_check CHECK (kind IN ('improve', 'plan', 'run', 'explain'));
