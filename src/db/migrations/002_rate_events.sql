-- Rate limiting shared by every server (login failures, reset/verification emails...). Rows older than a day are pruned.
CREATE TABLE rate_events (
  id   bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail')),
  key  text NOT NULL CHECK (length(key) <= 300),
  at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rate_events_lookup_idx ON rate_events (kind, key, at);
