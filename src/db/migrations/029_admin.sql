-- SCOPE-12: suspensions and the super-admin audit log.
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_reason text CHECK (length(suspended_reason) <= 500);
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_by text CHECK (length(suspended_by) <= 254);
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS suspended_reason text CHECK (length(suspended_reason) <= 500);
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS suspended_by text CHECK (length(suspended_by) <= 254);

-- Append-only from the app: the admin API has no route that updates or deletes it.
CREATE TABLE IF NOT EXISTS admin_audit (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  admin_email  text NOT NULL CHECK (length(admin_email) <= 254),
  action       text NOT NULL CHECK (action ~ '^[a-z_]{3,40}$'),
  target_kind  text CHECK (target_kind IN ('user', 'org')),
  target_id    uuid,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS admin_audit_at_idx ON admin_audit (at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_target_idx ON admin_audit (target_id, at DESC);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

-- Account page: password checks (change password / delete account) are rate-limited per user.
ALTER TABLE rate_events DROP CONSTRAINT IF EXISTS rate_events_kind_check;
ALTER TABLE rate_events ADD CONSTRAINT rate_events_kind_check CHECK (kind IN (
  'login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail', 'api_key_fail_ip', 'domain_check',
  'login_attempt_email', 'login_attempt_ip', 'login_attempt_device', 'signup_notice', 'invite_sender', 'invite_recipient',
  'account_password'));
