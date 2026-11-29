# Phase 6: GitLab and Bitbucket merge-request testing — scope, threat model, plan

Status: APPROVED 2026-11-20.

Why: Phase 3 only gates GitHub pull requests. Many teams use GitLab (gitlab.com or self-hosted) or Bitbucket Cloud.

## 1. What gets built
1. **A shared "code host" layer**: the GitHub logic from Phase 3 is split out so the safety rules live in one place, with
   one adapter per host:
   - replay de-duplication
   - fork = untrusted
   - repo-link proof file
   - one comment per PR, updated in place
   - status reporting
   - the org lock and the fork cap
2. **GitLab adapter**:
   - project access token per link; the webhook secret token is compared in constant time
   - merge-request events
   - commit statuses (pending/success/failed)
   - one MR note, updated in place
   - self-hosted GitLab allowed only at an https URL that passes the SSRF guard (no private addresses)
3. **Bitbucket Cloud adapter**:
   - workspace access token
   - webhook HMAC (X-Hub-Signature)
   - pull-request events, build statuses, and one PR comment updated in place
4. **Linking**: `POST /orgs/:org/projects/:id/gitlab|bitbucket`. Each host needs the same proof file in the repo
   (`.testpilot.json` with the project id) before a link is accepted.
5. **CI**: the existing CLI already works on any CI. GitLab CI and Bitbucket Pipelines templates are added, with the same
   exit codes.
6. **Dashboard**: the project page shows linked repos for each host.

## 2. Safety rules
- Every Phase 3 rule holds on every host:
  - forged or replayed webhooks are refused
  - MRs/PRs from forks are read-only with no login, and can't seed or accept baselines
  - comment text can't inject markdown, mentions or links
  - a cancelled or unfinished run is never green
- Host tokens are stored encrypted and never returned by the API.
- Self-hosted GitLab URLs go through the same SSRF guard as test targets.

## 3. Threat model (additions)
- **SSRF through a self-hosted GitLab URL** → https only, SSRF-guarded, no redirects to private addresses.
- **Webhook secrets that differ per host** (GitLab: plain token; Bitbucket: HMAC) → constant-time checks, a test for each host.
- **Fork detection that differs per host** (GitLab source vs target project id; Bitbucket source repo uuid) → when in
  doubt, the run is untrusted.
- **Mention and markdown rules that differ per host** (GitLab `@user`, `#123`, `!45` and quick actions like `/close`;
  Bitbucket `@{uuid}`) → a sanitiser per host, with tests.

## 4. Build order (test each part as it's built)
1. Shared code-host layer, with the GitHub tests still passing unchanged
2. GitLab adapter, tested against a local stand-in GitLab
3. Bitbucket adapter, tested against a local stand-in Bitbucket
4. Linking with proof, plus the API and dashboard
5. CI templates
6. Full suite, then a break-it round

## 5. Done when
- [x] All Phase 3 GitHub tests pass unchanged after the refactor
- [x] For GitLab and Bitbucket: forged/replayed hooks refused; fork MRs read-only; one comment updated; statuses correct;
      comment injection neutralised (including GitLab quick actions)
- [x] Self-hosted GitLab URL can't reach private addresses
- [x] One break-it round with nothing high/critical in scope

## 6. Out of scope (later)
Bitbucket Server/Data Center, Azure DevOps, real-device cloud, native apps, AI "is this change intended".

**Open from Phase 5 (not fixed, you didn't ask):**
- MEDIUM: an engine crawl that crashes can hide that engine's regressions.
- 2 LOW: the build fingerprint covers only the launcher file; the verify record's default path depends on the working
  directory.

Recommend fixing these before Phase 6 starts.

Alternatives for Phase 6: AI change classification ("is this visual change intended?"), or an accessibility audit
(WCAG checks beyond Phase 4's mobile checks).
