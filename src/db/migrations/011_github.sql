-- Phase 3: GitHub App. A repo is linked to one project; webhook deliveries are remembered (no replays);
-- each PR gets ONE comment that is updated; runs remember which commit/PR they report to.
CREATE TABLE repo_links (
  repo_id          bigint PRIMARY KEY,
  repo_full_name   text NOT NULL CHECK (repo_full_name ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  installation_id  bigint NOT NULL,
  project_id       uuid NOT NULL,
  org_id           uuid NOT NULL,
  linked_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON DELETE CASCADE
);
CREATE TABLE webhook_deliveries (delivery_id text PRIMARY KEY CHECK (length(delivery_id) <= 100), received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE pr_comments (repo_id bigint NOT NULL REFERENCES repo_links(repo_id) ON DELETE CASCADE, pr_number int NOT NULL, comment_id bigint NOT NULL, PRIMARY KEY (repo_id, pr_number));
ALTER TABLE runs ADD COLUMN github jsonb;   -- { repoId, sha, pr, fork }
