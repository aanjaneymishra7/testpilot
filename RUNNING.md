# Running TestPilot

TestPilot is one Node.js program (`src/platform/main.ts`) with four roles that you can run together or on separate machines:

| Role | What it does |
|---|---|
| `web` | the API and the dashboard (`/app`), plus webhooks for GitHub, GitLab and Bitbucket |
| `worker` | runs the tests: crawl, forms, OTP, API checks, screenshots, devices, engines, accessibility |
| `scheduler` | housekeeping: deleting old runs, stuck-run recovery |
| `smtp` | optional inbound mail server for hosted OTP inboxes |

Everything is stored in Postgres, plus files in an output folder (screenshots and baselines).

---

## 1. Requirements

- **Node.js 22+**: `node -v`
- **Postgres 14+**: any local or hosted instance.
- **Google Chrome or Chromium**, installed system-wide. TestPilot uses `playwright-core` and does not download a browser.
  - Linux: `/usr/bin/google-chrome`
  - macOS: Chrome in Applications works.
- **A normal (non-root) user.** Chrome's sandbox refuses to run as root, and TestPilot refuses to turn the sandbox off.
- **Production only:** Docker, so every test run gets its own locked-down container (see section 4).

## 2. Quick start (local, development mode): about 5 minutes

```bash
unzip testpilot.zip && cd testpilot
npm ci                                   # installs exactly the locked versions

# a database (example with Docker; any Postgres works)
docker run -d --name tp-db -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
docker exec tp-db createdb -U postgres testpilot

DATABASE_URL=postgres://postgres:postgres@localhost:5432/testpilot npm run dev
```

Open **http://localhost:4000/signup**.

Development mode (`scripts/dev-start.sh`) does the following:
- creates and keeps a secret key in `.dev-secret-key`
- runs the database migrations
- starts web, worker and scheduler in one process
- prints emails to the terminal instead of sending them. Copy the confirmation link from the terminal after signing up.
- runs tests **in-process, without containers**. This is fine for your own machine and never for real customers.
- allows tests against `localhost` and private addresses, so you can test a site running on your machine.

Optional settings: `PORT` (4000), `APP_URL` (`http://localhost:$PORT`), `TP_WORKERS` (2), `TP_OUT_ROOT` (`./output`).

### Check that everything works (end-to-end smoke test)

In a second terminal, with the server running and its output saved to a file:

```bash
DATABASE_URL=... npm run dev > server.log 2>&1 &
npm run smoke -- http://localhost:4000 server.log
```

The smoke test does the following, over plain HTTP:
- signs up and confirms the email, reading the link from the log
- logs in, creates an org and a project, and starts its own small demo website
- runs the project twice (the first run creates the baseline, the second passes)
- creates an API key and runs the CI script (exit 0)
- checks the Plan page and the dashboard

It ends with `SMOKE TEST PASSED`.

## 3. Using it

In the dashboard (`/app`):
1. **Create an organisation.** Invite teammates under *Members*.
2. **Domains:** verify that you own a site, with a DNS TXT record or a file. Unverified sites get safe, read-only tests only. Active tests (form fuzzing, API checks, login) need a verified domain.
3. **Runs:** start a one-off test of a URL.
4. **Projects:** a site you test repeatedly. You get:
   - **visual regression** against baselines, with review and accept/reject
   - **devices** (iPhone, Pixel, iPad…) and **engines** (Firefox/WebKit, once enabled; see section 7)
   - an **accessibility audit** (WCAG 2.2 AA, on by default for new projects)
   - an **accessibility trend**
   - linked **code hosts**
5. **API keys:** for CI and the `/v1` API.
6. **Plan:** your plan, its limits and this month's usage. Plans are changed by an operator (section 8). Online payment comes later.

API testing (*API testing* tab): upload an OpenAPI spec, then run contract and security checks against your API.

## 4. Production

**Simplest: one Ubuntu 24.04 server with `deploy/setup.sh`.** Step-by-step guide for non-experts: [`deploy/README.md`](deploy/README.md) (server, domain, email, install, invite codes, feedback, backups, restore, updates). The manual steps below are what that script does.

