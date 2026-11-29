-- Round 7: rate limits reserve their slot atomically BEFORE doing the work (bursts can't slip through),
-- remembered-browser ("device") cookies so a shared IP or a targeted email lockout doesn't block real users,
-- and email-abuse caps (sign-up notices, invites).
ALTER TABLE rate_events DROP CONSTRAINT rate_events_kind_check;
ALTER TABLE rate_events ADD CONSTRAINT rate_events_kind_check CHECK (kind IN (
  'login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail', 'api_key_fail_ip', 'domain_check',
  'login_attempt_email', 'login_attempt_ip', 'login_attempt_device', 'signup_notice', 'invite_sender', 'invite_recipient'));
CREATE TABLE device_tokens (
  token_hash   bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_tokens_user_idx ON device_tokens (user_id);
