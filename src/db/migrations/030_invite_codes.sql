-- SCOPE-13: invite codes created from the super-admin panel (TP_BETA_CODES keeps working alongside).
CREATE TABLE IF NOT EXISTS invite_codes (
  code        text PRIMARY KEY CHECK (code ~ '^[A-Z0-9-]{6,64}$'),
  note        text NOT NULL CHECK (length(note) BETWEEN 1 AND 200),
  max_uses    int CHECK (max_uses BETWEEN 1 AND 100000),
  created_by  text NOT NULL CHECK (length(created_by) <= 254),
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
CREATE INDEX IF NOT EXISTS invite_codes_active_idx ON invite_codes (code) WHERE disabled_at IS NULL;
