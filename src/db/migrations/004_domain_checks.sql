-- Domain re-verification: a verified domain only loses verification after checks have failed for a while
-- (a DNS blip must not break a customer's CI), and verification attempts are rate limited per domain.
ALTER TABLE domains ADD COLUMN failing_since timestamptz;
ALTER TABLE rate_events DROP CONSTRAINT rate_events_kind_check;
ALTER TABLE rate_events ADD CONSTRAINT rate_events_kind_check
  CHECK (kind IN ('login_fail_email', 'login_fail_ip', 'signup_ip', 'reset_mail', 'verify_mail', 'api_key_fail_ip', 'domain_check'));
