# Phase 2B: API testing and manipulation — scope, threat model, plan

Goal: customers point TestPilot at their API (a spec file, a Postman collection, or what the crawler saw) and get:
contract checks, authorisation attacks (one user reading another's data), input fuzzing and tampering, rate-limit and
speed checks, with findings in the same runs/reports/dashboard as web tests.
Same working rules as before: every piece tested in all four cases, mutation checks, break-it rounds, same stopping rule.
Phase 2A's open final review round is folded into 2B's first review.

## 1. What gets built

| Area | What it does |
|---|---|
| **API inventory** | Import OpenAPI 3.x and Swagger 2.0 (JSON/YAML), Postman collections v2.1, and requests recorded by the web crawler; turn them all into one endpoint list (method, path, parameters, body schema, expected responses) |
| **Identities** | Per run, one or more API identities (bearer token, API-key header, basic auth, or the cookie from a login flow) named e.g. "user A", "user B", "admin". Stored encrypted like run passwords; wiped when the run ends |
| **Contract checks** (passive) | Status codes, content types and JSON bodies match the spec; undocumented status codes; error responses leaking stack traces / SQL / internal paths; security headers and CORS on API responses |
| **Authorisation attacks** (active) | Replay user A's requests as user B and with no credentials; swap object IDs between users (BOLA/IDOR); call admin-only endpoints as a normal user (BFLA); detect "same data returned for someone else" |
| **Fuzzing and tampering** (active) | Wrong types, boundaries, huge/empty/unicode values; extra fields like `role`/`isAdmin` (mass assignment); method override headers; content-type mismatch; injection probes recognised by error signatures (SQL, NoSQL, template, command) — detection only, no exploitation |
| **Rate-limit probe** (active, opt-in) | Short, capped burst against chosen endpoints (e.g. login, OTP); reports "no 429 / no lockout" |
| **Speed** (passive) | Latency per endpoint (median / p95) from safe requests |
| **Outputs** | Findings with exact request/response evidence (secrets redacted), the report, and generated regression tests to re-run in CI |

## 2. Safety rules (non-negotiable)

- **Read-only by default.** Without `aggressive` and a VERIFIED domain (Phase 2A), API runs only send GET/HEAD and passive checks.
- **Active tests only on verified hosts.** The spec's `servers` / Postman base URLs are untrusted: every request's host must be
  the run's target or a verified domain of the org; anything else is dropped and reported. All traffic goes through the
  Phase 1 egress proxy and SSRF guard (no private addresses, no cloud metadata).
- **DELETE never by default**, even in aggressive mode: needs its own explicit opt-in (`allowDelete`).
- **Budgets per run:** at most 2,000 requests, at most 10 requests/second per host, response bodies capped (1 MB kept as
  evidence 4 KB), per-request timeout, overall run time limit. Rate-limit probe capped at 50 requests per endpoint.
- **Test data is marked** (e.g. `tp-test-` prefixes) so customers can find and clean it.

## 3. Threat model (additions to SCOPE.md and SCOPE-2.md)

| Attacker | Must hold |
|---|---|
| **A tenant uploading a hostile spec** | Can't make us attack hosts they haven't verified (`servers`, Postman URLs, `$ref`s, redirects); can't SSRF us through remote `$ref`s (never fetched); can't crash or freeze the parser (size limits, YAML alias/"billion laughs" limits, `$ref` cycles and depth limits, regex `pattern`s never executed with a backtracking engine); can't read other tenants' specs or identities |
| **A hostile API under test** | Its responses can't crash, hang or exhaust the worker (timeouts, size caps, no decompression bombs); can't inject script into reports or the dashboard; can't make findings or evidence leak our secrets or other runs' data |
| **Us, by accident** | Never harm customer data beyond what they opted into (read-only default, budgets, no DELETE unless asked, marked test data) |

## 4. Build order (each step: build, test all four cases, then the next)

1. **Spec import**: OpenAPI 3 / Swagger 2 / Postman / crawler traffic → endpoint model; all parser-safety limits.
2. **Request engine**: builds valid example requests from schemas, applies identities, budgets, rate limits, host rules,
   read-only policy; all traffic through the egress proxy/guard; evidence capture with redaction.
3. **Passive checks**: contract/schema validation, error leakage, headers/CORS, latency.
4. **Authorisation attacks**: multi-identity replay, ID swapping, unauthenticated access, admin endpoints.
5. **Fuzzing and tampering**: types, boundaries, mass assignment, overrides, injection signatures.
6. **Rate-limit probe** (opt-in).
7. **Platform integration**: specs stored per org, `api` run type through the queue/worker/container, findings, report,
   regression-test export, `/v1` API.
8. **Dashboard**: upload a spec, see endpoints, set identities, start an API run, read results.

Then a full break-it round (me + independent reviewer) against this file, SCOPE-2.md and SCOPE.md.

Each step is tested against local stand-in APIs written for the tests: a deliberately vulnerable one (IDOR, missing auth,
mass assignment, SQL error leakage, no rate limit, schema drift) and a correct one (to prove no false alarms).

## 5. "Done" for 2B

- [x] Every step has tests for: works / fails honestly / can't be abused / cleans up; each key protection mutation-checked.
- [x] Vulnerable stand-in API: every planted bug is found. Correct stand-in API: no false findings.
- [x] Hostile-spec suite: oversized, YAML bombs, `$ref` cycles, remote `$ref`s, foreign `servers`, ReDoS patterns — all refused safely.
- [x] Read-only default proven: in safe mode the stand-in API receives no writes.
- [x] All Phase 1 + 2A tests still pass; isolation suite passes.
- [x] One full review round finds nothing high/critical in scope (also covers the open 2A round): rounds 13 + 14 fixed, own round 14 clean.

## 6. Out of scope for 2B

GraphQL and gRPC (later), load testing beyond the capped rate-limit probe, exploiting found vulnerabilities (we detect and
report only), AI-generated test ideas (can be added on top later).