```bash
npm ci
docker build -f infra/Dockerfile -t testpilot-worker:1.0 .   # the image every test run uses
sudo ./infra/egress-firewall.sh                              # tp-runs network: public internet only (re-run after reboot)

export DATABASE_URL=postgres://...                 # required
export APP_URL=https://testpilot.example.com       # required, https
export TP_SECRET_KEY=$(openssl rand -hex 32)        # required: 32 random bytes; keep it safe, it encrypts stored secrets
export TP_TRUST_PROXY=1                            # number of proxies/load balancers in front of the web role
export TP_MIGRATE=1                                # run migrations on start (or run: npm run db:migrate)
npm run platform
```

- The server **refuses to start** with unsafe settings and says why:
  - an http `APP_URL`
  - no email provider
  - `TP_RUNNER=inprocess` without dev mode
  - a missing worker image or network
- **Email:** production needs `SMTP_URL` and `MAIL_FROM` (any provider with SMTP: Resend, Amazon SES, Postmark, Brevo, Zoho…). The server checks it can log in at start-up and refuses to start otherwise, in plain words.
- **Scaling:** run several processes with `TP_ROLES=web` behind a load balancer, and others with `TP_ROLES=worker` on Docker hosts. They coordinate through Postgres.
- **Isolation details:** `infra/README.md` covers seccomp, the firewall, limits, and gVisor for stronger isolation.

### All settings

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | — (required) | Postgres connection |
| `APP_URL` | — (required) | public URL; https unless `TP_DEV=1` |
| `TP_SECRET_KEY` | — (required) | 32 bytes, hex or base64 |
| `TP_ROLES` | `web,worker,scheduler` | add `smtp` for the hosted OTP inbox |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | web listener |
| `TP_WORKERS` | `2` | parallel runs per worker process |
| `TP_RUNNER` | `docker` | `inprocess` only with `TP_DEV=1` |
| `TP_DEV` | off | development mode (section 2) |
| `TP_MIGRATE` | off | run migrations on start |
| `TP_TRUST_PROXY` | off | proxy hop count or proxy IPs (never `true`) |
| `TP_RETENTION_HOURS` | `168` | how long run files are kept |
| `TP_OUT_ROOT` | `./output` | screenshots, baselines, run files |
| `ALLOW_PRIVATE_TARGETS` | off | allow testing private/local addresses (dev only) |
| `INBOX_DOMAIN`, `SMTP_PORT` | —, `25` | hosted OTP inbox (`smtp` role) |
| `TP_RUN_TIMEOUT_MS`, `TP_RUN_MEMORY`, `TP_RUN_CPUS`, `TP_RUN_PIDS`, `TP_RUN_NETWORK`, `TP_SECCOMP` | see `infra/README.md` | per-run container limits |
| `SMTP_URL`, `MAIL_FROM` | — (required in production) | outgoing email. `smtps://USER:PASSWORD@HOST:465` (TLS) or `smtp://…:587` (STARTTLS, required unless the host is this machine). `MAIL_FROM=TestPilot <hello@yourdomain.com>`. `TP_SKIP_SMTP_CHECK=1` skips the start-up login check |
| `TP_BETA_CODES` | — (open signup) | private beta: `CODE[:max-accounts],…` e.g. `LAUNCH-2026:50,FRIENDS-ABCD`. Codes are case-insensitive; people with a pending org invite need none. Super admins can also make, share and turn off codes in **Admin → Invite codes** (no restart); sign-up is invite-only while any code is on |
| `TP_SUPER_ADMINS` | — | **no longer used** (SCOPE-14): admins are separate accounts. Create one with `support.sh create-admin <email>` (or `node --import tsx scripts/support.ts create-admin <email>` with `DATABASE_URL` and `TP_SECRET_KEY` set). If set, the server logs a warning and ignores it |
| `TP_OPS_EMAIL` | — | where in-app feedback (and, with the deploy kit, server alerts) are emailed |
| `BACKUP_KEEP`, `BACKUP_RCLONE_DEST` | `14`, — | deploy kit: backups kept on the server; optional off-server copy via rclone |
| `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | — | GitHub App (all three together; secret ≥ 20 characters) |
| `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | — | one-click **Connect GitHub** button (all three together, plus the GitHub App variables). The slug is the app's URL name (`github.com/apps/<slug>`) |
| `TESTPILOT_ENGINES_VERIFIED` | `/var/lib/testpilot/engines-verified.json` | Firefox/WebKit verification record (section 7) |
| `FIREFOX_PATH`, `WEBKIT_PATH` | Playwright's install | custom engine locations |

