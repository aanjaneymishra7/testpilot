# Phase 2A: platform foundation — scope, threat model, plan

Goal: turn the Phase 1 engine into something customers can sign up for and use themselves:
accounts, teams, their own API keys, self-verified domains, results that survive restarts, hosted email OTP, a dashboard.
Same working rules as Phase 1 (SCOPE.md): every piece tested in all four cases, break-it rounds, same stopping rule.

## 1. Tech choices (standard, boring, easy to run)

| Need | Choice | Why |
|---|---|---|
| Database | **PostgreSQL 16** | Reliable, one service; also runs the queue (no Redis to operate) |
| Job queue | **The runs table itself** (Postgres `FOR UPDATE SKIP LOCKED`) | Changed from pg-boss during build: one source of truth for a run's state, no second job store to keep in sync. Several workers, survives restarts, fencing by attempt number |
| DB access | **`pg` + plain SQL migrations** | No ORM magic; every query parameterised (no SQL injection by construction) |
| Passwords | **scrypt** (Node built-in) | Memory-hard, no native dependency |
| Sessions | **Server-side sessions in Postgres**, `HttpOnly; Secure; SameSite=Lax` cookie, CSRF token on forms | Revocable (logout everywhere, remove a member); nothing secret in the browser |
| API keys | **Shown once, stored only as SHA-256 hash**, prefix visible (`tp_live_ab12…`) | A database leak doesn't leak usable keys |
| Email OTP inbox | Phase 1 SMTP inbox, made multi-tenant, domain from `INBOX_DOMAIN` | Built and tested against simulated mail here; goes live once a real domain's MX points at the server |
| Dashboard | Server-rendered HTML pages from the same Fastify app (no SPA build) | Small, fast, fewer moving parts; strict CSP |

## 2. Threat model (additions to Phase 1)

| Attacker | Must hold |
|---|---|
| **Anonymous user** | Can't sign in as someone else (no password guessing at scale, no account enumeration, no session fixation/theft), can't create unlimited accounts cheaply, can't reach anything without a session or key |
| **Member of org A** | Can never read, change, delete or even detect org B's runs, domains, keys, members or OTP emails, through API, dashboard, IDs, file downloads or timing |
| **Member (non-owner) of an org** | Can't do owner-only things (invite/remove members, create/revoke keys, delete the org) |
| **Someone claiming a domain they don't own** | Can't pass verification (DNS TXT / file token is random, per org, per domain); verification is re-checked before active runs; a lost domain stops being verified |
| **Hostile site under test** | Everything from Phase 1, plus: can't inject script into the dashboard via findings/titles/URLs (escaping + CSP), can't get mail into another run's inbox |
| **Attacker with a copy of the database** | Gets no passwords (scrypt), no API keys or session tokens (hashes only), no OTP codes older than retention |
| **Crashes and restarts** | A server or worker crash loses no queued run; a run whose worker died is marked `error`, never stuck `running`; nothing runs twice by accident |

Out of scope for 2A: billing/plans, SSO/SAML, email delivery of invitations/password resets through a real mail provider
(built against a simulated sender; plug in a provider at deploy), multi-region.

## 3. Build order (each step: build, test all four cases, then the next)

1. **Database + migrations**: schema for orgs, users, memberships, sessions, api_keys, domains, runs, findings, run_files;
   migration runner that is safe to run twice; tests on a real Postgres.
2. **Accounts**: sign up, email verification, login/logout, password reset, sessions, login rate limits, no user enumeration.
3. **Orgs and roles**: create org, invite member, accept, remove, owner/member permissions; every query scoped by org.
4. **API keys**: create (shown once), list, revoke, last-used; API auth moves from env vars to the database
   (env keys kept only for `--insecure-local` dev).
5. **Domain verification**: DNS TXT and `/.well-known/testpilot-verify.txt` methods, re-check on a schedule and before active runs;
   replaces `TESTPILOT_TENANT_SITES`.
6. **Persistent runs + queue**: runs, findings and files in Postgres/disk via pg-boss; worker processes pull jobs and run them
   in their Phase 0 containers; crash recovery; retention moves to the database.
7. **Hosted email OTP inbox**: per-run addresses on `INBOX_DOMAIN`, mail only delivered to the run that owns the address,
   size/rate limits, retention.
8. **Dashboard**: sign in, runs list, start a run, live status, report view, file downloads, members, keys, domains.

Then a full break-it round against this file and the Phase 1 one.

## 4. "Done" for 2A

- [x] Every step has tests for: works / fails honestly / can't be abused / cleans up (mutation-checked: each key protection removed on purpose was caught).
- [x] Cross-org isolation tests for orgs, keys, domains, runs, files and the inbox: org B's IDs from org A's session/key → 404, nothing changes.
- [x] Restart test: queued runs survive a server + worker restart and run once; a dead worker's run → error (not retried), its late result ignored.
- [x] All Phase 1 tests and proofs-of-concept still pass (247 tests as a normal user, 7/7 Docker isolation as root).
- [ ] One full review round (me + independent reviewer) finds nothing high/critical in scope.  ← next

## 5. Needs from outside this sandbox (later, at deploy)

- A domain for the OTP inbox with MX records pointing at the server (e.g. `inbox.yourproduct.com`).
- An email-sending provider for verification/invite/reset emails (e.g. SES, Postmark, Resend).
- A Postgres server (managed is fine).
