# Phase 4: mobile-device testing — scope, threat model, plan

Status: APPROVED 2026-11-20.

## 1. What gets built
1. **Device profiles**: a built-in list of devices (iPhone SE/14/15 Pro Max, Pixel 7/8, Galaxy S23, iPad, iPad Pro), each with screen size, pixel density, user agent, touch and mobile flags. Uses Chrome device emulation (no real phones).
2. **Per-project devices**: a project picks up to 6 devices, and each device can be portrait, landscape or both. Desktop viewports from Phase 3 keep working.
3. **Device baselines**: screenshots and baselines are kept per device and orientation, and a change on one device never touches another device's baseline.
4. **Mobile checks** on every page, per device:
   - sideways scrolling (content wider than the screen)
   - tap targets smaller than 44×44 px or overlapping
   - text smaller than 12 px
   - missing or wrong viewport meta tag
   - fixed elements covering more than 30% of the screen
5. **Touch crawl**: the crawler taps instead of clicking and opens hamburger menus, so mobile-only pages are reached. It keeps the same safe-mode rules as the desktop crawl.
6. **Plan limits**: device × orientation × page count is counted against the plan, with a hard cap per run.
7. **Dashboard and PR**: the run page shows a device switcher and side-by-side device thumbnails. The PR comment groups changes by device. The CI exit codes stay the same.
8. **API and CLI**: `devices` is added to the project config and the run body, and a `GET /v1/devices` endpoint lists the profiles.

## 2. Safety rules
- Every Phase 1–3 rule still applies: egress proxy, SSRF guard, safe mode, and untrusted fork/preview runs.
- A custom user agent or device can't be used to get around the domain-verification gate.
- Device names come only from the built-in list (allow-list). No free-form user-agent strings, so nothing can be injected.

## 3. Threat model (additions)
- **Cost blow-up**: many devices × orientations × pages → capped per run and per org, and the run is rejected before it starts.
- **Path or key injection through device names**: allow-list plus regex-checked baseline keys.
- **Cross-device baseline mix-up or overwrite**: the device is part of the baseline key, with tests.
- **Touch crawl reaching destructive actions**: the same action filter as the desktop crawl.

## 4. Build order (test each part as it's built)
1. Device registry and validation
2. Capture with emulation, plus baseline keys per device and orientation
3. Mobile checks
4. Touch crawl
5. Limits
6. API, CLI and project config
7. Dashboard and PR comment
8. Full test suite, then a break-it round

## 5. Done when
- [x] Same site, same device twice → no change; a change only on mobile → found on mobile only
- [x] Each mobile check finds a planted problem and passes a clean page
- [x] A hamburger-only link is found by the touch crawl
- [x] Device baselines are isolated; caps enforced
- [x] All earlier tests pass
- [x] One break-it round with nothing high/critical in scope

## 6. Out of scope (later)
Real-device cloud (BrowserStack-style), Safari/WebKit and Firefox engines, native app testing, GitLab/Bitbucket, AI "is this change intended".

**Open from Phase 3:** the round 18 HIGH (a cancelled run reports green to GitHub) is not fixed yet. Recommend fixing it before Phase 4 starts.
