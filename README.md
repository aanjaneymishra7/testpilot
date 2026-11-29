> **How to install and run: see [RUNNING.md](RUNNING.md).** Phase designs: `SCOPE*.md`. Security reviews and fixes: `REVIEW-RESPONSE.md`.

# TestPilot (working name) — core engine MVP

AI-assisted testing engine that will power the hosted, tiered SaaS.

## What works today
- **Exploratory UI testing** — breadth-first crawl, fills forms and clicks buttons (skips destructive/payment actions), catches JS crashes, console errors, 5xx and broken links.
- **AI planner** — set `OPENROUTER_API_KEY` (or `OPENAI_API_KEY`) and an LLM picks meaningful actions and edge cases; with no key it falls back to heuristics. Model: `TESTPILOT_MODEL` (default `openai/gpt-oss-20b`).
- **Traffic capture** — every XHR/fetch is recorded while exploring.
- **API manipulation testing** (`--api-fuzz`) — auth stripping, IDOR, type-confusion/oversized/NoSQL payloads, mass assignment, crash/DoS detection, security headers. **Staging only.**
- **Regression test generation** — writes `ui.spec.ts` and `api.spec.ts` (plain Playwright, no AI needed to replay in CI) plus `run.json`.
- **Hosted API** — `POST /v1/runs`, `GET /v1/runs/:id`, `GET /v1/runs`, `DELETE /v1/runs/:id`; parallel queue (`MAX_PARALLEL`), `x-api-key` auth required: set `TESTPILOT_API_KEY` (32+ random chars: `openssl rand -hex 32`) or run `npm run api -- --insecure-local` for local-only dev.

## Phase 2A: the hosted platform (accounts, teams, keys, domains, runs, hosted inbox, dashboard)

```bash
./infra/dev-postgres.sh                       # local Postgres for development/tests
export DATABASE_URL='postgres://tp@localhost/testpilot?host=/tmp/pgsock&port=5433'
createdb -h /tmp/pgsock -p 5433 -U tp testpilot
TP_DEV=1 TP_RUNNER=inprocess TP_MIGRATE=1 APP_URL=http://localhost:4000 TP_SECRET_KEY=$(openssl rand -hex 32) npm run platform
# open http://localhost:4000/signup  (dev mode prints the confirmation email to the log)
```

Production: `APP_URL=https://...`, `TP_SECRET_KEY` (32 random bytes), Docker runner (Phase 0), a real email provider
(plug into `src/platform/main.ts`), and for email OTP `INBOX_DOMAIN` with its MX record pointing at the `smtp` role.
Roles can run as separate processes: `TP_ROLES=web`, `TP_ROLES=worker`, `TP_ROLES=scheduler,smtp`.

