# Phase 3: regression, visual and PR testing — scope, threat model, plan

Goal: every change a team ships gets compared with a known-good baseline (how pages look, how the site and API behave),
automatically on each pull request, with results posted back to GitHub and a one-click way to accept intended changes.
Same rules as before: each step tested in all four cases, mutation checks, break-it rounds, same stopping rule.

## 1. What gets built

| Area | What it does |
|---|---|
| **Projects** | A saved test setup per org (site URL, pages, login, API spec, viewports, masks). Runs belong to a project |
| **Baselines** | A project's approved reference: screenshots per page+viewport, behaviour snapshot (pages, statuses, findings), API response shapes |
| **Stable screenshots** | Fixed viewports (desktop/tablet/mobile), animations and carets off, fonts loaded, network idle, customer "mask" selectors for dynamic parts (dates, ads) |
| **Visual diff** | Pixel comparison per page with anti-aliasing tolerance and a threshold; diff image highlighting changes; new/missing pages |
| **Behaviour diff** | New findings vs baseline, fixed findings, pages that disappeared or changed status, API endpoints whose response shape changed |
| **Review** | Per change: accept (becomes the new baseline for that page) or reject; full history of who accepted what |
| **CI** | `POST /v1/runs` with `wait` + a pass/fail verdict; a small CLI (`testpilot ci`) and a GitHub Action that fail the build on regressions |
| **GitHub App** | On pull requests / preview deployments: run against the preview URL, post a commit status and one PR comment (updated, not spammed) with a summary and link |
| **Dashboard** | Projects, baseline management, side-by-side / diff viewer, accept/reject |

## 2. Safety rules

- PR runs are **read-only** unless the target is a verified domain AND the PR comes from the repo itself (never from forks).
- Preview URLs come only from GitHub's signed deployment events for a linked repo, and still pass the SSRF guard.
- GitHub webhooks are verified (HMAC signature, replay window); GitHub credentials are stored encrypted, short-lived tokens only.
- Screenshots and diffs are bounded (max dimensions, max pages per run, PNG decode limits) and covered by retention.

## 3. Threat model (additions)

| Attacker | Must hold |
|---|---|
| **Forged webhook sender** | Can't trigger runs, post comments or read anything without a valid signature for that app |
| **Fork PR author** | Can't run active tests, can't point runs at arbitrary hosts, can't read baselines/secrets of the repo's org |
| **Hostile site** | Its page content can't inject markdown/links/mentions into our PR comments; can't crash the diff engine with huge or malformed images |
| **Another org** | Can't see or accept another org's baselines, diffs or projects; can't link a repo it doesn't control |
| **Member vs owner** | Linking repos / changing project settings: owner; accepting visual changes: any member (recorded) |

## 4. Build order

1. Projects + baselines (data model, migrations, API)
2. Stable screenshot capture (viewports, masks, determinism tests)
3. Visual diff engine (pixelmatch, thresholds, diff images, limits)
4. Behaviour + API shape diff
5. Review flow (accept/reject, baseline history)
6. CI: wait/verdict API, CLI, GitHub Action
7. GitHub App (webhooks, statuses, PR comments, preview deployments)
8. Dashboard pages
Then a break-it round.

## 5. Done when

- [x] Every step tested in the four cases; key protections mutation-checked
- [x] Same page twice -> no visual diff (no flakiness); a planted 1-pixel-region change -> found; masked region changes -> ignored
- [x] Planted behaviour regression (new 500, removed page, API shape change) -> found; unchanged site -> verdict passes
- [x] Forged/replayed webhooks refused; fork PRs read-only; comment injection neutralised
- [x] All earlier tests pass (304 + 7/7 isolation)
- [ ] One break-it round with nothing high/critical in scope

## 6. Out of scope (later)

GitLab/Bitbucket, mobile-device visual testing (Phase 4), AI-based "is this change intended" classification.
Note: the GitHub App part is built and tested against a local stand-in GitHub here; using it for real needs a GitHub App
registered by you (app id, private key, webhook secret) at deploy time.