## 5. Pull/merge-request testing

On every PR, TestPilot runs the project, sets a commit status and keeps **one** comment up to date. Fork PRs are read-only and never logged in.

To link a repo:
1. Commit `.testpilot.json` containing `{"project": "<project id>"}` to the default branch. GitHub uses `.github/testpilot.json`.
2. On the project page, under **Code hosts**:
   - **GitLab** (gitlab.com or self-hosted): give the URL, the project path and a project access token. You get a webhook URL and secret, shown once. Add them in GitLab under *Settings → Webhooks*, for *Merge request events*.
   - **Bitbucket Cloud**: give `workspace/repo` and a repository access token. Add the webhook under *Repository settings → Webhooks* (*Pull request: Created, Updated*).
   - **GitHub (one click)**: press **Connect GitHub**, choose the repositories on GitHub's page, come back. If you can push to exactly one of them it is linked straight away; otherwise pick one. No file to commit, no webhook to add.
     - Operator setup, once, in the GitHub App's settings: turn on **Request user authorization (OAuth) during installation**, set the **Callback URL** to `<APP_URL>/github/setup`, and set the six `GITHUB_*` variables.
     - Why it's safe: the installation number in GitHub's redirect is ignored as proof. TestPilot checks, with your own GitHub authorisation, that you can see that installation, and offers only repositories you can push to. The link is single-use, lasts 10 minutes and works only for the owner who started it. Your GitHub token is used once and not stored.
   - **GitHub (manual, still works)**: install the GitHub App on the repo, commit `.github/testpilot.json`, then `POST /orgs/:org/projects/:id/github` with `{ "repo": "owner/name", "installationId": N }`.

### Or from CI

Use either CI or a webhook link for a repo, not both: each one starts a run.

- **GitHub Actions:** `integrations/github-action/action.yml`
- **GitLab CI:** include `integrations/gitlab-ci/testpilot.gitlab-ci.yml`
- **Bitbucket Pipelines:** copy `integrations/bitbucket/bitbucket-pipelines.yml`
- **Any CI:**
  ```bash
  TESTPILOT_URL=https://testpilot.example.com TESTPILOT_KEY=tp_live_... \
    node testpilot-ci.mjs --project <id> [--url <preview url>]
  ```
  Download the script from `$TESTPILOT_URL/ci/testpilot-ci.mjs`.

Exit codes: `0` pass or first baseline, `1` regressions, `2` error or timeout. Mark the API key as protected/secured so fork pipelines never receive it.

## 6. Accessibility

Accessibility checks are on by default for new projects. Settings go in the project config:

```json
{ "a11y": { "level": "AA", "ignoreRules": ["color-contrast"], "ignoreSelectors": [".third-party-widget"], "keyboard": true } }
```

To turn them off: `"a11y": false`. The first run after turning them on records today's issues as the starting point, and PRs then fail only on **new** issues.

## 6b. Test instructions and the magic pencil (AI)

> **Warning:** the round-25 security review found two HIGH issues in this feature that are NOT fixed yet (see
> `REVIEW-RESPONSE.md`): a login password can reach the AI provider, and in aggressive mode a harmlessly-labelled button
> can submit a delete form. Don't enable AI with real credentials or aggressive mode until they are fixed.

Set on the server (the server refuses to start with half a setup):

```bash
export AI_PROVIDER=anthropic          # or openai
export AI_API_KEY=...                 # or ANTHROPIC_API_KEY / OPENAI_API_KEY
export AI_MODEL=claude-sonnet-5-5     # optional; OpenAI default gpt-4.1-mini
```

- **"What should TestPilot test?"**: on *Runs* and on each project. Write in plain words. **✎** rewrites rough notes into
  a structured instruction (Use it / Edit / Undo). Secrets you type become placeholders like `{{password}}`.
- **Preview plan** (Runs page): the AI turns it into steps you can edit. Unsafe steps are kept but marked "Won't run".
- **Running:**
  - each step passes or fails with a reason and a screenshot (run page → *Test instructions*)
  - a failed check fails the run, the PR and CI (exit 1)
  - saved project instructions run on every project run and PR
- Put the exact text to look for in quotes ("the page shows \"Order confirmed\"") to check it without AI.
- Without AI on the server, the box still saves, ✎ / Preview are greyed out, and instructions without a saved plan
  don't run.

