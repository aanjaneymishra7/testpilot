# Phase 7: accessibility audit (WCAG 2.2 AA) — scope, threat model, plan

Status: APPROVED 2026-11-23.

Why: an `a11y` finding type has existed since Phase 1, but nothing produces it. Phase 4's mobile checks cover only a few
rules (tap targets, small text, zoom). Accessibility is a legal requirement for many sites (EU Accessibility Act, ADA),
and it's what customers ask for after visual regressions.

## 1. What gets built
1. **Automated WCAG checks on every crawled page** using axe-core, the industry-standard open-source engine (MPL-2.0,
   installable from npm). Covered checks include:
   - contrast, missing alt text, form labels, ARIA misuse, heading order, landmarks, link names, duplicate ids, language
   - mapped to WCAG 2.2 level A / AA, with the rule id, a help link and up to 5 example elements
   - severity: critical / serious → major; moderate / minor → minor
2. **Checks axe can't do, added by TestPilot:**
   - keyboard reachability: Tab through the page; every link/button reached and focus visible; no keyboard traps
   - focus order sanity
   - reduced-motion respect
   - page title present
3. **On devices and engines**: runs on desktop and, where set up, on device profiles (Phase 4) and other engines (Phase 5).
   Findings are tagged like the mobile checks.
4. **Accessibility baseline (regression mode)**: a project stores the accepted set of issues. A PR fails only on NEW
   issues, so teams with existing debt can adopt it without a wall of red. Accept/reject works like visual baselines.
5. **Score and trend**: per-run count by level, per-project trend on the dashboard, an "Accessibility" tab on the run page,
   and a PR comment line ("2 new accessibility issues").
6. **Config**:
   - `a11y: { level: 'A' | 'AA', ignoreRules?: [...], ignoreSelectors?: [...] }`
   - limits: rule ids allow-listed; selectors validated and size-capped
   - off by default for existing projects; on by default for new projects

## 2. Safety rules
- Read-only: axe and the keyboard walk only read the page and press Tab / Shift+Tab. No Enter or Space, so no form is
  submitted. Safe mode and the URL guard apply as always.
- The axe script is bundled (pinned version + sha256 checked at startup), never fetched at runtime.
- Each page check has a time limit; a hostile page can't stall the run (same pattern as the Phase 4 device step).

## 3. Threat model (additions)
- **Hostile page fakes or hides results** (overrides axe's globals, removes elements during the scan) → inject into an
  isolated world (Playwright's utility world); a timeout plus an "audit incomplete" finding, never a silent pass.
- **Huge DOMs** → a cap on elements and results per page.
- **Injection through issue text** (selectors and HTML snippets from the page) → shown as text in the dashboard; in PR
  comments only counts and rule ids, never page content.
- **Accepting a baseline from an untrusted (fork) run** → refused, like visual baselines.

## 4. Build order (test each part as it's built)
1. axe integration + finding mapping (planted-issue pages)
2. Keyboard walk and the extra checks
3. Device / engine tagging
4. Accessibility baseline (new issues only) + accept/reject
5. Config, API, dashboard tab + trend, PR comment line
6. Full suite, then a break-it round

## 5. Done when
- [x] Each planted issue (contrast, alt, label, ARIA, heading, keyboard trap, invisible focus) found; a clean page passes
- [x] A page that tampers with axe can't produce a false pass (reports "incomplete")
- [x] Baseline mode: existing issues don't fail a PR; a new one does; fork runs can't accept
- [x] All earlier tests pass
- [x] One break-it round with nothing high/critical in scope

## 6. Out of scope (later)
- Screen-reader output testing (NVDA/VoiceOver)
- Manual audit workflows
- PDF accessibility
- AI "is this change intended"
- Real-device cloud, native apps, Bitbucket Server / Azure DevOps

Alternatives for Phase 7: AI change classification (needs an LLM API key and network access from the server — can't be
tested end-to-end here), or Azure DevOps / Bitbucket Server support.
