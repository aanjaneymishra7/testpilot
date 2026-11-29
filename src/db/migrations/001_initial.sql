-- Phase 2A initial schema.
-- Isolation by construction: every org-owned row carries org_id, and child rows reference their parent by (id, org_id),
-- so the database itself refuses e.g. a finding whose run belongs to another org.
-- Secrets are never stored in usable form: passwords (scrypt), session tokens, API keys, invite/reset tokens (SHA-256 hashes).

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email LIKE '%_@_%'),
  password_hash     text NOT NULL,                     -- scrypt$N$r$p$salt$hash
  email_verified_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (email);

CREATE TABLE orgs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE sessions (
  token_hash  bytea PRIMARY KEY CHECK (length(token_hash) = 32),   -- SHA-256 of the cookie value
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);

-- Email verification / password reset (one-time, short-lived)
CREATE TABLE auth_tokens (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_tokens_user_idx ON auth_tokens (user_id, purpose);

CREATE TABLE invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email       text NOT NULL CHECK (email = lower(email)),
  role        text NOT NULL CHECK (role IN ('owner', 'member')),
  token_hash  bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  invited_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);

CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  prefix       text NOT NULL CHECK (prefix ~ '^tp_[a-z]+_[A-Za-z0-9]{6}$'),  -- shown in lists, e.g. tp_live_Ab12Cd
  key_hash     bytea NOT NULL UNIQUE CHECK (length(key_hash) = 32),
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  UNIQUE (id, org_id)
);
CREATE INDEX api_keys_org_idx ON api_keys (org_id);

CREATE TABLE domains (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  host            text NOT NULL CHECK (host = lower(host) AND host ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  include_subdomains boolean NOT NULL DEFAULT false,
  token           text NOT NULL CHECK (length(token) >= 32),      -- random, per org + domain
  method          text CHECK (method IN ('dns', 'file')),
  verified_at     timestamptz,
  last_checked_at timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, host),
  UNIQUE (id, org_id)
);

CREATE TABLE runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_by_user uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_key  uuid,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'passed', 'failed', 'error', 'cancelled')),
  target_url   text NOT NULL,
  config       jsonb NOT NULL,                 -- WITHOUT secrets
  secrets_enc  bytea,                          -- test credentials, encrypted (AES-256-GCM); wiped when the run ends
  summary      jsonb,                          -- redacted result (pages, steps, auth status...)
  error        text,
  attempts     int NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  heartbeat_at timestamptz,
  finished_at  timestamptz,
  UNIQUE (id, org_id),
  FOREIGN KEY (created_by_key, org_id) REFERENCES api_keys (id, org_id) ON DELETE SET NULL (created_by_key),
  CHECK (status NOT IN ('passed', 'failed', 'error', 'cancelled') OR (finished_at IS NOT NULL AND secrets_enc IS NULL))
);
CREATE INDEX runs_org_created_idx ON runs (org_id, created_at DESC);
CREATE INDEX runs_active_idx ON runs (status) WHERE status IN ('queued', 'running');

CREATE TABLE findings (
  id       bigserial PRIMARY KEY,
  run_id   uuid NOT NULL,
  org_id   uuid NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical', 'major', 'minor', 'info')),
  type     text NOT NULL,
  url      text,
  message  text NOT NULL,
  details  jsonb,
  FOREIGN KEY (run_id, org_id) REFERENCES runs (id, org_id) ON DELETE CASCADE
);
CREATE INDEX findings_run_idx ON findings (run_id);

CREATE TABLE run_files (
  run_id   uuid NOT NULL,
  org_id   uuid NOT NULL,
  name     text NOT NULL CHECK (name ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$' AND name !~ '(^|/)\.\.?(/|$)'),  -- relative, no ..
  size     bigint NOT NULL CHECK (size >= 0),
  content_type text NOT NULL,
  PRIMARY KEY (run_id, name),
  FOREIGN KEY (run_id, org_id) REFERENCES runs (id, org_id) ON DELETE CASCADE
);
