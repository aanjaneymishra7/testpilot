-- Phase 6: repo links + PR comment ids for GitLab / Bitbucket (GitHub keeps repo_links / pr_comments).
CREATE TABLE IF NOT EXISTS host_links (
  host text NOT NULL CHECK (host IN ('gitlab', 'bitbucket')),
  repo_key text NOT NULL,                 -- gitlab: "<origin>#<project id>", bitbucket: "<repo uuid>"
  repo_name text NOT NULL,
  base_url text NOT NULL,
  ext_id text NOT NULL,                   -- host's own repo id (gitlab project id / bitbucket "workspace/slug")
  token_enc bytea NOT NULL,               -- access token, encrypted (AAD = link id)
  hook_secret_hash bytea,                 -- sha256 of the webhook secret (gitlab); never stored in clear
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  linked_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (host, repo_key)
);
CREATE TABLE IF NOT EXISTS host_comments (
  host text NOT NULL, repo_key text NOT NULL, pr_number int NOT NULL, comment_id text NOT NULL,
  PRIMARY KEY (host, repo_key, pr_number)
);