## 7. Firefox and WebKit (optional)

They stay **disabled** until they pass the browser safety tests on your server:

```bash
npx playwright-core install firefox webkit          # needs internet access to Playwright's download server
node --import tsx scripts/verify-engines.ts firefox webkit    # runs the safety suite on each; writes the record only if all pass
```

The record is tied to the exact build. If the browser files change, the engine turns itself off again.

## 8. Operator support tool

Runs on a server with database access. It is never reachable over the web.

```bash
npm run support -- find <email or org name>
npm run support -- show <orgId>
npm run support -- set-plan <orgId> free|pro|team --by <your name> --reason "<why>"
npm run support -- history <orgId>
```

Every plan change is saved with who made it and why.

## 9. Tests

```bash
./infra/dev-postgres.sh     # optional local Postgres on /tmp/pgsock:5433, the default for tests
npm test                    # ~360 tests: unit, API, database, real-Chrome end-to-end
npm run typecheck
```

- Browser tests need a non-root user and Chrome.
- Database tests need Postgres at `TEST_DATABASE_ADMIN_URL` (default: the local dev Postgres above). Set `TP_SKIP_PG_TESTS=1` to skip them.
- The container-isolation tests (`test/isolation.test.ts`) only run as root on a Docker host.

## 10. What is not done yet (by choice)

- **Payments:** Stripe checkout, billing portal, plan lifecycle and monthly usage limits. Plans are set by operators for now (`SCOPE-8.md`).
- **A production email provider:** plug in where the startup error points.
- **Firefox/WebKit:** built and gated, but never run here, because the browsers can't be downloaded in the build environment. Verify them on your server (section 7).
- **Round 25 (AI features): 2 HIGH + 2 MEDIUM open, not fixed** — see section 6b and `REVIEW-RESPONSE.md`.
- **Open low-severity items** from the security reviews, listed in `REVIEW-RESPONSE.md`. The two support-tool bugs from round 24 are among them.

Design notes for each phase are in `SCOPE*.md`, and every security review with its fixes is in `REVIEW-RESPONSE.md`.

## Phase 10: tests without AI
Everything is on the project page:
- **Tests**: several named tests per project, each with its own pass/fail.
  - *New test* opens a step editor (rows, or "Edit as text": `goto /cart`, `click "Pay"`, `type "Email" = x`, `select "Size" = M`, `check "Thanks"`).
  - Use `{{password}}` for the login password.
- **Record**: click through your site in a recorder view and save the clicks as a test.
  - The browser runs on the web server, in safe mode: no writes, other sites are not opened, and pay, delete and log-out controls are refused.
  - Typed passwords are saved as `{{password}}`.
  - It is **off in production unless `TP_RECORDER=1`**, and on with `TP_DEV=1`. Limits: 2 recordings per org, `TP_RECORDER_MAX` (default 4) per server, 5 minutes idle, 20 minutes in total.
  - Sessions live in the web process: behind several web servers, use sticky sessions for `/orgs/*/recorder/*`.
- **Import**: Playwright or Cypress (`.ts`/`.js`), Gherkin (`.feature`), CSV or Excel (`.xlsx`; columns Test, Step, Expected).
  - Files are parsed, never executed. Up to 2 MB, 20 tests, 50 steps each.
  - Lines that can't be converted are listed with their line numbers.
- **Automatic checks → Check forms** (`formChecks`): submits forms empty, with an invalid email and with a very long value, and expects the page to show its own error.
  - Safe mode: nothing is sent; payment, delete and login forms are skipped.
- **Mute rules**: use "Mute" on a finding in a project run, for that one finding, its type on that page, or its type everywhere.
  - A reason is required; an expiry date is optional (at most 1 year). Every rule is audit-logged (`GET …/mutes/audit`).
  - Muted findings are listed under "Muted" and don't make the run fail or count for the verdict.
  - A new rule marks existing findings but does not change the stored status of past runs.
- AI: `TP_RUN_AI_PER_HOUR` (default 1200) is the per-org hourly allowance for AI calls during runs. Unused calls are given back.

## Phase 1: running on several servers
- **Roles**: `TP_ROLES=web`, `worker`, `scheduler` (and `smtp`) can run as separate processes or machines against one Postgres.
  - Runs are claimed once (`FOR UPDATE SKIP LOCKED`).
  - Each scheduled job runs on one scheduler at a time (advisory lock).
  - A crashed worker's run is marked `error` after 2 minutes and never re-run.
