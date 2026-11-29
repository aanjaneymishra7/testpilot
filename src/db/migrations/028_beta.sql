-- SCOPE-11: private beta. Which invite code each new account used (codes themselves live in TP_BETA_CODES), and in-app feedback.
CREATE TABLE IF NOT EXISTS beta_signups (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code    text NOT NULL CHECK (code ~ '^[A-Za-z0-9-]{6,64}$'),
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS beta_signups_code_idx ON beta_signups (code);
CREATE TABLE IF NOT EXISTS feedback (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  email    text NOT NULL,
  org_id   uuid REFERENCES orgs(id) ON DELETE SET NULL,
  page     text NOT NULL CHECK (length(page) <= 300),
  rating   int CHECK (rating BETWEEN 1 AND 5),
  message  text NOT NULL CHECK (length(message) BETWEEN 1 AND 4000),
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feedback_user_idx ON feedback (user_id, at DESC);
CREATE INDEX IF NOT EXISTS feedback_at_idx ON feedback (at DESC);
