# Phase 1: scope, threat model and "done" checklist

This file decides what Phase 1 must do, what it deliberately does not do, and when it counts as finished.
Every review round is judged against it: a finding inside scope must be fixed; a finding outside scope is logged for a later phase.

## 1. What Phase 1 is

A test engine plus API that, given a website, crawls it in a real browser, logs in (password, email OTP, SMS OTP, TOTP),
and reports bugs (broken pages, 5xx, broken links, form validation, OTP security weaknesses, API issues).

Runs come from two places:
- **CLI** on the tester's own machine (local or staging sites).
- **API server** for multiple tenants, each run in its own locked-down container (Phase 0 isolation).

## 2. Who we defend against (threat model)

| Attacker | What they control | What must hold |
|---|---|---|
| **A hostile website under test** | Every byte the browser receives: pages, scripts, redirects, DNS answers, TLS, timing | It cannot reach our infrastructure, the tester's machine, cloud metadata or other tenants; cannot crash or hang the run, the worker or the API; cannot read secrets (API keys, passwords, OTPs, TOTP secrets); cannot make the report lie in our name beyond its own pages |
| **A tenant (paying customer) acting badly** | Their API key and the run request | Cannot see or affect other tenants' runs, results or files; cannot exhaust shared capacity; **cannot use active/aggressive testing against websites they have not been approved for** |
| **An anonymous internet user** | Network access to the API | Cannot use the API without a key; guessing keys is infeasible; cannot lock out real tenants |
| **A third party on the network path** | Traffic between our worker and sites | Certificate checks stay on, except for the one staging site a tenant explicitly marked `insecureTls` |

Out of scope for Phase 1 (logged, not fixed now): a compromised host or Docker daemon; Chrome 0-days that escape both the
Chrome sandbox and the container; billing/accounts; denial of service at the network layer (that is the load balancer's job).

## 3. Product decisions taken for Phase 1

- **Who may run active tests against which site.** Read-only (safe mode) crawling of any public site is allowed, like a normal
  browser visit. Active testing (`aggressive`, `apiFuzz`, `formValidation`, `insecureTls`, OTP security replays) is only allowed
  on sites the operator has approved for that tenant (`TESTPILOT_TENANT_SITES`). Self-service domain verification
  (DNS TXT record / file on the site) comes with accounts in a later phase and replaces this list.
- **Data retention.** Run results and files (screenshots, report, generated tests) are kept for `TP_RETENTION_HOURS`
  (default 168 h = 7 days), can be deleted by their owner at any time, and are deleted from disk whenever the run is removed.
- **Login must be proven.** A run that was asked to log in only says "logged in" when the login form is gone (and the
  optional success URL matches). Otherwise it is a critical finding and the run fails. A wrong password is typed at most once per run.

## 4. "Done" checklist (every feature, every fix)

For each feature, tests must cover all four kinds of case, not only attacks:

1. **Works**: the happy path does the right thing.
2. **Fails correctly**: wrong password, wrong OTP, no OTP arrives, site down, site slow, site returns garbage, disk/permission errors.
   The run must end with an honest status (`failed`/`error`, never a false `passed`) and a clear message.
3. **Can't be abused**: the attackers in section 2 can't use it to break a rule in that table.
4. **Cleans up**: no leftover processes, listening ports, containers, temp files or memory growth after the run, including when it is killed or times out.

Plus, for the whole system:
- [ ] Full test suite passes as a normal user, and the isolation suite passes as root with Docker.
- [ ] Every proof-of-concept from every review round still shows the attack blocked.
- [ ] Fuzz test: untrusted-input parsers never throw.
- [ ] Each fixed bug has a regression test that fails on the old code.
- [ ] README and REVIEW-RESPONSE describe the current behaviour.

## 5. Stopping rule

Phase 1 is final when one complete review round (my own attacks **plus** an independent reviewer, both against this file)
finds **nothing high or critical inside scope**. Medium/low findings inside scope are fixed or explicitly accepted here;
anything outside scope goes to the backlog below.

## 6. Backlog (outside Phase 1)

- Self-service domain verification (replaces `TESTPILOT_TENANT_SITES`).
- Hosted inbound email for OTP, accounts, billing, Postgres/queue instead of in-memory state.
- Real-world validation: live sites, Twilio/MSG91, real AI key.
- Result integrity against a fully compromised worker container (signing results).