- **Storage**: `TP_OUT_ROOT` holds run files and baselines and **must be one shared folder** for every web and worker host (same host, or NFS/EFS mounted at the same path).
  - Every process writes a probe file into it.
  - Web servers check every 5 minutes and log `STORAGE NOT SHARED` (metric `storage_not_shared`) if a worker's files aren't visible.
  - Code reads and deletes files through `src/storage/storage.ts`; a cloud (S3-compatible) store can implement the same interface later.
- **Backpressure**:
  - `TP_MAX_QUEUED_TOTAL` (default 500) is the cap on waiting runs across all orgs; above it new runs get `429 queue_full` with `Retry-After`.
  - Each org is limited to 10 waiting or running runs, and 2 running at a time.
  - Each person is limited to `TP_MAX_ACTIVE_PER_USER` (default 20) waiting or running runs across all their orgs, including runs from API keys they created.
- **Database pool**: `TP_DB_POOL_MAX` (default 10 per process) and `TP_DB_STATEMENT_TIMEOUT_MS` (default 15000).
  - Size it so (processes × pool max) stays below Postgres `max_connections` minus a margin. For example: 3 web + 4 worker processes × 10 = 70 connections.
  - Each worker holds a connection only per query or short transaction; a run does not hold one.
- **Shutdown**: on SIGTERM, web stops accepting requests and workers stop claiming.
  - A running test gets `TP_SHUTDOWN_GRACE_SEC` (default 60) to finish, then it is cancelled (never re-queued). Recorder sessions close.
  - Set your orchestrator's stop timeout to at least the grace period + 30 s.
- **Health**: `GET /healthz` checks the process is alive; `GET /readyz` returns 503 if the database doesn't answer within 2 s.
- **Metrics**: `GET /internal/metrics` with `Authorization: Bearer $TP_METRICS_TOKEN` (16+ characters; the endpoint is off when unset).
  - JSON fields: queue depth, oldest wait, p95 wait (last hour), run outcomes (last hour), busy workers, DB latency and pool (total/idle/waiting), failure counters, recorder sessions.
  - It contains no emails, URLs or run data.
  - `TP_METRICS_LOG_SEC=60` prints the same JSON as one log line.
- **Load test**: `npm run loadtest` (`WORKERS`, `ORGS`, `RUNS`, `PER_ORG`).
  - It uses a stand-in executor (no browsers) against your `DATABASE_URL` and checks each run executes once and the per-org limit holds.
  - It prints wait p50/p95 and runs per second for that machine. Choose your own targets per deployment.
- **Recorder** sessions live in the web process: behind several web servers, route `/orgs/*/recorder/*` with sticky sessions.

## Phase 11: quality checks (tested in rounds 29–32)
Turn them on per project under **Automatic checks**, or in the run config with `performance`, `seo`, `contentChecks` and `securityChecks`. All of them are passive (GET requests only) and need no verified domain.
- **Performance**:
  - Largest Contentful Paint, layout shift, time to first byte and page weight, using Google's thresholds.
  - Pages clearly slower than in the project's previous run are flagged.
  - INP is not measured (it needs real user input).
- **SEO**: title, meta description, h1, canonical, noindex, duplicate titles or descriptions, robots.txt and sitemap.
- **Content**: broken characters, visible template placeholders or `undefined`/`NaN`, lorem ipsum, TODO notes, doubled words. There is no dictionary spell-check.
- **Security basics**:
  - Missing security headers, mixed content.
  - Exposed `.env`, `.git`, `.DS_Store`, `.htpasswd` and config backups.
  - Known-vulnerable jQuery, AngularJS, lodash, moment, Bootstrap and Handlebars versions, from a built-in list that does not update itself.

## Phase 12: always on (tested in rounds 29–32)
Use the project page → **Always on** panel. Owners change the settings; members can see them.
- **Schedule**: off, or every hour, 6 hours, 12 hours, day or week. It needs the `scheduler` role running; normal run limits apply.
- **Alerts**: email, Slack (incoming-webhook URL), webhook (https) or WhatsApp.
  - One message when tests or a page check start failing, and one when they pass again.
  - Messages contain only TestPilot's wording, the project name, counts and a link.
  - Webhooks are signed: `x-testpilot-signature: sha256=HMAC(secret, timestamp + "." + body)` with `x-testpilot-timestamp`. The secret is shown once.
  - WhatsApp needs a WhatsApp Business (Cloud API) account: set `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_ID`. Plain-text messages only reach numbers that messaged you in the last 24 hours; otherwise Meta requires an approved template (not built yet).
  - Delivery is retried up to 5 times with backoff.
