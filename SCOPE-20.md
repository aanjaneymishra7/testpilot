# SCOPE-20: four bugs found while filming the tutorial

Owner request (2026-12-12): "1 to 4 fix please". Each bug gets a test that fails on today's code first.

## 1. A first run with failed tests says "No changes against the baseline"

**Cause:** when a run has failed tests (major or critical journey findings), its verdict is `regressions`, even on the
project's first run, which also becomes the baseline. The comparison panel only lists screenshot, behaviour and
accessibility differences. With none to list it fell back to a green "No changes against the baseline." That message
is wrong on a first run, and misleading on any run whose screens match but whose tests failed.

**Fix:**
- `GET /orgs/:orgId/runs/:runId` adds `baseline_seeded: true|false`, meaning this run created the baseline (from
  `baseline_history`).
- With nothing to list, the panel says:

  | Situation | Message | Colour |
  |---|---|---|
  | First run, no failed tests | "First run: this is now the baseline." | as before |
  | First run, N failed tests | "First run: this is now the baseline. N test(s) failed: see Findings above." | warning |
  | Later run, screens match, N failed tests | "No visual changes, but N test(s) failed, so this run counts as having regressions. See Findings above." | warning |
  | Later run, nothing failed | "No changes against the baseline." | green, as before |

## 2. Cypress import: `cy.contains('h1', 'Log in')` checked for the text "h1"

**Cause:** the check path took the first quoted value inside `cy.contains(...)`. The click and type paths already handle
the two-argument form (selector, then text).

**Fix:** in checks, `cy.contains(selector, text)` uses the text. The one-argument form is unchanged.

## 3. Excel import: numeric character codes were not decoded

**Cause:** `readXlsx` decoded `&amp; &lt; &gt; &quot; &apos;` but not numeric references. Excel writes `&#10;` for line
breaks, and some tools write `&#8377;` (₹) or `&#x2013;` (–) in shared strings. Those showed up in imported tests as raw
codes.

**Fix:**
- Decode `&#123;` and `&#x7B;` before `&amp;`, so `&amp;#65;` stays as the literal text `&#65;`.
- Leave a code untouched when it isn't a valid character (above U+10FFFF, a surrogate, or zero).

## 4. API tests could never reach private addresses, even when the server allows them

**Cause:** the API client always passed `allowPrivate: false`, and the worker never told API runs about
`ALLOW_PRIVATE_TARGETS`. Testing an API on `localhost` in development or a self-hosted install was always blocked.

**Fix:** API runs follow the same rule as website runs.
- Private addresses are reachable only when the server allows them (`ALLOW_PRIVATE_TARGETS=1`) **and** the API under
  test is itself private.
- Testing a public API, private addresses stay blocked. A public API's redirects or links can't be used to reach your
  network.
- The hosted service doesn't set `ALLOW_PRIVATE_TARGETS`, so it is unchanged.
- The rule also covers the identity log-in requests that API runs make.

## Tests

- **Bug 1:** `test/run-baseline-message.test.ts`, a browser test of all four messages, with `baseline_seeded` checked
  through the API.
- **Bugs 2 and 3:** cases added to the importer tests.
- **Bug 4:** `test/api-private-targets.test.ts`:
  - a local API is reachable when allowed and blocked when not
  - a public API with private addresses allowed still can't reach a private one
  - the private address used is a local test server

**Mutation check:** undo each fix in turn; its test must fail.
