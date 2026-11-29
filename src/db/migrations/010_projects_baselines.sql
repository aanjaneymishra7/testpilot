-- Phase 3: projects, baselines, per-run diffs and review history.
CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  config      jsonb NOT NULL,                       -- run settings WITHOUT secrets (+ visual: viewports, masks)
  secrets_enc bytea,                                -- login password / TOTP secret, AES-GCM bound to the project id
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);
ALTER TABLE runs ADD COLUMN project_id uuid;
ALTER TABLE runs ADD CONSTRAINT runs_project_fk FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE SET NULL (project_id);
ALTER TABLE runs ADD COLUMN verdict text CHECK (verdict IN ('pass', 'regressions', 'no-baseline'));
CREATE TABLE baseline_items (
  project_id  uuid NOT NULL,
  org_id      uuid NOT NULL,
  key         text NOT NULL CHECK (length(key) <= 500),
  kind        text NOT NULL CHECK (kind IN ('screenshot', 'behaviour')),
  file        text CHECK (file ~ '^[0-9a-f]{64}\.png$'),
  data        jsonb,
  from_run    uuid,
  accepted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, key),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);
CREATE TABLE run_diffs (
  run_id      uuid NOT NULL,
  org_id      uuid NOT NULL,
  key         text NOT NULL CHECK (length(key) <= 500),
  kind        text NOT NULL CHECK (kind IN ('screenshot', 'behaviour')),
  status      text NOT NULL CHECK (status IN ('unchanged', 'changed', 'size-changed', 'new', 'missing', 'regressed', 'improved')),
  ratio       real,
  diff_file   text,
  details     jsonb,
  decision    text CHECK (decision IN ('accepted', 'rejected')),
  decided_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at  timestamptz,
  PRIMARY KEY (run_id, key),
  FOREIGN KEY (run_id, org_id) REFERENCES runs (id, org_id) ON DELETE CASCADE
);
CREATE TABLE baseline_history (
  id         bigserial PRIMARY KEY,
  project_id uuid NOT NULL,
  org_id     uuid NOT NULL,
  key        text NOT NULL,
  action     text NOT NULL CHECK (action IN ('seeded', 'accepted', 'rejected')),
  run_id     uuid,
  by_user    uuid REFERENCES users(id) ON DELETE SET NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);
