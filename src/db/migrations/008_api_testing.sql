-- Phase 2B: API specs per org, and API runs in the same runs table / queue.
CREATE TABLE api_specs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  format         text NOT NULL CHECK (format IN ('openapi3', 'swagger2', 'postman')),
  title          text NOT NULL,
  endpoint_count int NOT NULL CHECK (endpoint_count >= 0),
  warnings       jsonb NOT NULL DEFAULT '[]',
  spec_text      text NOT NULL CHECK (octet_length(spec_text) <= 5242880),
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);
CREATE INDEX api_specs_org_idx ON api_specs (org_id, created_at DESC);
ALTER TABLE runs ADD COLUMN kind text NOT NULL DEFAULT 'web' CHECK (kind IN ('web', 'api'));
ALTER TABLE runs ADD COLUMN api_spec_id uuid;
ALTER TABLE runs ADD CONSTRAINT runs_api_spec_fk FOREIGN KEY (api_spec_id, org_id) REFERENCES api_specs (id, org_id) ON DELETE SET NULL (api_spec_id);
