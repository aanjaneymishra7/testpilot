# TestPilot: Product Requirements Document (handoff)

> For any developer or AI continuing this project. Read sections 1–4 before changing anything.
> State as of 2026-11-28. Detailed fix history: `REVIEW-RESPONSE.md`. How to run: `RUNNING.md`.

---

## 1. What TestPilot is

A hosted, multi-tenant, tiered **SaaS testing platform**. A customer gives a website URL (and optionally an API spec, logins and instructions). TestPilot then tests it automatically and reports problems in plain language, with evidence:

- functional crawling and journeys (including behind a login and OTP);
- accessibility, forms, content, SEO, performance and security;
- visual regression across devices and browsers;
- deep API security and contract testing;
- AI-driven tests written in plain English;
- always-on monitoring;
- reports in GitHub, GitLab and Bitbucket pull requests.

**Primary users:**
- small teams and agencies without QA staff;
- developers who want checks on every pull request;
- QA teams who want reports that non-technical people can read.

**Product principles:**
1. **Safe by default.** Read-only unless the customer verifies the domain and turns on aggressive mode. Never delete data it didn't create. Never guess other users' IDs. Put back anything a test changed.
2. **Findings must be true.** Evidence comes with every finding. False alarms are bugs; there is a clean twin API used to prove no false positives.
3. **Plain words.** Messages are written for non-experts, with no raw stack output or terminal colour codes.
4. **Strict tenant isolation.** No organisation can ever see or change another's data.

## 2. Working rules (MUST follow; set by the product owner)

1. **Do not change anything without explicit approval.** Propose first and wait for a clear "yes / fix it / start". Questions such as "what about X?" are not approval.
2. **Test every component as you build it.** Each feature needs automated tests. Each fix needs a test that fails without the fix (mutation check: break the code, the test must fail, then restore).
3. **Use as few tokens as possible.** Keep replies short, with no long recaps.
4. **Phase process:**
   1. write a SCOPE doc and get approval;
   2. build with tests and mutation checks;
   3. run the full suite;
   4. run an independent "break-it" review (a separate agent tries to break it and proves each finding with a failing test);
   5. fix with approval;
   6. update `REVIEW-RESPONSE.md`;
   7. zip the project;
   8. send a concise report.
5. Write reports for a non-technical owner: what works, what's broken, and what's untested, stated honestly.

## 3. Tech stack and layout

| Part | Choice |
|---|---|
| Runtime | Node 22 + `tsx` (TypeScript, no build step), Fastify 5 |
| Database | Postgres; 26 migrations in `src/db/migrations` |
| Browser engine | `playwright-core` with system Chrome; Firefox/WebKit optional; axe-core 4.14.1 (pinned and hash-checked) |
| AI | `ai` SDK (OpenAI-compatible); `AI_PROVIDER`, `AI_API_KEY` |
| Runs | Queue in Postgres; workers (`docker` isolation in production, `inprocess` for development); self-hosted runner agent |
| Storage | Local or object storage (`src/storage`) |

**`src/` modules:**

| Module | What it covers |
|---|---|
| `accounts` | signup, login, sessions, CSRF, password reset |
| `orgs` | organisations, roles (owner/member) |
| `keys` | API keys |
| `domains` | domain verification (DNS/file) |
| `engine` | crawler (`explorer.ts`), `run.ts`, quality checks (`quality.ts`), forms, auth, OTP |
| `visual` | baselines, compare, mutes, projects |
| `a11y` | accessibility |
| `api-testing` | specs, client, checks, `deep.ts`, auth flows, learning a spec from traffic, report |
| `ai` | plans, journeys, provider |
| `runs` | service, worker, executors |
| `report` | HTML/PDF report, branding, AI explain |
| `alwayson` | schedules, uptime, alerts, badges |
| `codehost` | GitHub, GitLab, Bitbucket, signed image links |
| `recorder`, `importer` | record tests in a browser; import Playwright/Postman tests |
| `runner-api` | self-hosted runners |
| `net` | SSRF guard, egress proxy, region proxies |
| `inbox`, `otp` | test email inboxes, OTP security |
| `storage` | file storage |
| `dashboard` | web UI |
| `platform` | app wiring, `main.ts`, scheduler, metrics, secrets |

