# Phase 0: Security fixes and defensive review (SCOPE, awaiting approval)

Goal: close every known open issue, then run a fresh defensive review against the full checklist and fix what it finds.
Rules: local fixtures and isolated test servers only; every fix gets a regression test plus a mutation check; no protection is weakened to make a test pass; no new dependencies unless one is justified.

## Step 1: AI journey: secrets never reach the AI (R25 HIGH)
- The element picker never uses a field's current value as its label; values of filled and password fields are dropped from everything sent to the AI and from stored step text.
- Test: after `{{password}}` is typed, an ambiguous step's AI request and the stored step contain no password (a spy AI provider captures every request).

## Step 2: Dangerous form submits (R25 HIGH)
- The element collector passes form `action`, `formaction` and `method` to isDangerous. A non-GET form submit needs aggressive mode and must still pass isDangerous.
- Test: a "Next" button in `<form method=post action=/account/delete>` is refused in every mode, and the fixture's delete endpoint is never hit.

## Step 3: Honest verdicts (R25 MEDIUM ×2)
- A step whose request safe mode blocked is "skipped" (and so are the steps that depend on it), not "passed".
- A journey that errored, had every step blocked, or was not run cannot give a green verdict.
- Tests: one for each case.

## Step 4: Timeouts and AI quota (R25 LOW ×2)
- A step that times out is aborted: its page is closed and no work continues in the background.
- Plans made at run start and AI calls during a run count against the per-org AI rate limit.
- Tests: the timed-out step causes no further requests; quota usage goes up and a run over the limit is refused.

## Step 5: Support tool and plans (R24 LOW ×2, NIT)
- `find <email>` matches emails that contain `_ % \`.
- `--by` and `--reason` reject values that start with `--`.
- The plan check uses `Object.hasOwn`.
- Tests: one for each.
- Also: stabilise the flaky review6 "A3 delete run" test (find the race; fix the code if the race is real, not just the test).

## Step 6: Fresh defensive review (independent subagent, PoCs against local fixtures)
Checklist:
- auth, sessions, CSRF, Origin checks, account enumeration, API keys, rate limits
- tenant isolation of runs, files, findings, projects, baselines and the new reports
- SSRF and egress: redirects, DNS rebinding, IPv4/IPv6, link-local and metadata addresses, alternate encodings, proxies, every browser request channel
- Docker runner isolation and secrets delivery
- input and resource limits: bodies, specs, evidence, artifacts, report size
- file access: traversal, symlinks, retention
- secrets and privacy: OTP, redaction, logs, temp files, error responses
- webhooks: signatures, replay
- headers, `npm audit`, unsafe defaults
- races: cancel, delete, stale workers, scheduler, DB disconnects

Findings are reported to you first; fixes need your approval, as usual.

## Step 7: Wrap-up
Full suite and typecheck · diff review (no unrelated edits, no secrets, package-lock.json untouched) · REVIEW-RESPONSE.md updated · zip.

## Out of scope
Scale-out work (Phase 1) and new features.
