# Phase 10 — No-AI testing (SCOPE, awaiting approval)

Goal: users can create and maintain website tests without an AI key, and bring tests they already have.
Prerequisite: Phase 0 (round-25 security fixes) is done first; recorded and imported plans run through the same journey engine.

## Step 1 — Plan editor (foundation)
- Project page: view and edit the saved plan as a list of steps (goto / click / fill / select / check / wait) with add, delete, reorder and an "Edit as text" mode.
- Every saved plan, however it was made, passes the existing plan vetting (allowed actions only, same site, step and length limits).
- Tests: CRUD, the vetting rejects bad steps, XSS-safe rendering, a plan survives a round trip.

## Step 2 — Record a test by clicking
- "Record" opens the user's site in a TestPilot browser session that is streamed into the dashboard. The user's clicks, typing and navigation become plan steps; they click "Add check" on text to assert it.
- Selectors are stored as human-readable targets (role + accessible name + text), so recordings survive small redesigns.
- Password fields are recorded as `{{secret:NAME}}` and never stored in plain text. Destructive clicks (delete, pay, submit a POST) are flagged for confirmation.
- Tests: record, then replay on the demo shop; secrets are never written to the database; the user's site can't escape the session (same SSRF and private-address rules).

## Step 3 — Import existing tests
- **Playwright / Cypress** (.ts/.js): static parse (no code is executed) of goto, click, fill, check and expect calls into plan steps. Unsupported lines are listed as "skipped" with line numbers.
- **Gherkin `.feature`**: Given/When/Then lines are mapped by patterns (I go to…, I click…, I should see…). With AI on, unmatched lines are planned by AI and shown for review.
- **CSV / Excel test-case sheet** (columns: Test, Step, Expected): each test becomes one plan.
- One import can create several plans, so a project gets **multiple named tests**, each with its own pass/fail.
- Tests: fixtures for each format; malicious files (huge files, zip bombs, script injection in step text) are rejected; nothing is executed.

## Step 4 — Automatic form testing
- For each form found while crawling: submit it empty, with invalid email or number values, and with very long input; check that an error message is shown and that no 5xx or JS error happens.
- Safe mode only fills in forms and checks the error messages the page shows itself; actual submission needs a verified domain in active mode. Login, payment and delete forms are always skipped.
- Tests: the demo shop gets a form with planted validation bugs; the skip rules are tested.

## Step 5 — Ignore and mute rules
- Mark a finding "ignore": just this one, this type on this page, or this type everywhere. An optional expiry date and a reason are required; rules are audit-logged.
- Muted findings are hidden from the verdict but still listed under "Muted (n)".
- Tests: a rule matches only the intended findings; an expired rule stops applying; the verdict is recalculated.

## Step 6 — Integration, full suite, break-it round, zip
- RUNNING.md and the dashboard help updated; the full test suite; an independent break-it round with PoCs; REVIEW-RESPONSE.md updated; zip.

## Out of scope (later phases)
Performance, SEO and security checks (Phase 11); schedules and alerts (Phase 12); reports and video (Phase 13); API without a spec and auto-login (Phase 14).
