-- Failed API-key attempts are rate limited per IP, shared by every server.
ALTER TABLE rate_events DROP CONSTRAINT rate_events_kind_check;
ALTER TABLE rate_events ADD CONSTRAINT rate_events_kind_check
  CHECK (kind IN ('login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail', 'api_key_fail_ip'));