`extension/` holds the Chrome extension. `scripts/` holds the runner agent, load test, smoke test, support tool and engine verification.

**Running locally:**
- Start Postgres with `./infra/dev-postgres.sh` (socket `/tmp/pgsock`, port 5433, user `tp`).
- Run the tests as a non-root user:
  ```
  node --import tsx --test --test-concurrency=1 --test-timeout=900000 test/*.test.ts test/round26/*.test.ts test/round27/*.test.ts test/breakit-*/*.test.ts
  ```
- The full suite is about 450 tests and takes about 30 minutes. Check typing with `npx tsc --noEmit -p .`.

## 4. Security model (do not weaken)

- **SSRF guard** (`src/net/guard.ts`):
  - only public addresses are allowed, with the resolved IP pinned;
  - cloud metadata endpoints are always blocked;
  - private targets are allowed only through a self-hosted runner;
  - the API client forces `allowPrivate: false` (the `treatAsPublic` hook is for tests only).
- **Safe mode (default):** no writes. Form submits and POST/PUT/PATCH/DELETE are blocked and reported. Destructive-looking links (delete, logout, unsubscribe) are never followed.
- **Aggressive mode:** needs a verified domain. DELETE additionally needs `allowDelete`, and only targets objects the run created itself.
- **Secrets:**
  - encrypted at rest (`SecretBox`);
  - redacted from evidence, reports and AI prompts;
  - API key and runner tokens are stored hashed and shown once.
- **Tenancy:** every query is scoped by `org_id`. `test/stress-attack-testpilot.test.ts` fires about 1,900 hostile requests at every route; it must stay green.
- **AI safety:**
  - page text is treated as untrusted data, never as instructions;
  - each run has an AI call budget;
  - AI explanations have an hourly quota per organisation.
- **Limits:**
  - queued runs: a global cap, a per-org cap and a per-person cap (`TP_MAX_ACTIVE_PER_USER`, default 20);
  - test alerts: 5 per project per hour and 5 per address per hour (`alert_test_log`);
  - AI quotas.

## 5. Current features and status

Status key:
- **✅ Tested:** automated tests plus mutation checks plus break-it review.
- **🟡 Partly tested:** unit tests only, or not run end-to-end.

