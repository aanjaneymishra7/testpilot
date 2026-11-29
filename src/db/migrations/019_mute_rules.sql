-- Phase 10 step 5: ignore / mute rules per project. Muted findings stay visible but don't count for status or verdict.
CREATE TABLE IF NOT EXISTS mute_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope       text NOT NULL CHECK (scope IN ('finding', 'page', 'everywhere')),
  type        text NOT NULL,
  path        text,
  fingerprint text,
  reason      text NOT NULL,
  expires_at  timestamptz,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mute_rules_project_idx ON mute_rules (project_id, org_id);
CREATE TABLE IF NOT EXISTS mute_audit (
  id         bigserial PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  rule_id    uuid NOT NULL,
  action     text NOT NULL CHECK (action IN ('created', 'deleted')),
  rule       jsonb NOT NULL,
  by_user    uuid REFERENCES users(id) ON DELETE SET NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mute_audit_project_idx ON mute_audit (project_id, at DESC);
ALTER TABLE findings ADD COLUMN IF NOT EXISTS muted_by uuid;
