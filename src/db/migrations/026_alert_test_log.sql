-- Round 30: test-alert limit must survive deleting/re-adding a channel. No FK to alert_channels on purpose.
CREATE TABLE IF NOT EXISTS alert_test_log (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  target_mac  text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alert_test_log_proj_idx ON alert_test_log (project_id, at);
CREATE INDEX IF NOT EXISTS alert_test_log_target_idx ON alert_test_log (org_id, target_mac, at);