- **Accounts**: sign-up with email confirmation, login, logout everywhere, password reset. No account enumeration
  (same answers and timing for unknown emails). Limits are atomic (bursts can't slip through): 10 login attempts per
  email and 100 per IP per 15 min, but a browser that logged in before keeps its own allowance (a shared office IP or an
  attacker can't lock you out). Passwords hashed with scrypt on dedicated threads (overload -> 503, never a frozen server).
  HttpOnly/Secure/SameSite `__Host-` cookies, CSRF token on every change. Behind a load balancer set `TP_TRUST_PROXY`.
- **Organisations**: owners / members, email invites (only the invited address can accept), an org always keeps an owner.
- **API keys**: `tp_live_...`, shown once, stored hashed, per org; use as `Authorization: Bearer` on `/v1/*`.
- **Domains**: prove ownership with a DNS TXT record or `/.well-known/testpilot-verify.txt`; required for active tests
  (aggressive, API fuzzing, form probes, OTP replays, insecure TLS). Re-checked daily and before active runs.
- **Runs**: `POST /v1/runs` or the dashboard; queued in Postgres, executed by workers in their own containers; results,
  findings and files kept for `TP_RETENTION_HOURS` (7 days); cancel and delete; crash-safe (never stuck, never run twice).
  Test credentials are encrypted until the run starts and wiped when it ends.
- **Hosted email OTP**: each run gets `run-<random>@INBOX_DOMAIN`; only that run can read it; mail deleted at run end.
  Containers never get database access: they ask the host for their OTP over stdin/stdout.
- **Dashboard**: `/app`. Text only (no HTML from data), strict CSP, no framing; run files are downloads, never rendered.

See `SCOPE-2.md` for the threat model and checklist.

## Phase 1: OTP and core web testing
- **Email OTP**: built-in catch-all SMTP inbox (`SMTP_PORT`, default 2525). Point your staging app's SMTP at it; the bot signs up with a fresh `qa+xxxx@testpilot.local` address and reads the code.
- **SMS OTP**: `TwilioProvider` (polls the Messages API) or `WebhookSmsProvider` (MSG91, Exotel, any SIM gateway POSTs inbound SMS).
- **TOTP / authenticator 2FA**: RFC 6238 generator from the shared secret (`--totp-secret`).
- **Magic links**: `inbox.waitForLink()`.
- **OTP UI**: handles a single code field or split 4–8 digit boxes.
- **OTP security checks** (on by default after an OTP login): code leaked in responses, bypass using the pre-verification session, reuse, wrong code accepted, no brute-force limit, short codes. Each finding has steps to reproduce.
- **Form validation** (`--forms`): very long input, XSS, SQL injection, Unicode, whitespace, invalid email and phone. Client-side validation is bypassed so the server is what gets tested. Catches 5xx, executed XSS, JS errors and accepted bad input, with screenshots.
- **Knowledge files** (`knowledge/*.md`): login URL, credentials, OTP method and business notes per URL pattern (see `demo/knowledge/login.md`).
- **Evidence**: screenshots on serious findings, optional video (`TESTPILOT_VIDEO=1`, needs `npx playwright install ffmpeg`), and `report.md` with repro steps.

```bash
# demo: buggy OTP app (SECURE=1 for the fixed version)
node demo/otp-app.mjs
npm run cli -- http://localhost:5070/dashboard --knowledge=demo/knowledge --forms --aggressive
# or without knowledge files:
npm run cli -- https://staging.app.com --login=/login --otp=email --forms
npm run cli -- https://staging.app.com --login=/login --otp=totp --user=qa@app.com --totp-secret=JBSWY3DPEHPK3PXP
npm test   # 35 unit and integration tests
```

## Run
```bash
npm install
npm run cli -- https://staging.your-app.com --pages=10 --api-fuzz
npm run api   # then: curl -XPOST localhost:4000/v1/runs -H 'content-type: application/json' -d '{"url":"https://staging.your-app.com","apiFuzz":true}'
```
Uses system Chrome (`CHROME_PATH`, default `/usr/bin/google-chrome`).

Demo: `node demo/app.mjs` starts a deliberately buggy app on :5055; the engine finds its IDOR, JS crash, broken link, missing headers and DoS.

## Safe mode: lower risk, NOT zero risk
**Always test a staging environment with test accounts.** Default ("safe") mode greatly reduces the chance of changing data, but it
cannot guarantee it: an app can change data in ways no outside tool can reliably recognize (e.g. a GET endpoint with side effects
named `/api/x`, or a write hidden in a WebSocket message on a page we don't click). What safe mode does:
- **Blocks** every non-GET request from the browser (POST/PUT/PATCH/DELETE, beacons, workers, iframes), **all WebSocket traffic**, and GET
  requests that look like writes (method overrides like `?_method=DELETE` / `X-HTTP-Method-Override`, and URLs such as `/delete`, `/destroy`,
  `/archive`, `/purge`, `/close`). Everything blocked is listed in the report.
- **Switches off background workers** (Worker/SharedWorker) before page scripts run, and checks **every** request type (pages, fetch,
  scripts/JSONP, stylesheets, media, fonts, module imports) for write-like URLs and any method-override header/parameter.
- **The egress proxy is the main checkpoint.** Every run's browser traffic goes through it (hosted and local CLI runs alike), and it
  **decrypts HTTPS** with a per-run key that only that run's Chrome trusts (`--ignore-certificate-errors-spki-list`; keys live in
  memory only, never on disk, gone after the run). So the safe-mode rules apply to **every channel**: page requests, workers, redirect
  hops, scripts, stylesheets, fonts, media, beacons, `ws://` and `wss://` WebSockets. The browser-level checks remain as a second layer.
- The proxy verifies the real site's TLS certificate. For staging servers with self-signed certificates use `--insecure-tls`: it relaxes the check **only for the site under test** (and its `apiOrigins`); every other site the page contacts (SSO, payments, CDNs) is still fully verified.
- The proxy only accepts tunnels to servers that actually answer, so browser fallbacks (e.g. Chrome trying https:// before http://) work.
- **Only clicks things with a clearly read-only purpose** (links, tabs, search, filters, sort, pagination, "show more", details). Buttons like
  Save, Submit, Apply, Go, OK are not clicked. Forms are filled but only search/filter forms are submitted.
- Never follows destructive links, never fuzzes a destructive form, addresses elements by a unique tag and re-checks each one live before acting.
- Login: credentials are only typed on the login site (or origins you list in `apiOrigins`); if the login page redirects elsewhere the run stops.
  During login, writes are allowed only to those origins.
- API replays in safe mode: read-only and never to URLs that look like writes; no "neighbouring ID" (IDOR) probes, no OTP verify attempts.
- **`--aggressive` (staging + test accounts only)** turns all of this off: real clicks on any non-destructive button, form submissions,
  write-endpoint fuzzing, IDOR probes, OTP verify attempts and brute force.

## Knowledge files and tenants
- Credentials in knowledge files (`email`, `password`, `totpSecret`, ...) are only used if the file names its site: `site: staging.myapp.com` (or `*.myapp.com`). They can never be typed into another site's login page.
- The hosted API never reads the server's `./knowledge` folder.
- Multi-tenant API keys: `TESTPILOT_API_KEYS="acme=<key>,globex=<key>"`. Each tenant only sees its own runs (others get 404).
- **Active tests need an approved site.** `TESTPILOT_TENANT_SITES="acme=staging.acme.com|*.acme.dev,globex=qa.globex.io"`.
  Read-only crawling works on any public site. `aggressive`, `apiFuzz`, `formValidation` and `insecureTls` return
  `403 site_not_approved` unless the start URL and login URL are approved for that tenant; OTP security replays are
  skipped (`"skipped": ["otpSecurity"]` in the response). `*.domain` covers subdomains only; `*` and `*.com` are refused.
  Self-service domain verification replaces this list in a later phase (see SCOPE.md).
- **Retention:** run files (screenshots, report, generated tests) live in `TP_OUT_ROOT` (default `./output`), are deleted
  with `DELETE /v1/runs/:id` (owner only; 409 while running), when a run is evicted, and automatically after
  `TP_RETENTION_HOURS` (default 168). Leftover run folders from an earlier server process are cleaned up too.
- **Behind a load balancer** set `TP_TRUST_PROXY` to the number of proxy hops (e.g. `1`) or the proxy addresses, so failed-key
  limits apply per real client. A valid key is always accepted, even from an address blocked for failed attempts.

## Login is proven, not assumed
A run asked to log in reports `auth.loggedIn: true` only when the login form is gone (and `successUrl`, if set, matches).
Otherwise it records a critical "Login failed ... Pages behind the login were NOT tested" finding and the run fails.
A rejected password is never typed a second time (protects your test account from lockout).

## Run isolation (Phase 0)
Each hosted run executes in its own locked-down container on a firewalled network: see **infra/README.md**.

## Network safety (SSRF guard)
- Only `http`/`https` URLs. Private, loopback, link-local and cloud-metadata addresses (incl. encoded forms like `2130706433`, `[::ffff:127.0.0.1]`) are refused.
- The browser's traffic goes through a built-in egress proxy that checks **every** connection: redirects, sub-resources, WebSockets, HTTPS tunnels. It connects to the exact IP it validated (stops DNS rebinding).
- API replays (fuzzing, OTP checks) re-check every redirect hop.
- **CLI:** private addresses are allowed **only when the site under test is itself private** (e.g. `localhost:3000`). Testing a public site, private/internal addresses are blocked automatically, so its pages can't read services on your machine or network. `--block-private` blocks them always.
- **Cloud metadata and host agents** are blocked in every mode, even with private addresses allowed and even with `treatAsPublic`: all of 169.254.0.0/16, Azure WireServer `168.63.129.16`, Alibaba `100.100.100.200`, Oracle `192.0.0.192`, IPv6 `fe80::/10`, `fd00:ec2::254` (AWS), `fd20:ce::254` (GCP), the same addresses hidden in IPv4-mapped / NAT64 / 6to4 forms, and the metadata hostnames of AWS, GCP, Azure, Tencent and Equinix. The Phase 0 egress firewall rejects the same ranges at network level.
- **"Is the site under test private?" fails closed**: if DNS fails or anything is unclear, the site counts as public, so private addresses stay blocked.
- **Hosted API:** private targets refused unless `ALLOW_PRIVATE_TARGETS=1`.

## Secrets and browser isolation
- **Run as a normal user, not root.** Chrome's sandbox can't work as root, so TestPilot refuses to start it as root unless `TESTPILOT_ALLOW_ROOT_BROWSER=1` is set (unsafe for untrusted sites). In Docker, add `USER node`.
- **Nothing secret is written to disk.** Session cookies, auth headers, OTP codes, passwords, tokens and secret URL parameters are replaced with `[REDACTED]` in `run.json`, `report.md`, the generated tests and API responses. Output folders are owner-only (700/600).
- Screenshots are not redacted: avoid showing secrets on screen in staging (e.g. an OTP displayed on the page).
- **Raw request/response bodies are never written to disk.** `run.json` stores only their structure (e.g. `{"user":{"email":"string"}}`), which is enough to generate tests. Finding evidence is a short snippet that is redacted *before* it's cut. URLs keep readable parts (slugs, IDs, search terms) and lose token-like parts. High-confidence formats (JWT, Bearer, `sk_`/AWS keys, PAN, Luhn-valid cards) are redacted anywhere.
- Every response read is size-capped (1 MB for replays, 64 KB for captures): a hostile server can't exhaust memory.
- Replays (API fuzzing, OTP checks) only go to the app's **exact origin**, or origins you list: `apiOrigins: https://api.example.com` or `apiOrigins: *.example.com` in a knowledge file. Sibling subdomains are not automatic (on shared platforms like zendesk.com they're other companies); if the app calls one, the report tells you it wasn't tested.
- The browser's egress proxy needs a per-run password, allows ports 80/443 on any public host and other ports only on the app's own host, and Chrome flags are allowlisted (the sandbox can't be weakened).

## Other hardening
- API: strong keys only (32+ random chars), 10 wrong keys per minute per IP -> blocked 15 min, keys/tokens never logged, queue cap (`MAX_QUEUE`, default 20) and stored-run cap (`MAX_STORED_RUNS`, default 200).
- OTP: works for cookie- and token-based apps (bypass check uses only pre-verification credentials), reads success/failure from the response's meaning, handles alphanumeric and spaced codes, optional `otpFrom:` sender filter in knowledge files against spoofed codes.
- Test inbox: only accepts mail for its own domain, 1 MB per message, keeps the newest 500 for 1 hour, refuses to listen publicly unless `SMTP_ALLOW_REMOTE=1`.
- Report: text from the tested site is escaped (no injected links/images/HTML). Stored XSS is detected on any page. Repeated findings list every location. Chrome's own background traffic is switched off.

## Layout
```
src/engine/  explorer.ts  planner.ts  apiFuzz.ts  generate.ts  run.ts  types.ts
src/api/     server.ts   (Fastify)
src/cli.ts
```

## Roadmap to SaaS
1. Postgres + BullMQ workers in Docker, S3 artifacts (screenshots, traces)
2. Orgs/users/API keys, plans (Starter/Growth/Enterprise), token + minute metering, spending limits
3. GitHub app for dynamic PR testing; scheduled plans
4. Regression replay + baselines + self-healing selectors; visual diffs
5. Next.js dashboard, coverage & performance reports
6. i18n/geo, multi-app flows, then mobile (Appium/device farm) and voice
