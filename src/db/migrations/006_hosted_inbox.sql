-- Hosted email OTP inbox. One random address per run; mail is only accepted for registered, unexpired addresses,
-- and is deleted together with the address when the run ends (OTP codes don't outlive the run).
CREATE TABLE inbox_addresses (
  address    text PRIMARY KEY CHECK (address = lower(address) AND length(address) <= 254),
  run_id     uuid NOT NULL,
  org_id     uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id, org_id) REFERENCES runs (id, org_id) ON DELETE CASCADE
);
CREATE INDEX inbox_addresses_run_idx ON inbox_addresses (run_id);
CREATE TABLE inbox_messages (
  id          bigserial PRIMARY KEY,
  address     text NOT NULL REFERENCES inbox_addresses(address) ON DELETE CASCADE,
  from_addr   text NOT NULL CHECK (length(from_addr) <= 1000),
  subject     text NOT NULL CHECK (length(subject) <= 1000),
  body        text NOT NULL CHECK (length(body) <= 65536),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inbox_messages_addr_idx ON inbox_messages (address, received_at);
