# TestPilot roadmap

Each phase follows the same process: SCOPE doc → approval → step-by-step build with tests and mutation checks → full test suite → independent break-it round → REVIEW-RESPONSE.md → zip.
Nothing in a phase is built before its SCOPE is approved.

## Phase 0: Security fixes (next)
- Round 25 issues:
  - HIGH: a password can reach the AI as an element label.
  - HIGH: a "Next" button inside a POST delete form gets clicked in aggressive mode.
  - MEDIUM: a step blocked by safe mode is marked passed.
  - MEDIUM: a journey that could not run counts as green.
  - LOW: a timed-out step keeps running.
  - LOW: AI calls during runs are not counted against the org quota.
- Round 24 support-tool lows; the flaky review6 "A3" test.
- Fresh defensive review against the full checklist: auth, sessions, CSRF, Origin checks, account enumeration, API keys, rate limits; tenant isolation (runs, files, findings, projects, baselines); SSRF and egress (redirects, DNS rebinding, IPv4/IPv6, metadata addresses, alternate encodings, every browser request channel); worker/container isolation and secrets delivery; input and resource limits (bodies, specs, evidence, artifacts); file access (traversal, symlinks, retention); secrets and privacy (OTP, redaction, logs, temp files); webhooks (signatures, replay); headers, dependency advisories, unsafe defaults; races (cancel, delete, stale workers, scheduler, DB disconnects).
  - Local fixtures only; every fix gets a regression test.

## Phase 1: Scale-out readiness (from the scalability review)
1. Only one scheduler runs each scheduled job (DB lock). Today, domain re-checks run once per scheduler instance.
2. A total queue cap across all orgs, `TP_MAX_QUEUED_TOTAL`, returning `429 queue_full` with Retry-After.
3. `TP_DB_POOL_MAX` and `TP_DB_STATEMENT_TIMEOUT_MS` settings, with a pool-sizing guide.
4. Graceful shutdown: stop claiming, wait `TP_SHUTDOWN_GRACE_SEC`, then cancel cleanly (never retried).
5. `/healthz`, `/readyz` and a token-guarded `/internal/metrics` (JSON), plus an optional structured log line: queue depth and wait time, running and failed runs, worker heartbeats, DB pool and latency, storage errors. No secrets or run data.
6. Bounded local load test: several workers, many orgs; no run executes twice, per-org limits hold, the queue drains; wait-time numbers are reported, but targets are set per deployment.
7. Artifact storage. **Decision pending**:
   - (a) shared-folder rule plus a startup check
   - (b) a storage interface with a local-disk implementation (recommended)
   - (c) an S3-compatible store (new dependency, needs credentials)
- Measured but not changed unless the evidence says so: the single claim lock, indexes.

## Phase 10: No-AI testing (see SCOPE-10.md)
Step editor · record a test by clicking · import Playwright, Cypress, Gherkin and CSV/Excel tests · automatic form testing · ignore and mute rules.

## Phase 11: Quality checks
Performance and Core Web Vitals with baselines · SEO checks · spelling and broken text · security basics (headers, mixed content, exposed `.env`/`.git`, outdated JS libraries).

## Phase 12: Always-on
Scheduled runs with Slack, email and WhatsApp alerts (WhatsApp needs a Business API account) · uptime monitoring with a status badge.

## Phase 13: Reports and explanations
Done early: the downloadable PDF/HTML run report with watermark. Still to do:
- visual-diff results in the report
- per-org watermark and branding
- video replay of failed steps
- AI explanation of findings

## Phase 14: Wider coverage
- API testing without a spec (learned from the site's own calls).
- Auto-login and OAuth2 for APIs, so tokens are refreshed instead of expiring.
- Self-hosted runner for private and internal APIs.
- Better login testing (2FA, saved sessions).
- Testing from other countries (proxy URL setting; proxies cost money).

## Phase 15: Developer tools
GitHub pull-request comments with screenshots · browser extension.

## Later (before paying customers)
Payment gateway (Razorpay or Stripe) · super-admin panel (separate login, 2FA, read-only by default, audited) · production hosting setup (Dockerfile and CI deploy, real email service, secrets manager).
