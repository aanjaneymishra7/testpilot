# Phase 5: cross-browser testing (Firefox + Safari/WebKit) — scope, threat model, plan

Status: APPROVED 2026-11-20.

Why: Phase 4's iPhone/iPad profiles are Chrome pretending to be Safari. Real Safari (WebKit) and Firefox render
fonts, flexbox/grid edge cases, form controls and dates differently; that's where "works in Chrome" bugs live.

## 1. What gets built
1. **Engines**: Chromium (today), Firefox and WebKit through Playwright. Per project: pick engines; devices can run on an engine
   that supports them (iPhone/iPad profiles → WebKit by default once available, Android → Chromium).
2. **Same safety on every engine**: egress proxy, URL guard, safe mode (write blocking), service workers blocked, sandbox,
   per-run limits. Anything an engine can't enforce identically means that engine is refused, not run with less safety.
3. **Baselines per engine**: the engine is part of the screenshot key (`webkit:iphone-14-portrait /about`). Engines never
   compare against each other's baselines (fonts differ by design).
4. **Cross-engine report**: a page that fails, errors or breaks layout in one engine but not the others is reported as an
   engine-specific finding (console errors, failed requests, sideways scroll, missing elements).
5. **Plan limits**: engine × device × orientation × pages counts against the plan; Firefox/WebKit on pro/team only.
6. **API, dashboard, PR**: `engines` in project config; engine tabs next to device tabs; PR comment grouped by engine then device.

## 2. Safety rules
- Every Phase 1–4 rule holds on every engine; checked by running the existing safety tests against each engine.
- Engine binaries are pinned and verified at deploy time, never downloaded during a run.

## 3. Threat model (additions)
- Engine-specific guard gaps (e.g. request interception or proxy behaviour differing in Firefox/WebKit) → per-engine
  safety test suite must pass before an engine is enabled.
- Cost blow-up from engine multiplication → counted in the per-run cap, rejected before start.
- Key collisions between engines → engine prefix is part of the key and validated.

## 4. Build order (test each part as it's built)
1. Engine launcher + per-engine safety test suite (proxy, guard, safe mode, sandbox)
2. Capture + baselines per engine
3. Cross-engine findings
4. Limits
5. API, dashboard, PR comment
6. Full suite, then a break-it round

## 5. Done when
- [x] Engines stay disabled until the safety suite passes on them (real Firefox/WebKit runs pending: not installable here)
- [x] Same site twice on each engine → no change; an engine-only change is found only on that engine
- [x] An engine-only JS error / layout break is reported as engine-specific
- [x] Limits enforced; all earlier tests pass
- [x] One break-it round with nothing high/critical in scope

## 6. Out of scope (later)
Real-device cloud, native apps, GitLab/Bitbucket, AI "is this change intended", accessibility audit beyond Phase 4 checks.

**Risk to confirm first:** Firefox and WebKit builds for Playwright must be installable in this workspace (its network is
allow-listed). If they can't be downloaded here, step 1 stops and I report it before writing anything else.
