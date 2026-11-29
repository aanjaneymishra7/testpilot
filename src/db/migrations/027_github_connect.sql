-- One-click GitHub connect: an owner starts it from a project; GitHub sends them back with ?state=…&code=…&installation_id=….
-- Only the HASH of the state is stored. The row is bound to the person who started it, lives 10 minutes and links once.
-- repos = the repositories in that installation that this person can push to (checked with their own GitHub authorisation).
CREATE TABLE IF NOT EXISTS github_connects (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash      text NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id bigint,
  repos           jsonb,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS github_connects_user_idx ON github_connects (user_id, expires_at);