| Area | Feature | Status |
|---|---|---|
| Accounts | Signup, email verify, login, sessions, CSRF, reset, logout-all; orgs, roles, invites; API keys | ✅ |
| Domains | DNS/file verification; required for aggressive mode | ✅ |
| Web testing | Crawler (same-site, safe mode, redirect-loop safe), console errors, broken links, HTTP errors, page crashes | ✅ |
| | Login (password, email OTP, TOTP), OTP security checks, test inboxes | ✅ |
| | Forms: validation checks, XSS / SQL injection probes (aggressive), stored-XSS detection | ✅ |
| | Accessibility (axe, WCAG A/AA, keyboard), baselines | ✅ |
| | Quality: performance (TTFB/LCP/CLS), SEO, content ("NaN/undefined/[object Object]", lorem ipsum, doubled words), security headers, exposed files (.env/.git), mixed content, outdated libraries, **session cookie flags, open redirects** | ✅ |
| | Single-page apps (pushState routes) | ✅ |
| Visual | Screenshots, baselines, diffs, accept/mute rules (with expiry), verdict (pass/regressions/no-baseline) | ✅ |
| Devices | Mobile web emulation (iPhone, Pixel…, orientations); mobile checks (sideways scroll, tap targets) | ✅ |
| Browsers | Firefox and WebKit (optional) | ✅ |
| API testing | OpenAPI 3, Swagger 2, Postman; learning a spec from website traffic; identities (bearer, header, basic, cookie, login, OAuth2 client credentials) | ✅ |
| | Contract checks (status codes, deep schema), security headers, CORS (any origin, `null`), secrets in bodies and headers, version disclosure | ✅ |
| | Active mode: missing authentication, cross-user read/change/delete (real IDs learned from each user's own lists), admin endpoints, mass assignment (nested), fuzzing, SQL errors, **blind time-based SQL injection**, template injection, reflected XSS in HTML errors, forged JWTs (alg none, tampered signature), user enumeration, page-size limits, login/OTP rate limits, write endpoints (bad JSON, schema violations, injection), data restored and cleaned up | ✅ (NeedleBank 23/24; CleanBank 0 false alarms) |
| | A run where nothing reaches the API is reported as an error, not "passed" | ✅ |
| AI | Plain-English instructions turned into a reviewable plan; "magic pencil" to improve instructions; AI-driven journeys and named tests; AI explanation of findings | 🟡 Unit-tested with a scripted fake AI only. **Never tested with a real model.** |
| Tests without AI | Recorder (record in a browser), importer (Playwright/Postman), named tests | ✅ |
| Reports | HTML and PDF report with watermark, organisation branding (website and API runs), verdict, baseline diffs; Markdown, JSON and Postman exports; API report with named tests and evidence | ✅ |
| Always-on | Schedules (stop if the creator leaves the org), uptime (alert after 2 failures; recovery alert), alert channels (email, webhook with signature, WhatsApp), alert outbox with retries, public status badge | ✅ |
| Code hosts | GitHub App, GitLab, Bitbucket: commit status and PR comment; fork PRs read-only; optional visual-diff images via signed, expiring links | ✅ |
| | **One-click GitHub connect** (install → back → pick repo; proof by the person's own GitHub authorisation and push access) | ✅ tests + mutation checks + real-Chrome E2E against a stand-in GitHub. 🟡 Not yet tried against real github.com; no independent break-it review yet |
| CI | CI script plus templates | ✅ |
| Self-hosted runner | Runner tokens, claim/heartbeat/finish with fencing, results validated, alerts and PR reports after finishing, cancel | ✅ (cancel works by the agent exiting; run it under a restart policy) |
| Regions | Region proxies set by the operator (`TP_REGION_PROXIES`), upstream proxy chaining | ✅ |
| Scale | Multiple workers, scheduler lock, metrics endpoint, graceful shutdown, requeue after a crash, load-test script | ✅ |
| Beta | Invite codes on signup (`TP_BETA_CODES`, use limits, org invitees exempt); in-app **Feedback** button (saved + emailed to `TP_OPS_EMAIL`, 10/person/day) | ✅ tests + mutation checks + Chrome E2E |
| Hosting | Real email over SMTP (any provider, TLS enforced, start-up login check); `deploy/` kit for one Ubuntu 24.04 server: setup, Caddy HTTPS, systemd services, host + container firewall, nightly backups (DB + baselines) with restore, health alerts by email, updates with automatic rollback | ✅ scripts tested + mutation-checked; `setup.sh`, a beta journey, an isolated test run, backup/restore, alerts and rollback all run for real on a fresh Ubuntu 24.04 machine. 🟡 Not yet on a real cloud server: systemd itself, Let's Encrypt certificates and the provider firewall untested |
| Admin + account | Separate super-admin accounts (SCOPE-14): own login at `/admin/login` with password + authenticator code, own sessions; one-time passwords from `support.sh create-admin` or another admin. Every user (filters, CSV), account controls (log out, reset link, confirm email, roles, delete), delete orgs, every run across tenants, admin management. Overview, suspend/unsuspend users and orgs (enforced on sessions, login, dashboard, API keys, run creation, workers, self-hosted runners, uptime), plan changes, invite codes, audit log of every login, view and action. Account page: details, change password, devices, delete account | ✅ tests + mutation checks + Chrome E2E |
| Settings | One Settings page (SCOPE-15): theme (light / dark / match device, synced with the header button), motion, time zone, 12/24-hour clock and date style applied to every date in the app, start page after login; account sections (details, password, reset link, devices, log out everywhere, delete). Saved on the account | ✅ tests + mutation checks + Chrome E2E |
| **Chrome extension** | `extension/` (Manifest V3): the popup starts a run for the current tab using the org's API key and shows the result. Minimal permissions (`activeTab`, `storage`; it asks for host permission only for your TestPilot address) | 🟡 **Built; only static checks** (manifest, permissions, no `eval` or `innerHTML`). **Not loaded in real Chrome or tested end-to-end. Not published.** |

**Test fixtures:**
- **MegaShop** (`test/stress/site.mjs`): a website with about 33 planted bugs, including hacking targets.
- **NeedleBank** (`test/stress/needlebank.mjs`): an API with 24 subtle bugs.
- **CleanBank** (in `test/needlebank.test.ts`): the same kind of API with no bugs, for checking false alarms.
- **Stress stages:** `test/stress/stage1-4.mts`.

**Known limitations:**
- No tool can find bugs that need a magic input value (NeedleBank's N20).
- The "total: null" content pattern is skipped on purpose to avoid false alarms.
- The "doubled word" check can fire on a heading followed by a label with the same word.
- A nickname that was empty can't always be restored if the API refuses empty values.

## 6. Roadmap: new features (proposed, not built)

Each item needs a SCOPE doc and approval before building (rule 2.1).

### P0: needed to launch commercially
1. **Payments and plans.**
   - Stripe and/or Razorpay (INR + USD).
   - Plan upgrade/downgrade, usage-based limits (plan data already exists in `orgs.plan` and `/orgs/:id/plan`), invoices, dunning (handling failed payments).
   - *Acceptance:* a webhook-driven state machine with signature checks; tests for upgrade, downgrade, failed payment and cancellation.
2. ~~**Super-admin panel.**~~ Built 2026-11-29 (SCOPE-12), without impersonation. Original item:
   - Operator-only: search customers, view usage, suspend for abuse, impersonation (audited, read-only by default), queue health.
   - *Acceptance:* a separate role, every action audit-logged, cannot be reached from customer sessions.
3. ~~**One-click GitHub connect.**~~ Built 2026-11-28 (see §5). Remaining: try it with a real GitHub App.
4. ~~**Production hosting.**~~ Built 2026-11-28 for one server (`deploy/README.md`, SCOPE-11). Not covered: several servers, error tracking (e.g. Sentry), uptime checks from outside the server.

### P1: testing coverage
5. **Multi-step monitoring.** Run a saved journey or named test every N minutes from several regions; alert when a step fails (reuse the uptime and alert outbox).
6. **Jira / Linear / GitHub Issues.** Create a ticket from a finding (with dedupe), including screenshots and steps to reproduce; sync status back.
7. **Slack and Microsoft Teams alert channels.**
8. **Load testing of customer sites.** Bounded virtual users (verified domain required); response-time percentiles, error rate and the breaking point. Must have strict caps and abuse protection.
9. **GraphQL and WebSocket API testing.**
   - GraphQL: introspection (and flag if it is open in production), query depth/complexity abuse, field-level authorisation.
   - WebSocket: authorisation and message fuzzing.
10. **Native mobile apps (Android/iOS).** Appium plus emulators or a device farm; upload an `.apk`/`.ipa`; crawl screens and run journeys. This is a large phase on its own.
11. **AI test quality.**
    - A scripted stress test of the AI journey feature, including prompt-injection pages.
    - A benchmark pack of hard plain-English prompts with expected results, run with a real model to score how well the AI does.

### P2: more checks and team workflow
12. **Localisation:** missing translations, overflow with long text, right-to-left layouts, date and currency formats.
13. **Privacy:** trackers or cookies set before consent, an inventory of third-party scripts, GDPR/DPDP basics.
14. **Network conditions:** slow 3G and offline behaviour, interrupted checkout.
15. **SSL certificate and domain expiry alerts.**
16. **Flaky-test detection and self-healing selectors.**
17. **Trends dashboard:** quality score over time, recurring bugs, time to fix.
18. **Manual test cases** stored next to automatic ones.
19. **Enterprise:** SSO (SAML/OIDC), customer-visible audit logs, data residency.
20. **Chrome extension:** test it in real Chrome (load unpacked, end-to-end against a dev server), add a "record test from this page" button (reuse the recorder), then publish to the Chrome Web Store.

## 7. Definition of done (every feature)

- Automated tests, including at least one mutation check per important rule.
- Full suite green; `tsc` clean.
- Break-it review done; every finding fixed or explicitly accepted by the owner.
- No new way to reach private networks, no cross-org access, no secrets in evidence, reports or AI prompts.
- `RUNNING.md` (how to use it) and `REVIEW-RESPONSE.md` (what was tested and fixed) updated.
- The project zipped without `node_modules`, `output`, `.pg`, `.dev-secret-key`, `.engines-verified.json` and `.shots`.

## 8. Open questions for the owner

- Payment providers and currencies; plan prices and limits per tier.
- Is native mobile app testing in scope for v1?
- Hosting provider and region (India-first?).
- Who are the first launch customers, and which features do they need?
