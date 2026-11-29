-- Phase 12: scheduled runs, alerts, uptime monitoring, status badge.
CREATE TABLE IF NOT EXISTS project_schedules (
  project_id    uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  every_minutes int  NOT NULL CHECK (every_minutes BETWEEN 60 AND 10080),
  next_at       timestamptz NOT NULL,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  last_error    text
);
CREATE INDEX IF NOT EXISTS project_schedules_due_idx ON project_schedules (next_at);
CREATE TABLE IF NOT EXISTS alert_channels (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('email', 'slack', 'webhook', 'whatsapp')),
  label      text NOT NULL,              -- shown in lists (e.g. a@b.com, hooks.slack.com/…/abc, +91…1234); never the secret part
  target_enc bytea NOT NULL,             -- encrypted address / URL / number (+ webhook signing secret)
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alert_channels_project_idx ON alert_channels (project_id);
CREATE TABLE IF NOT EXISTS alert_outbox (
  id         bigserial PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES alert_channels(id) ON DELETE CASCADE,
  payload    jsonb NOT NULL,
  attempts   int NOT NULL DEFAULT 0,
  next_at    timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz,
  last_error text
);
CREATE INDEX IF NOT EXISTS alert_outbox_due_idx ON alert_outbox (next_at) WHERE sent_at IS NULL;
CREATE TABLE IF NOT EXISTS alert_state (
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source      text NOT NULL,             -- 'runs' or 'uptime:<check id>'
  state       text NOT NULL,             -- 'ok' | 'failing'
  changed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, source)
);
CREATE TABLE IF NOT EXISTS uptime_checks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url         text NOT NULL,
  every_sec   int  NOT NULL CHECK (every_sec BETWEEN 60 AND 3600),
  next_at     timestamptz NOT NULL DEFAULT now(),
  last_ok     boolean, last_status int, last_ms int, last_at timestamptz,
  down_since  timestamptz,
  fails       int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS uptime_checks_due_idx ON uptime_checks (next_at);
CREATE TABLE IF NOT EXISTS uptime_events (
  id       bigserial PRIMARY KEY,
  check_id uuid NOT NULL REFERENCES uptime_checks(id) ON DELETE CASCADE,
  at       timestamptz NOT NULL DEFAULT now(),
  ok       boolean NOT NULL, status int, ms int
);
CREATE INDEX IF NOT EXISTS uptime_events_check_idx ON uptime_events (check_id, at DESC);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS badge_token text UNIQUE;
