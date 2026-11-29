-- Phase 9: AI calls per org (rate limit for the magic pencil and planning). Rows older than a day are pruned.
CREATE TABLE IF NOT EXISTS ai_usage (
  id bigserial PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('improve', 'plan')),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_usage_org_idx ON ai_usage (org_id, at DESC);