- **Uptime**: up to 5 pages per project, checked every 1 minute to 1 hour (GET, no cookies, 10 s timeout, guarded like runs).
  - A page counts as down after 2 failures in a row. History is kept for 30 days.
- **Badge**: "Get badge" creates a public image URL (`/badge/<token>.svg`) with 30-day uptime, or the last run's result. Rotate the token to revoke it.

## Phase 13: reports and explanations (tested in rounds 29–32)
- **Report**:
  - Website-run reports are now written after the baseline comparison. They include the verdict and a "Compared with the baseline" table (visual and accessibility changes).
  - Muted findings are left out.
- **Branding**: Plan page → Report branding (owners): company name, watermark text and table colour on every report.
- **Replay**: a run with instructions has "Replay steps", which plays the step screenshots one by one (arrow keys work).
  - It's a screenshot replay, not a video: recording video needs ffmpeg, which isn't installed.
- **Explain**: each finding has "Explain". AI writes what it means and how to fix it, in plain English.
  - The finding text is treated as untrusted data.
  - Answers are cached per finding. Limit `TP_EXPLAIN_PER_HOUR` (default 60) per org.

## Phase 14: wider coverage (tested in rounds 29–32)
- **API testing without a spec**: turn on *Learn the API* (project → Automatic checks, or `learnApi: true`).
  - After each website run, the site's own JSON API calls are saved as an OpenAPI spec under API testing ("Learned …").
  - Only structure is kept: ids become `{id}`; no values.
- **API logins**: identity kinds `login` and `oauth2`.
  - `login`, value = `{"url":"/api/login","body":{"email":"qa@x.io","password":"…"},"tokenPath":"data.token"}`.
  - `oauth2`, value = `{"tokenUrl":"/oauth/token","clientId":"…","clientSecret":"…","scope":"read"}` (client credentials).
  - The token URL must be on the API's site or a verified host. Tokens and passwords are redacted from evidence.
- **Saved session**: `sessionCookies: [{"name":"session","value":"…"}]` in the run or project config.
  - The cookies are set for the site under test before anything loads.
  - They're stored encrypted like passwords and redacted from results.
- **Self-hosted runner**, for sites inside your network:
  - Members → Self-hosted runners → Add runner (copy the token).
  - On a machine inside your network: `TESTPILOT_URL=https://your-testpilot TESTPILOT_RUNNER_TOKEN=tp_runner_… npm run runner`.
  - Turn on *Run on our own runner* (`selfHosted: true`). Those runs skip TestPilot's workers and may target private addresses.
  - Findings and pages come back; screenshots and reports stay on the runner (`RUNNER_OUT`). Cancelling stops heartbeats but doesn't interrupt a run in progress yet.
- **Other countries**: the operator sets `TP_REGION_PROXIES={"in":"http://user:pass@proxy-in:3128","us":"http://…"}`; a run uses `region: "in"`.
  - The browser's allowed traffic goes through that proxy, which resolves names in its own country.
  - The guard and safe mode still decide first. WebSockets aren't relayed through a regional proxy.
  - With `TP_RUNNER=docker`, the container's network must be allowed to reach the proxy.

## Phase 15: developer tools (tested in rounds 29–32)
- **Screenshots in pull-request comments**: project → Automatic checks → *Pull-request comments: include visual changes*.
  - The GitHub/GitLab/Bitbucket comment then shows up to 3 highlighted diff images, through signed links that expire after 7 days (`/pub/files/…`).
  - Never for fork PRs. Only turn it on if everyone who can read the repo may see your site.
- **Browser extension** (`extension/` folder, Chrome/Edge):
  - Load it from chrome://extensions → Developer mode → Load unpacked → pick `extension/`.
  - Enter your TestPilot address and an API key (kept only in that browser). Then "Test this page" starts a run for the current tab and shows the result.
  - Publishing it to the Chrome Web Store is a separate step (developer account, review).
