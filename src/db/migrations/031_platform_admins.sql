-- SCOPE-14: super admins are their own accounts, separate from customer users.
CREATE TABLE IF NOT EXISTS platform_admins (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email                 text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  password_hash         text NOT NULL,
  totp_enc              bytea NOT NULL,                 -- authenticator secret, AES-GCM (TP_SECRET_KEY) bound to the admin id
  totp_last_step        bigint NOT NULL DEFAULT 0,      -- a code (time step) is accepted once
  must_change_password  boolean NOT NULL DEFAULT true,  -- one-time passwords from create/reset
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            text NOT NULL CHECK (length(created_by) <= 254),
  disabled_at           timestamptz,
  last_login_at         timestamptz
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash    bytea PRIMARY KEY,
  admin_id      uuid NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  csrf_token    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_admin_idx ON admin_sessions (admin_id);

ALTER TABLE admin_audit DROP CONSTRAINT IF EXISTS admin_audit_target_kind_check;
ALTER TABLE admin_audit ADD CONSTRAINT admin_audit_target_kind_check CHECK (target_kind IN ('user', 'org', 'run', 'admin'));

CREATE INDEX IF NOT EXISTS runs_created_idx ON runs (created_at DESC, id DESC);

ALTER TABLE rate_events DROP CONSTRAINT IF EXISTS rate_events_kind_check;
ALTER TABLE rate_events ADD CONSTRAINT rate_events_kind_check CHECK (kind IN (
  'login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail', 'api_key_fail_ip', 'domain_check',
  'login_attempt_email', 'login_attempt_ip', 'login_attempt_device', 'signup_notice', 'invite_sender', 'invite_recipient',
  'account_password', 'admin_login_email', 'admin_login_ip', 'admin_password'));
