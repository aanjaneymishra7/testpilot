-- Phase 8 (part): audit log of manual plan changes made by operators (support tool). Append-only by convention.
CREATE TABLE IF NOT EXISTS plan_changes (
  id         bigserial PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  from_plan  text NOT NULL,
  to_plan    text NOT NULL,
  by_operator text NOT NULL,
  reason     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_changes_org_idx ON plan_changes (org_id, at DESC);
