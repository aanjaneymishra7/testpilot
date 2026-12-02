# Response to the independent security review (F1-F11)

Every finding was reproduced with the reviewer's own PoC before fixing, fixed, then re-tested with the same PoC.
Permanent regression tests: `test/review-findings.test.ts` (uses the reviewer's hostile site, `test/fixtures-harm-site.mjs`), plus additions in `test/api-auth.test.ts`, `test/safety.test.ts`, `test/otp-security.test.ts`.

| ID | Finding | Fix | Before -> after (reviewer PoC) |
|---|---|---|---|
| F1 | 2 concurrent email-OTP runs crash the API (EADDRINUSE) | One shared inbox per process, per-run random addresses; `listen()` rejects cleanly; hosted runs each have their own container anyway | API DOWN -> both runs processed, API up |
| F2 | Unescaped / duplicate `name` selectors click the wrong element | Selectors are only unique `[data-tp=N]` tags; live re-check before every action (exactly 1 match, same label, still safe); **network-level write block** in default mode | `DELETE /api/items/7` -> nothing sent |
| F3 | Login step clicks the first visible button | Only safe buttons inside the login form (login phrases like "Send OTP" allowed); else press Enter | `POST /api/account/close` -> nothing sent |
| F4 | Shared ./knowledge + path-only matching leaks credentials across tenants | Credentials only from files with a matching `site:`; hosted API never loads ./knowledge (in-process and containers) | Customer A's email/password/TOTP returned for attacker.example -> nothing returned |
| F5 | Button-less forms fuzzed even if marked destructive | Action/class/id always checked; plus write block | 5x `POST /team/remove-member` -> nothing sent |
| F6 | Crawler follows destructive GET links | Link text + URL words checked (`/projects/7/delete`, `/account/close`, `?action=remove`) | `GET /projects/7/delete` -> not followed |
| F7 | Word list misses Confirm/OK/Leave/Disconnect/... | All 23 reviewer examples + more added; bare OK/Yes/Confirm treated as dangerous; the write block is the real backstop | 23 allowed -> 0 allowed |
| F8 | Header redaction by fixed list | Pattern on header names (token/key/secret/session/auth/...), values also scrubbed everywhere; CORS headers excluded | 6 secret headers in clear -> all redacted |
| F9 | Safe mode still sends OTP verify attempts | Wrong-code and reuse checks moved behind `--aggressive` | verify attempts in safe mode -> none |
| F10 | No tenant isolation in the API | `TESTPILOT_API_KEYS=tenant=key,...`; runs owned by tenant; other tenants get 404 / empty list | any key reads all runs -> own runs only |
| F11 | Form with Delete + Cancel treated as safe | Skip if ANY button is dangerous | fuzzed -> skipped |

Also fixed while verifying:
- **Random API keys falsely rejected** (~1-2%: e.g. a random hex key containing "4567"). Patterns now only count when they cover >=25% of the key; entropy threshold set below the measured minimum of random keys (0 / 2000 rejected in tests).
- **Safe mode reported its own block as app crashes** ("Failed to fetch"). Errors caused by our block are no longer reported as bugs.
- IPv6 gaps from the review (Teredo, discard, ORCHID) are now blocked.

Known trade-offs:
- In safe mode, server-side form validation (e.g. a 500 on long input) can only be found with `--aggressive`.
- Links whose URL contains verbs like "delete", "close", "send" are not crawled, even harmless ones like a blog post titled "how-to-delete-files".
- A genuine "Failed to fetch" bug on a page where we also blocked something is suppressed.

---

# Second review (R1-R9) + write-block attacks (W1-W5)

Each finding was reproduced with the original PoC, fixed, and re-tested with the same PoC. Regression tests: `test/review2-findings.test.ts`
(fixtures: the reviewer's hostile page `test/fixtures-safe-target.mjs`, my page `test/fixtures-ws-site.mjs`), plus `test/api-auth.test.ts` (R7).

**README corrected:** safe mode is now described as *lower risk, not zero risk*; always test staging with test accounts.

| ID | Finding | Fix | Before -> after |
|---|---|---|---|
| R1 / W1 | WebSocket messages bypass safe mode | Safe mode closes every WebSocket before it connects (`routeWebSocket`); during login only to the login site | `{"op":"deleteProject","id":7}` reached server -> WebSocket never connects |
| R2 | Safe-mode API fuzzer replays side-effecting GETs and probes id+1 | Never replays write-like GETs; IDOR probes only with `--aggressive`; OTP bypass replays skip write-like URLs | `GET /api/messages/8/delete` with session -> nothing sent |
| R3 | Credentials typed into another site after a redirect | Identifier/password/OTP only typed while on the login site (+ `apiOrigins`); otherwise the run stops with a clear message; login writes only to the login site | password received by other site -> nothing received |
| R4 / W2-W5 | Write-like GETs: `?_method=DELETE`, `X-HTTP-Method-Override`, `<img>` to `/destroy`, `/archive`, GET forms (`/purge`, `/items/7?title=`) | Route handler blocks GETs that look like writes (method overrides, write verbs in path/query, GraphQL mutations); **safe mode only clicks clearly read-only elements** (links, tabs, search, filters, next, show more...) | 5 writes reached server -> 0 |
| R5 | A held-open WebSocket hangs the run forever | Proxy tracks and destroys every socket on close (max 2 s); overall run deadline (`maxRunMs`, default 10 min) | never finished -> ~1 s (also verified with WebSockets allowed in aggressive mode) |
| R6 | Login = blanket write allowance; generic buttons anywhere | Login writes only to the login site; generic Confirm/OK/Submit only trusted inside the login form | n/a (suspected) -> restricted |
| R7 | No per-tenant fairness | `MAX_QUEUED_PER_TENANT` (5) and `MAX_STORED_PER_TENANT` (100) | one tenant could fill the queue -> 429 for that tenant only |
| R8 | Unbounded captured requests | Max 2000 recorded network calls per run, noted in report | unbounded -> capped |
| R9 | NAT64 local-use 64:ff9b:1::/48 public | Blocked | allowed -> blocked |

**Trade-off (by design):** in safe mode, Save/Apply/Go/OK/Submit buttons are not clicked and write-looking URLs are not requested, so
safe mode explores less of an app and finds no server-side form bugs. `--aggressive` on staging restores full coverage.

---

# Third review (T1-T6) + resource-type attacks (X1-X6): Step 1 patches

Regression tests: `test/review3-findings.test.ts` (fixture `test/fixtures-resource-site.mjs`) and `test/api-auth.test.ts` (T6).
The worker test has an aggressive-mode control showing the same page DOES deliver `DELETE /api/items/3` and WebSocket frames when writes are allowed.

| ID | Finding | Step 1 fix | Before -> after |
|---|---|---|---|
| T1 | SharedWorker requests bypass routing | Worker/SharedWorker disabled by init script in safe mode | `DELETE /api/items/3` reached server -> nothing |
| T2 | WebSocket inside a Worker bypasses `routeWebSocket` | Same (no workers) | WS frame reached server -> nothing |
| T3 / X1-X5 | Write-like GETs via script/JSONP, stylesheet, media, import(), font | Every resource type checked | 6 writes after one tab click -> 0 |
| T4 / X6 | Unknown override header names (`x-method: PUT`) | Any header or query param named like method/verb with a non-GET value | reached server -> blocked |
| T5 | Redirect hop to a write-like URL followed | Proxy enforces safe mode on every plain-HTTP request incl. redirect hops; redirects to write-like URLs are reported in all cases | `GET /api/items/7/delete` reached server -> stopped at proxy (HTTP) |
| T6 | Two tenants can evict a third tenant's results | Global eviction takes from the tenant storing the most runs | victim's run deleted -> survives |

**Still open after Step 1 (needs Step 2, proxy that inspects HTTPS):** over HTTPS, redirect hops are not stopped (only reported);
and anything the browser layer doesn't see is only covered for plain HTTP. Also in CLI mode with private targets there is no proxy at all.
Trade-off: safe mode blocks any script/stylesheet/font whose URL contains a write verb (e.g. `/assets/update-banner.js`), and disables
workers; some pages may render less completely in safe mode.

---

# Step 2: the proxy decrypts HTTPS and is the one checkpoint for every request

**Why:** all 15 safe-mode bypasses (R1, R4, W1-W5, T1-T5) came from enforcing inside the browser via Playwright's request routing,
which does not see every channel (workers, redirects, some resource types, WebSockets in workers).

**What changed**
- `src/net/mitm.ts`: per-run CA + leaf key (ECDSA P-256, generated in ~14 ms, memory only). Chrome trusts only this leaf key via
  `--ignore-certificate-errors-spki-list`; no system trust store change, no global "ignore certificate errors".
- `src/net/egressProxy.ts`: CONNECT tunnels are decrypted (TLS) or read as plain HTTP (sniffed by first byte, e.g. `ws://`); every
  request and WebSocket upgrade goes through the same policy; upstream TLS verified by Node (`--insecure-tls` for self-signed staging);
  Host header and TLS SNI must match the checked tunnel host (no domain fronting); tunnels only accepted if the real server answers.
- Every run uses the proxy, including local CLI runs with private targets (previously no proxy at all).
- `safeModeVerdict` in `src/engine/safety.ts` is the single safe-mode rule used by the proxy.

**Verified** (`test/step2-proxy.test.ts`):
- the proxy ALONE (Playwright routing and worker switch-off disabled) stops all 8 channels over HTTPS: SharedWorker DELETE, worker
  `wss://` frames, JSONP script, stylesheet, font, odd override header, sendBeacon POST, redirect hop to `/delete`;
- control: with writes allowed the same page delivers all of them (and `wss://` relays correctly);
- a Chrome without the run's key fingerprint rejects the interception certificate;
- upstream: untrusted cert -> 502 + clear finding; trusted CA -> 200; `--insecure-tls` -> 200;
- Host-header and SNI fronting refused; full engine over HTTPS writes nothing and no private key reaches any output file;
- every earlier PoC from rounds 1-3 re-run: all still blocked. Container isolation suite: 7/7.

**Found and fixed while building it:** peeked TLS bytes lost when handing the socket to TLS (fixed with an in-memory Duplex);
no certificate for SNI-less (IP-address) handshakes; Chrome's automatic https:// upgrade no longer fell back to http:// because
the proxy answered 502 instead of failing the tunnel (proxy now behaves like the network); proxy-generated 403/502 no longer
reported as app errors.

**Limits:** sites that pin certificates in their own client code would refuse the interception; safe mode remains "lower risk,
not zero risk" (a write behind an innocent URL like `/api/x7` cannot be recognised by any outside tool).

---

# Fourth review (V1, V2) + proxy hardening

Regression tests: `test/review4-findings.test.ts`.

| ID | Finding | Fix | Before -> after |
|---|---|---|---|
| V1 | A public site tested from the CLI (default) could read the tester's localhost services / cloud metadata and exfiltrate them | Private addresses only when the site under test is itself private; otherwise blocked automatically (with a note in the report). Cloud metadata blocked in every mode, even with private addresses allowed | public site received `{"aws_secret":...}` -> received nothing |
| V2 | One malformed URL (`%zz`) crashed the proxy, the run, or the whole in-process API | Undecodable URLs fail closed (blocked); every policy call in the proxy is contained (an error blocks that request); all proxy handlers catch async errors; process-level safety nets in API, CLI and worker. Also fixed an unguarded decode in redaction | proxy process exit 1 -> request 403, proxy keeps serving, run writes its report |
| (gap) | No per-request timeout in the proxy | 30 s upstream idle timeout per request, 2 min idle for WebSockets, header/request timeouts on the proxy's own servers | a never-answering upstream held the connection -> dropped after the idle timeout |
| (gap) | Unlimited simultaneous tunnels | Max 256 tunnels per run (503 beyond) | unlimited -> capped |


# Fifth review (P1, M1, M2) + final robustness pass

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| P1 | If DNS failed while checking whether the site under test was private, the check "failed open": a public site kept access to the tester's private network | The check fails closed: any error, an empty DNS answer, or a single public/metadata address means "public", so private addresses stay blocked | allowPrivate stayed on for a public site -> downgraded, with a note in the report |
| M1 | Some cloud metadata / host-agent endpoints were reachable when private addresses were allowed (Azure WireServer 168.63.129.16, Alibaba 100.100.100.200, Oracle 192.0.0.192, GCP IPv6, encoded forms) | One metadata check, run on every resolved address in every mode before anything else; also added to the egress firewall | reachable -> blocked in all modes and encodings |
| M2 | Metadata hostnames for some clouds were not on the list | Hostname list extended (Azure, Tencent, Equinix, EC2 instance-data) | allowed -> blocked |
| (found in final pass) | A run stopped by its time limit could leave its egress proxy listening (about 1 in 8 runs): browser cleanup threw and skipped closing the proxy | Each cleanup step is independent; the proxy and browser are always closed | 2/15 runs leaked -> 0/30; regression test added |
| (final pass) | Crash-safety of untrusted-input handling | Deterministic fuzz test: 2,500+ garbage URLs, IPs, headers, bodies, labels, emails/SMS through every parser; none may throw | new test, passes |

Final verification: 161 tests pass as a normal user (8 skipped need root/Docker), 7/7 isolation tests pass as root in Docker, and every proof-of-concept from rounds 1–5 now shows the attack blocked.


# Sixth review (round 6), judged against SCOPE.md

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| L1 | With password login (`otp: none`) a wrong password still gave status **passed**, no findings, no login status: nothing behind the login was tested and nobody was told. The wrong password was also typed twice (account-lockout risk) | Login is proven: password form gone (+ successUrl if set), else a critical "Login failed" finding and the run fails; `auth.loggedIn` always set. The second password entry only happens for real two-step logins (no password field on the first screen). Invalid successUrl regex fails the check instead of crashing | wrong password: passed -> failed + critical; password POSTs 2 -> 1 |
| A2 | Any tenant could aim aggressive mode / fuzzing / form probes / OTP replays at any website from our servers | Operator-approved sites per tenant (`TESTPILOT_TENANT_SITES`), checked before any DNS lookup; read-only crawling stays open; OTP replays skipped on unapproved sites | any site -> 403 `site_not_approved` |
| A3 | 11 bad keys from one IP locked out real tenants on that IP for 15 min; behind a load balancer everyone shares one IP | A valid key is always accepted; guessers stay blocked. `TP_TRUST_PROXY` (hop count or proxy addresses; `true` refused) gives per-client limits behind a load balancer | legit tenant 429 -> 200 |
| A4 | Run files (screenshots of logged-in pages, reports) were never deleted, even after the run was evicted | `DELETE /v1/runs/:id`; files deleted on eviction; retention sweep (`TP_RETENTION_HOURS`, default 7 days) including folders left by earlier processes; only UUID folders are ever touched | kept forever -> deleted on schedule / on request |
| A6 | `--insecure-tls` disabled certificate checks for every site the page contacted | Applies only to the site under test and its apiOrigins | third-party bad cert accepted -> refused |
| (robustness) | An unexpected error in an in-process run could leave it "running" forever, using the tenant's quota | Marked `error` with the message | stuck -> error |

Each fix has a regression test that fails on the old code (verified by swapping the old code back in).
Verification: 171 tests pass as a normal user (8 skipped need root/Docker), 7/7 isolation tests as root in Docker,
every proof-of-concept from rounds 1-6 shows the attack blocked.

# Round 7: Phase 2A review (independent reviewer + own attacks), high + medium fixed

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| 1 (high) | Every database rate limit was check-then-record: a burst of simultaneous requests all saw the old count | One atomic limiter (`src/platform/ratelimit.ts`): count + reserve under a per-key lock in one transaction, BEFORE the work; used by login, sign-up, reset/verify mails, API keys, domain checks, invites. Reset requests serialised per user | 200 guesses -> all checked, right one got in => 10 checked, rest 429; 120 sign-ups -> 120 => 20; 50 DNS checks => 10; 30 reset mails + 8 live links => 3 + 1 |
| 2 | Password hashing used Node's shared thread pool: a login flood stalled file reads and DNS for the whole server | scrypt on 2 dedicated threads with a bounded queue; overload -> fast 503 "busy, retry" | 3 ms -> 11 s during a 400-login flood => 18 ms |
| 3 | Email abuse: "someone tried to sign up" notice unlimited per recipient; invites carried attacker-chosen org names from our domain | Notice at most once a day per address; invite emails contain no customer text (inviter's verified address only); 20 invites per sender per day, 3 per recipient per day | 60 notices => 1; phishing text in our mail => none |
| 4 | Per-IP and per-email login limits blocked correct passwords: one person could lock out an office / everyone behind a proxy / a targeted user | Remembered-browser cookie (OWASP device cookies, HttpOnly + SameSite=Strict): a browser that logged in before has its own 10-attempt allowance and isn't blocked by IP/email lockouts; cleared on password reset. Start-up warning when TP_TRUST_PROXY is unset | locked out => logs in; attackers without the cookie stay blocked |
| 5 | Domain verification only checked at submission | Worker re-checks right before an active run starts; lost verification -> run fails with a clear message; no checker configured -> fails closed | active run after domain removal => refused, never executed |
| (found while fixing) | The new hashing threads kept processes alive (a 'message' listener re-refs a worker), then exited too early when unref'd | Threads referenced only while busy | process hang => clean exit |
| (hardening) | Concurrent owner changes could in theory deadlock on membership rows | Org row locked first as the single queue point | — |

Lows, fixed afterwards:

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| 6 | Per-org running cap could be exceeded when many workers claimed at once | Claims serialised by a short transaction lock | cap 2 -> 5 running => exactly 2 |
| 7 | No HSTS header | `Strict-Transport-Security: max-age=31536000; includeSubDomains` on https deployments only (never on http dev) | missing => sent |
| 8 | Forgot-password / resend-verification timing differed for real vs unknown emails (~0.4 ms) | Both answer after a fixed floor (250 ms + jitter) | measurable gap => none |
| 9 | Opening an invite link while logged in joined the org immediately | Link shows the org and role with an "Accept invite" button; new `/invites/preview`; joining only on click | auto-join => explicit Accept |
Verification: 260 tests pass as a normal user (8 need root/Docker), 7/7 Docker isolation as root, every round-7 PoC blocked,
each fix mutation-checked (removing it makes its test fail).

# Round 13: Phase 2B review (independent reviewer + own attacks), all fixed

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| 1 (high) | YAML parsing was quadratic (library duplicate-key check) and ran on the web server's main thread: one upload froze the server | Linear parsing (`uniqueKeys:false`), line/anchor caps, and platform-side parsing on a separate thread with a 10 s limit | 0.71 MB spec froze all requests 27 s => 0.8 s upload, other requests unaffected |
| 2 | Validator compared huge enums against huge responses (37 s CPU) | Cached enum sets, shared work budget | 37 s => 1 ms |
| 3 | Active mode sent deletes without allowDelete via override headers/`_method` on PATCH/PUT and disguised GET paths | Effective method (overrides) checked for every method; URLs fully decoded; delete-like words found in camelCase/snake/kebab | sent => blocked |
| 4 | Secrets leaked into evidence (cut before redaction; cookie values; basic-auth password) | Redact first, then cut; each cookie value and the password registered as secrets | leaked => redacted |
| 5 (low) | Double-encoded delete path in read-only mode | Same decoding in the read-only check | sent => blocked |
| 6 (low) | API runs' allowed hosts included stale verifications | Only domains checked in the last 25 h and not failing | — |

Verification: 289 tests pass (8 need root/Docker), reviewer PoCs blocked, fixes mutation-checked.

# Round 14: Phase 2 final review

| # | Problem | Fix | Before -> after |
|---|---|---|---|
| 1 (high) | Unbounded concurrent spec-parsing threads (512 MB each); viewing a spec re-parsed it: 50 concurrent views OOM-killed the web process | At most 2 parse threads (192 MB each) + queue of 8, then 503 busy; endpoint list saved at upload, so viewing never re-parses | 50 views -> process killed => 40 parses bounded, 50 views instant |
| 2 (medium) | Override values like "DELETE, GET" / "GET, DELETE" evaded delete detection in active mode | Any override (header or `_method`) that mentions delete counts as a delete; decoded first | sent => blocked |

Own break-it round afterwards: a hostile spec hiding deletes / host switches in paths, header parameters and path examples sent nothing dangerous in active mode.
Verification: 292 tests pass (8 need root/Docker), fixes mutation-checked.

# Round 15: sign-off round (reviewer leads, verified and attacked by me)

| # | Problem | Fix | Result |
|---|---|---|---|
| T2 | `_method=DELETE` in a form/JSON body wasn't treated as a delete | Body overrides detected (linear scan, decoded) | blocked |
| T1 | One org could fill the shared spec-parsing queue | At most one parse slot per org (busy otherwise) | other orgs unaffected |
| T3 | A parse thread exiting silently would hold its slot | 'exit' handler frees it | slots always return |
| own | My first body check was a backtracking regex (814 ms on a crafted 100 KB body) | Linear scan in a short window after each `_method` | 3 ms |

Verification: 294 tests pass (8 need root/Docker); fixes mutation-checked.

## Round 16 (break-it): fixed
- R16-1 webhook replay with new delivery IDs → de-duplicated on repo+sha+url.
- R16-2 fork PR flood → max 2 untrusted runs per org; a superseded PR run is cancelled.
- R16-3 large diffs block the server → comparisons run off-thread (2 workers, timeout, 256 MB cap).
- R16-4 preview deploys got login → previews are always untrusted.
- R16-5 untrusted run could seed a baseline → never; accepting from one returns 409.
- R16-6 orphaned baseline files → deleted once unreferenced.
- `?wait` flood → 5 waits per org.

## Round 17 (re-review): fixed
- F1 webhook bursts held DB connections; failed deliveries were lost → per-org try-lock with no parked connection (503 after 20 s); a failed delivery's row is removed so redelivery works. Test + mutation-checked.
- F2 fork cap raced across repos → the lock is per org. (Verified by review; the race can't be reproduced in-process.)
- F3 concurrent accepts could delete a file in use → accepts lock the project row.
- F4 one org's heavy diffs caused false regressions for others → budget counts comparison time only, not queue wait.
- F5 CI script hot-looped → 2 s back-off when the server answers at once.
- F6 untrusted run with no baseline showed green → GitHub status "pending"; CI exits 2. Test + mutation-checked.

## Round 18 (Phase 3 re-review)
- HIGH cancelled run reported green to GitHub → fixed: green only for a finished run with a verdict; cancelled → "error". Test + mutation-checked; reviewer PoC blocked.
- Open (low, unproven): concurrent first-run seeding; accepting a stale run overwrites a newer baseline; link endpoint reveals private repo existence; repo link can be moved by a repo writer.

## Round 19 (Phase 4 break-it): no high/critical
- LOW–MED fixed: a custom viewport named like a device target ("pixel-8-portrait") is refused, so keys/files can't collide. Test + mutation-checked.
- Fixed: each device step (load, screenshot, checks, touch crawl) has one 45 s limit; a stuck page is closed and replaced, with an info finding. Test: a page that hangs only on touch devices no longer stalls the run.

## Round 20 (Phase 5 break-it): no high/critical — OPEN, not fixed yet
- MEDIUM (proven): an engine crawl that crashes part-way records engineRuns.<e>.error, and compare then treats the engine as
  skipped, so its other baselines are never "missing". A site that makes Firefox/WebKit time out hides its own regressions.
  Fix: exempt only engines refused by the gate (explicit `skipped`); a crash counts as missing or adds a major finding.
- LOW (unproven): the build fingerprint covers only the launcher file, not the engine libraries (libxul.so, WebKit libs).
- LOW (unproven): the verify record's default path is relative to the working directory.
- Not reviewed this round: plan caps, the dashboard engine tabs/picker, PR comment grouping.
- Also seen: orgs.test.ts "last owner" race test failed once in the full suite, passed 3/3 alone (Phase 2 code, untouched).

## Round 21 (Phase 6 break-it)
- HIGH fixed: self-hosted GitLab requests looked the host up again after the SSRF check (DNS rebinding → stored token sent
  to an internal host). All GitLab calls now go through guardedFetch: pinned to the checked IP, no redirects. Test with a
  rebinding resolver + a 302 test; mutation-checked; reviewer PoC blocked.
- LOW fixed: Bitbucket webhook refuses a missing/malformed signature before parsing the body.

## Round 22 (re-review): no high/critical
- Fix holds (single + multiple records, IPv6, IP literals, encodings, redirects, slow servers capped at 15 s).
- Low, not changed: the GitLab host is looked up twice per call (safe; redundant).
- Phase 5 round 20 items, now FIXED (tests + mutation-checked):
  - MEDIUM: a crashed engine no longer counts as skipped. Only engines the gate refused (`skipped: true`) are exempt;
    a crash's missing screenshots are regressions, plus a major "run did not complete" finding.
  - LOW: the build fingerprint covers the whole install folder (cached; re-hashed when any file's size/time changes).
  - LOW: the verify record must be absolute (default /var/lib/testpilot/engines-verified.json), owned by root or the
    server user, and neither it nor its folder writable by group/others.

## Round 23 (Phase 7 break-it): no high/critical — fixed after the round (below)
- MEDIUM (proven): issues inside iframes are not audited and nothing says so: a page (or a real checkout/login
  widget in an iframe) gets an accessibility PASS. Fix: audit every frame (isolated world per frame + axe.runPartial /
  finishRun), or at least an "audit incomplete" finding per frame that couldn't be audited.
- LOW (proven): content in closed shadow roots is invisible to axe and the keyboard walk. Fix: a "shadow content not
  audited" note when one is found.
- NIT: "audit incomplete" findings have no evidence.rule, so on device/engine runs the tag is mistaken for the rule in the
  baseline signature (stays distinct; only mislabelled). Fix: evidence.rule = 'audit-incomplete'.
- Design notes (not attacks): signatures are tag+rule+page, so more violations of an already-accepted rule on the same
  page go unnoticed; accepting an old "improved" run overwrites a newer baseline (same as behaviour); a frozen page's
  CDP session isn't detached after a timeout.
- FIXED: axe now runs in an isolated world in EVERY same-process frame (iframes: false per run, results merged, marked
  "inside an embedded frame"); frames it can't reach (other-process cross-origin, >10, not responding) give an
  "audit incomplete" finding. Closed shadow roots are counted (CDP DOM pierce) → "shadow-not-audited" note. Incomplete
  findings carry rule 'audit-incomplete'. The CDP session is always detached, even after a timeout. Tests +
  mutation-checked (main-frame-only and no-shadow-note both fail the test).
- Design notes above unchanged (coarse signatures; old-run accept; same as behaviour baselines).

## Round 24 (Phase 8 part: Plan page + support tool; Phase 7 frame fix re-check): no high/critical — FIXED in Phase 0 (see below)
- LOW (proven): support `find <email>` misses emails containing _ % \ (the LIKE-escaped string is also used for the exact
  email match). Fix: raw value for the email check, escaped value for ILIKE.
- LOW (proven): `set-plan … --by --reason "…"` records "--reason" as the operator. Fix: reject flag values starting
  with "--"; operator must start with a letter/digit.
- NIT: plan check `to in PLANS` lets inherited keys (toString) through to the DB constraint. Fix: Object.hasOwn.
- Held: plan API access (non-members 404, members no history, operator names never returned); no HTTP route changes a
  plan; no SQL injection; reason/plan shown as text; UTC month boundary; audit row consistent under concurrency.
- Phase 7 frame fix held: a 1.5M-node page with a closed shadow root → "audit incomplete" in ~22 s, no memory growth.
  UNPROVEN: frames added after the frame-tree snapshot aren't audited or counted; DOM.getDocument has no own limit.

## Round 25 (Phase 9 break-it: AI instructions + magic pencil) — FIXED in Phase 0 (see below)
- HIGH (proven): the login password can reach the AI provider. The element picker uses an unlabeled input's current
  VALUE as its label; after {{password}} is typed, a later ambiguous step sends that list to the AI (and, if picked,
  "(found: <password>)" is stored in the step text). Fix: never use field values as labels; drop values of filled fields.
- HIGH (proven, aggressive mode only): a button labelled "Next" inside <form method=post action=/account/delete> is
  clicked and the delete happens: the element collector doesn't pass form action/method/formaction to isDangerous.
  Fix: include form action, formaction and method; non-GET form submits need aggressive mode and pass isDangerous.
- MEDIUM (proven): a step whose request safe mode blocked is still "passed". Fix: mark it skipped (and dependants).
- MEDIUM (proven): a journey that couldn't run (errors, all steps blocked, "Not run") is green: those are minor
  findings and the verdict only counts major. Fix: errored/blocked/not-run instructions → verdict not "pass".
- LOW (unproven): a step that times out keeps running in the background. Fix: abort/close the page on timeout.
- LOW (unproven): plans made at run start and AI calls during a run don't count against the per-org AI rate limit.
- Held: same-site navigation (//evil, \\evil, file:, encodings refused); the AI's element pick re-checked in code; page
  text framed as data; improve/plan routes limited to the caller's org.
- Full suite before this round: 373/374 (review6 "A3 delete run" failed once under load, passes alone; Phase 1 code).

## Phase 0: fixes for rounds 24 and 25 (tests: test/phase0-journey.test.ts, test/plan-support.test.ts; each mutation-checked)
- R25 HIGH secrets → AI: the element collector never uses a field's value as label or text (only button captions); contenteditable/inputs give no innerText. Test: password + typed value absent from every AI request and from the stored steps.
- R25 HIGH dangerous submits: the collector reports submits/method/action (formaction, formmethod). A non-GET submit is skipped in safe mode and must pass isDangerous on its action in aggressive mode. Test: "Next" in POST /account/delete is never submitted in either mode.
- R25 MEDIUM blocked step "passed": now "skipped" and the steps after it are skipped. Test included.
- R25 MEDIUM non-green journey: step errors, "Not run" and any skipped step without a failure give a MAJOR journey finding → the verdict is regressions. Test included.
- R25 LOW timeout: the step gets a liveness flag (checked before every action) and the page goes to about:blank. Test (direct runJourney, same page kept open): a late AI answer is never clicked; each protection alone is enough.
- R25 LOW AI quota: the worker reserves (1 + 60) AI calls per run with instructions from a per-org 'run' allowance (TP_RUN_AI_PER_HOUR, default 1200; migration 018). The AI key lives in the run container, so calls can't be counted one by one. When the allowance is used up, the instructions are "Not run" (major). The reservation is pessimistic (unused calls aren't refunded).
- R24 LOWs: support find uses the raw email for the exact match; flags never take another flag as value; the operator must start with a letter/digit; plans use Object.hasOwn.
- review6 A3 flake: the test slept 300 ms and assumed the run was still in progress; on a loaded machine Chrome could fail and the run end as "error" (deletable, correct). The test now waits for "running" and keeps the slow page open 20 s. No product bug found.

## Round 26 (Phase 0 break-it: fixes + new run report): FIXED (regression tests in test/round26/, each mutation-checked)
- MED-HIGH (proven): secrets the API itself returns (refresh_token, password, otp in JSON bodies) reach TestPilot-report.html/.pdf and api-findings.json. ApiClient.redact() only removes the identities' own values and scrubPatterns, never redactBody(); JSON "key":"value" isn't matched. Fix: redactBody on request/response bodies plus a JSON-aware scrub.
- MEDIUM (proven): page JS can copy a typed password into another element's text or label, and that reaches the AI picker prompt. Fix: replace every filled-in secret value (and encodings) with [REDACTED] in everything sent to the AI, including check page text.
- LOW (proven harness, without the guard): a type=button whose onclick calls form.requestSubmit() isn't treated as a submit. In safe mode the network guard should still block it (not run end to end); in aggressive mode a neutral label goes through. Fix: flag onclick/JS clickables inside or tied to non-GET forms.
- LOW (code): the run AI reservation (61) is never refunded; about 19 instruction runs per hour per org at the default; once used up, the journey quietly runs without AI. Fix: refund unused calls at run end and/or show "AI allowance used up" clearly.
- LOW/NIT (partly proven): the report has no row cap (10k findings → 12 MB HTML, PDF fails silently), and the PDF is written after the heartbeat stops (reaper limit 120 s). Fix: cap rows ("N more") and keep the heartbeat until the report is written.
- Held: report escaping + CSP + offline PDF; run-file downloads (org-scoped, realpath, no symlinks, attachment + sandbox); form= / formmethod / formaction / method=dialog detection; no field values or contenteditable content as labels; identity secrets and auth headers redacted; npm audit (prod): 0.
- Not covered this round: SSRF/DNS rebinding (guard.ts), auth/CSRF/rate-limit/API-key paths, spec-upload limits.
- Full suite after the Phase 0 fixes: 384/384 pass (2 journey tests updated for the intended verdict and message changes). After the round-26 fixes: 389/389 pass.
- Round 26 fixes:
  - API evidence bodies go through redactBody() plus a JSON-aware scrub ("key": "value", also in cut-off JSON), so values the API itself issues never reach the report, findings or Postman files.
  - The journey cuts every filled-in secret (raw, URL-encoded, base64, reversed) out of every AI prompt and every stored step or finding.
  - Buttons and scripted controls inside or tied to a non-GET form count as submits.
  - Unused run AI reservations are given back from the actual call count (unknown usage keeps the reservation). A used-up allowance adds a clear major "Ran without AI" finding.
  - The report is capped at 1500 rows and 500 issues, with failed tests listed first and "…and N more" notes. The heartbeat keeps going until the report is written.

## Round 27 (Phase 10 break-it: named tests, recorder, import, form checks, mute rules): FIXED (test/round27/, each mutation-checked)
- CRITICAL (proven): exponential ReDoS in the import toHaveURL regex (import.ts:60): 70 bytes → 39.6 s of blocked web process. Fix: `(?:\\.|[^/\\\n])+`, plus import in a worker thread with a time limit.
- HIGH (proven): quadratic xlsx `<c>` regex (import.ts:176): a 761-byte file → 4.9 s. Fix: linear tokenizer plus a cell cap.
- HIGH (proven): quadratic `text=` regex in script import (import.ts:70): 320 KB → 9.2 s. Fix: anchor or bound it, and cap line length.
- HIGH (proven): recorder limits are checked before the awaits, so parallel starts get 5 Chromes for one user. Fix: reserve the slot synchronously.
- MEDIUM (proven): any member can create an "everywhere" mute rule (e.g. type journey) that turns a failing run green. Fix: owner-only create/delete, or keep runs with muted failures visibly not green.
- LOW: the page can fool the recorder's DESCRIBE script (safe mode still blocked the write); the recorder's evaluate has no timeout. NIT: findings marked at rule creation stay muted after the rule expires; "back" drops the query string.
- Held: named tests vetted twice; recorder navigation and origin; session ownership; passwords as {{password}}; xlsx bombs; org scoping; import never executes code.
- Round 27 fixes:
  - Import: the toHaveURL regex can't backtrack (an escape and a plain char no longer overlap); `text=` is bounded to 200 chars; lines and cells are capped at 2000 chars.
  - Excel is read by a linear indexOf scanner (stops at the first unclosed tag; cell, row and string caps).
  - The recorder reserves its slot before the first await (parallel starts → one 200, the rest 409).
  - The recorder's DESCRIBE runs in a CDP isolated world with a 4 s timeout, so page JS can't fake labels or forms.
  - Scroll and page-text reads are time-limited; "back" keeps the query string.
  - Mute rules: only owners can create or remove them (members can still read them).
  - Findings muted when a rule is created later (muted_retro, migration 020) show as unmuted once the rule expires. Findings muted at run time keep that state, because they decided the run's status.

## Round 28 (Phase 1 break-it: scheduler lock, queue cap, shutdown, metrics, storage): FIXED (tests in test/phase1-*.test.ts, platform-main.test.ts; each mutation-checked)
- MEDIUM (proven): a finished run can be stored as "cancelled" with its findings dropped, if a stop or cancel lands during post-processing (report/PDF, mutes). The worker checks ac.signal.aborted after post-processing. Fix: capture whether the executor itself was aborted right after the race.
- MEDIUM (proven, simulated trigger): if runExclusive's unlock fails, the pooled client keeps the session lock, and other schedulers never run that job. Fix: release(true) (destroy the connection) on unlock failure, or use an xact lock.
- MEDIUM (proven): one verified user can queue 100 runs (10 orgs × 10); five users fill the default global cap of 500 for everyone. Fix: a per-user cap across their orgs, or a fair-share cap.
- LOW/MEDIUM (proven): stop() during an in-flight claim returns at once; the claimed run then starts after shutdown and is reaped as an error. Fix: await the in-flight claim; skip (and requeue) a run claimed after stopping.
- LOW (proven plan): the metrics query sequential-scans runs (OR on started_at). Fix: indexed sub-queries.
- LOW (unproven): LocalStorage.get() re-opens by path after the O_NOFOLLOW check (TOCTOU); exists() follows symlinks. Fix: read from the open handle.
- NIT: probe rows/files never pruned; TP_WORKERS/SMTP_PORT not validated.
- Held: advisory key separation and lock order; queue cap exact and on every create path; cancel never re-queues; metrics auth and no-leak; storage paths; env validation.
- Round 28 fixes:
  - A run is cancelled only if the executor itself was aborted; aborts during report/mutes no longer drop a finished result.
  - runExclusive destroys its connection when unlocking fails.
  - Per-person cap TP_MAX_ACTIVE_PER_USER (default 20) on waiting/running runs across all orgs, including runs from API keys the person created.
  - stop() waits for an in-flight claim; a run claimed after stopping goes back to the queue unstarted.
  - Metrics use three indexed queries (new runs_started_idx, migration 022).
  - LocalStorage.get() reads from the handle it checked; exists() uses lstat.
  - Probes older than a day are pruned (hourly), along with orphan probe files older than a day.
  - TP_WORKERS and SMTP_PORT are validated.

## Phase 11 (quality checks): TESTED (round 29)
src/engine/quality.ts, wired in src/engine/run.ts, the worker's perf comparison and the dashboard "Automatic checks". Typecheck passes; there are no tests, mutation checks or break-it round yet. To do before shipping:
- tests for each check, with fixtures for false positives and negatives
- a break-it round (fetches of /.env and /.git through the guard; regex cost on big pages; header parsing)
- the full suite

## Phase 12 (always on): TESTED (round 29)
src/alwayson/{service,routes}.ts, migration 023, scheduler jobs (schedules, uptime, alerts), the worker's onFinished → reportRun, and the dashboard "Always on" panel. Typecheck passes and migrations apply. There are no tests, mutation checks or break-it round yet. To do before shipping:
- tests for schedules (several schedulers, caps), change-only alerts, the outbox retry and claim race, guarded outbound calls (Slack, webhook, WhatsApp, uptime: SSRF through redirects and DNS)
- webhook signature format; channel secrets never in lists or logs; badge token guessing and caching; uptime event growth
- the WhatsApp template requirement

## Phase 13 (reports and explanations): TESTED (round 29)
src/report/{run-report,routes}.ts (brand, verdict, diffs), the worker's writeReport after compare (with the run_files upsert), migration 024, and the dashboard replay/explain/branding. Typecheck passes. To do:
- tests: the report contains diffs and the verdict, and isn't written for cancelled runs
- brand escaping and colour validation; explain is org-scoped (the finding index is resolved within the run and org); prompt injection via the finding message; quota; cache
- the replay only loads files of that run

## Phase 14 (wider coverage): TESTED (round 29)
src/api-testing/{auth-flows,learn}.ts, sessionCookies (service, worker, explorer, redaction), src/runner-api/routes.ts + scripts/runner-agent.ts + migration 025 + the claim filter, upstream chaining in src/net/egressProxy.ts (dialTarget), regionProxies. Typecheck passes. To do:
- auth-flow SSRF and redirects, token redaction
- learned specs never contain values
- cookie scoping
- runner API: token auth, cross-org claim, result validation, fencing, private targets only via the runner, the reaper for runner runs, cancel
- upstream proxy: CONNECT parsing, credentials never logged, DNS resolved by the upstream (a private network on the proxy side), WebSockets refused
- the region allow-list

## Phase 15 (developer tools): TESTED (round 29)
src/codehost/signed-files.ts (HMAC links, SecretBox.mac), the commentBody images (core.ts, prScreenshots, fork exclusion), and the extension/ (MV3 popup). Typecheck passes. To do:
- signed links: expiry, signature, name allow-list, cross-run access, fork exclusion, markdown injection in image URLs
- extension: API-key storage, permission scope, the Origin check on /v1 from chrome-extension://, XSS-free rendering (textContent only)

## Round 29: testing Phases 11–15, then a break-it round
New tests: test/phase11-quality, phase12-alwayson, phase13-report, phase14-runner, phase15-signed, plus breakit-p11-15. Each fix below was undone once to confirm its test then fails.
| # | Where | Bug | Fix |
|---|---|---|---|
| 1 | engine/quality.ts | The content check read the page text as "undefined", so every page got a false "programming value" finding | Call the text function |
| 2 | alwayson/service.ts report() | The previous state was always null, so every report sent an alert (alert spam) | Lock the row and compare in a transaction |
| 3 | alwayson/service.ts | The "due" check compared the JS clock (ms) with Postgres (µs), so a due check could be skipped | Use the database clock unless a test clock is set |
| 4 | alwayson test alert | No rate limit, so the mailer could flood any address | 5 test alerts per project per hour (429) |
| 5 | schedules | Kept starting runs as someone who had left the org | Creator must still be a member; otherwise last_error is set and an owner must save the schedule again |
| 6 | api-testing/learn.ts | Emails and short tokens in URL paths were copied into the spec | Only plain words (or v1, v2…) stay; everything else becomes {id} |
| 7 | runner finish | Self-hosted runs never sent alerts or PR reports | finish calls onRunnerFinished (code hosts + alerts; alerts by default) |
| 8 | runner finish | Race: the finish didn't re-check status inside its transaction | SELECT … FOR UPDATE with status='running', otherwise 409 |
| 9 | runner-agent | Cancel didn't stop the run | Report the run as cancelled and exit, which kills the browser; run the agent under a restart policy |
Phase 14 auth-flows / upstream proxy: the break-it reviewer checked these (token URL must be the API's own site or an approved host); they have no dedicated test yet.

## Round 30: break-it
| # | Bug | Fix |
|---|---|---|
| 1 | Test-alert limit reset by deleting and re-adding the channel (outbox rows cascaded away) | New `alert_test_log` table (migration 026, not linked to the channel); 5 per project and 5 per address (org-wide) per hour |
| 2 | Limit was check-then-insert, so 30 concurrent requests all passed | Transaction + per-project advisory lock |
Mutation-proven (test/breakit-r30). Not covered this round: accounts/sessions/CSRF, roles, domains, webhooks, storage, report HTML, makeReporter, runner cancel.

## Round 31: stress + hacking tests (MegaShop fixture: test/stress/site.mjs, stages 1-4; test/stress-fixes, test/stress-attack-testpilot)
Fixed (each mutation-proven):
| # | Problem | Fix |
|---|---|---|
| 1 | A redirect loop broke every later page (false "Navigation failed" on 19 good pages) | Let Chrome's error page settle; retry an interrupted navigation once |
| 2 | Navigation errors contained colour codes and Playwright's call log | navMessage(): plain words ("Redirect loop…", "did not finish loading…") |
| 3 | API run with every request blocked showed "passed" | status error: "No request reached the API…" |
| 4 | API write endpoints never tested | Active mode: malformed JSON, schema violations, SQLi/template/script payloads in string fields, writes and deletes without login; DELETE only on objects the run created; created test data deleted afterwards |
| 5 | Secret VALUES in API responses missed | Connection strings with passwords, AWS keys, live payment keys, private keys, GitHub/Slack tokens → critical |
| 6 | Session cookie without HttpOnly (or Secure on https) missed | Security check per cookie name |
| 7 | Open redirect missed | Same-site links with url/next/redirect… params probed with an outside address (GET, no redirects followed, max 5) |
| 8 | Learned API spec duplicated every run | Skipped when the paths are unchanged |
Attack on TestPilot itself: ~1,900 requests (62 routes × injection payloads, path traversal, NoSQL operators, another org's REAL ids, hostile query strings) → no leak, no change to the other org, no 5xx, no database/stack details; every org route needs login; every write needs the CSRF token. A planted cross-org leak was caught.
Known low-severity noise: "doubled word" can fire on a heading followed by a same-word label ("Search Search").

## Round 32: "needle in a haystack" API testing (test/stress/needlebank.mjs, test/needlebank.test.ts)
NeedleBank hides 24 subtle API bugs. Before: 6/24 caught. After: 23/24 (N20 needs the exact magic value "teapot"; no tool finds it without guessing).
New module src/api-testing/deep.ts:
- ownership discovery: each identity's REAL object ids from list endpoints (never guessed); used for path ids, id query params (accountId=) and body ids (from/to accounts)
- cross-user read (nested paths, query ids), cross-user change (original restored), cross-user delete (only on an object the run just created)
- forged JWTs (alg "none", tampered signature), blind time-based SQL injection (confirmed twice), CORS Origin "null", user enumeration on login,
  page size limit ignored / other users' records, reflected script in HTML error pages
Also: nested mass assignment (profile.isAdmin), secrets in response HEADERS, exact version disclosure (Server: Apache/2.2.3), SQL query text in error bodies,
one leak finding per endpoint+parameter (no repeats). Data hygiene: real objects changed by tests are put back; test objects deleted ("Clean-up" tests in the report).
False-alarm control: CleanBank (same shape, no bugs) → 0 critical/major findings, status passed. Mutation-proven (no deep checks / no discovery → test fails).

## Round 33: API reports now use the org branding
API runs' HTML/PDF reports ignored org branding (name, watermark, colour); only website reports had it. The worker now passes `orgs.report_brand` into API runs (cleaned again when the report is written). Test: phase13-report "API reports carry the org branding" (fails on the old worker).


---

# One-click GitHub connect (2026-11-28)

**What:** `POST /orgs/:org/projects/:id/github/connect` → GitHub install page → `GET /github/setup` → link (auto if exactly one pushable repo, else `GET/POST …/github/connect/:id` to pick). Migration `027_github_connect.sql`. Dashboard: **Connect GitHub** button + repo picker.

**Threat handled:** GitHub's redirect carries `installation_id` as a plain number anyone can type. It is never trusted alone: the person's own OAuth code is exchanged and `GET /user/installations/:id/repositories` must succeed with *their* token; only repos with `push` or `admin` are offered.

Tests: `test/github-connect.test.ts` (7 tests incl. real-Chrome E2E). Existing `github.test.ts`, `codehost*.test.ts`, `dashboard.test.ts` still pass.

| Rule | Mutation (rule removed) | Caught |
|---|---|---|
| State bound to the person who started it | claim ignores user | ✅ |
| State single-use (also before picking) | claim allows re-use | ✅ (test added after first mutation run missed it) |
| State expires (10 min) | no expiry check | ✅ |
| Still an owner when coming back | role check dropped | ✅ |
| Only push/admin repos offered | filter dropped | ✅ |
| Repo names validated | name check dropped | ✅ |
| Installation must be visible to the person's own token | error swallowed | ✅ |
| Pick bound to the same person | user check dropped | ✅ |
| Pick single-use | used_at checks dropped | ✅ |
| Only listed repos can be picked | any repo id accepted | ✅ |
| ≤10 pending connects per person | cap removed | ✅ |
| Large installations paged (≤500 repos) | paging removed | ✅ |

**Not done yet:** independent break-it review; a run against real github.com (needs a real GitHub App). The OAuth user token is not explicitly revoked after use (it is never stored; GitHub expires it).

---

# SCOPE-11: hosting for a public beta (2026-11-28)

**Built:** SMTP email (`SMTP_URL`, `MAIL_FROM`), beta invite codes (`TP_BETA_CODES`), in-app feedback (`/feedback`, `TP_OPS_EMAIL`), and the `deploy/` kit for one Ubuntu 24.04 server: `setup.sh`, `update.sh` (auto-rollback), `backup.sh` / `restore.sh`, `healthcheck.sh`, `host-firewall.sh`, `support.sh`, Caddy, systemd units. Migration `028_beta.sql`. Guide: `deploy/README.md`.

**Tests:** `test/mailer-smtp.test.ts`, `test/beta.test.ts`, `test/feedback.test.ts` (incl. Chrome E2E: invite link → signup → feedback), `test/deploy.test.ts` (scripts against real SMTP/HTTP/Postgres).

**Mutation checks** (rule removed → a test fails):

| Area | Rules | Caught |
|---|---|---|
| Email | TLS for remote hosts; transport really enforces it; certificates checked; login needed for remote hosts; no password in errors; production refuses without email | 6 / 7. The 7th (CR/LF check on `MAIL_FROM`) is a duplicate: the address pattern already rejects line breaks. Accepted. |
| Invite codes | code required; must be listed; case-insensitive; org invite must be pending; use limit; limit lock; existing email doesn't use a place; rate limit before code check | 8 / 8. The lock and rate-limit rules each needed a new test after the first mutation run missed them. |
| Feedback | logged in; query string stripped; page must be a path; org only if member; daily limit; per person; 1-day window; empty refused; email failure doesn't lose it; operator emailed | 10 / 10. The email-failure test was added after the first run missed it. |
| Deploy scripts | TLS for remote SMTP; password decoding; subject header injection; alert after 2 failures, once; recovery email; backup age; first-day grace; disk; baselines archived; pruning (with archives); failure alert; no partial files; restore DB + baselines | 16 / 16 |
| Firewall (manual, root) | Each layer alone blocks test containers from reaching the server; with neither, they reach it (control) | both layers ✅ |

**Run for real on a fresh Ubuntu 24.04 x86_64 machine** (no systemd there, so the service command was started by hand as the `testpilot` user with only the settings file):
- `setup.sh` twice: the first run stops at "add your email provider"; the second keeps the secret key, starts the server, and applies migrations 1-28.
- A beta journey through the API: no code refused; code accepted; real verification email over SMTP; production cookies and HSTS; a test run in an isolated container (an internal redirect was blocked); feedback emailed.
- Health alerts: one after 2 failures, none repeated, recovery once. Backup, change data, restore: the database and baselines came back. Pruning works. A failed backup alerts without the password.
- `update.sh`: a good version installed; a broken version rolled back by itself and emailed an alert.
- Firewall: containers can't reach the server on ports 80, 4000, 5432 or 22; the outside world can reach port 80; the public site stays reachable.
- Caddy (HTTP variant): proxies correctly, `/internal/*` returns 404, no Server header.
- `test/isolation.test.ts` (7 tests, skipped in earlier full runs) now runs: **7/7 pass** as root with a locally built worker image.

**Fixed along the way:**
- The server can't run as an ordinary user: test containers write as uid 10001, so the service user is created with uid 10001.
- `egress-firewall.sh` appended its "containers can't reach the server" rule last, so allow rules added earlier (for example by ufw) went first. It is now inserted at the top, and `host-firewall.sh` adds a second, independent layer.
- `backup.sh` wrote errors to a fixed `/tmp` file (unsafe for root, and it broke across users); it now uses `mktemp`.
- `isolation.test.ts` overrode the container's start command without `--import tsx`.
- `infra/Dockerfile.local` (sandbox only) had no Node on `PATH`.

**Known limits / not tested:**
- systemd itself (units pass `systemd-analyze verify`, but nothing ran under systemd), Let's Encrypt, the provider firewall, a real email provider.
- A beta signup reveals whether an email has a pending org invite (403 vs 202). Low impact; accepted.
- No independent break-it review yet.


---

# SCOPE-12: super admin + Account page (2026-11-29)

**Built:**
- `/admin/api/*` and dashboard pages `/app/admin` (overview, users, user, org, audit).
- `/account/*` and the `/app/account` page.
- Migration `029_admin.sql`.
- Admin = a cookie session whose email is verified and listed in `TP_SUPER_ADMINS`. Anyone else gets 404, including API keys.

**Where a suspension is enforced:**
- Users: sessions are refused and deleted; login is refused (only after a correct password).
- Orgs: dashboard access (403), API keys (403), `Runs.create` (so schedules, CI and GitHub too), the worker's claim, the self-hosted runner's claim, uptime checks. Queued runs are cancelled; running ones get `cancel_requested`.

**Tests:** `admin.test.ts` (5), `account.test.ts` (3), `admin-ui.test.ts` (2, real Chrome).

**Mutation checks** (rule removed → a test fails):

| Area | Caught |
|---|---|
| Admin access (session, verified, on the list), audit of views, searches and changes, literal `%` in search, reason required, super admins can't be suspended, plan change audited | 11 / 11 |
| Suspension: sessions deleted, sessions refused, login refused, org dashboard, API key, run creation, worker claim, queued runs cancelled | 9 / 9. Three needed new tests: each rule had a second layer that hid it on the first mutation run. |
| Account: logged in only, revoke own sessions only, log-out-others keeps this device, current password needed, weak password refused, others logged out, email sent, rate limit, delete needs email + password, last-owner block, solo orgs deleted, shared orgs kept | 13 / 13 |
| UI: Admin link only for admins; new pages served by URL | 2 / 2 |

**Found and fixed while building:**
- `day` is a reserved word in Postgres in that position (500 on the overview).
- New dashboard URLs must be added to the server's page list, or opening them directly gives 404.
- The audit-page E2E read the table before it was drawn (timing in the test, fixed).

**Not done / limits:**
- No impersonation (out of scope).
- No independent break-it review yet.
- Running runs of a suspended org stop at their next heartbeat, not instantly.
- Deleting an account doesn't delete run files on disk; retention clears them, as with deleting an org today.

# SCOPE-13: invite codes from the super-admin panel (2026-11-29)

**What changed:** Admin → **Invite codes**: create a code (who it's for, optional account limit, optional custom code;
blank = random `TP-XXXX-XXXX` without look-alike characters), copy a ready share link, see accounts used per code,
turn codes off/on. Codes from `TP_BETA_CODES` keep working and are listed read-only. Sign-up is invite-only while any
code is on. Migration `030_invite_codes.sql`.

**Safety:** same 404-for-non-admins / verified browser session / CSRF rules as the rest of `/admin/api`; every
create/off/on is audited. A code turned off mid-sign-up is refused: it is re-checked inside the sign-up transaction
under the per-code lock that also enforces the limit (tested as a real race).

**Tests:** `test/invite-codes.test.ts` (4), `test/invite-codes-ui.test.ts` (1, Chrome). Mutations: 20/20 caught (one
first missed, "invite-only ignores settings codes", then covered). The Chrome test found a real bug during the build
(the Turn off button lost its reference after the confirm dialog); fixed. Full suite: 480 pass, 0 fail, 8 skipped.

**Not done / limits:** no expiry dates, no emailing codes, codes are turned off rather than deleted (keeps history).
Turning off the last code reopens sign-up to everyone; the panel says so.
