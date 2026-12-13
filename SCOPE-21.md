# SCOPE-21: new tutorial video on the landing page, API keys list, tab icon

Owner request (2026-12-13): "fix those", meaning the two bugs found while re-filming the tutorial, plus swapping the
landing page to the new video. Each bug gets a test that fails on today's code first.

## 1. Creating an API key leaves the list saying "No keys yet"

**Cause:** the keys page draws the list once. Creating a key only fills the "shown once" box under the form, so the list
beside it keeps saying "No keys yet" (count 0) until the page is reloaded.

**Fix:** after a key is created, the list panel is redrawn from `GET /orgs/:orgId/keys` in place. The new key's secret
stays visible under the form (it is still shown only this once), the typed name is cleared, and the page does not jump.

## 2. The browser tab icon is still the old lime "TP" tile

**Cause:** SCOPE-17 changed the brand mark to an indigo tile with a paper plane, but `favicon.svg` was not updated.
The landing page has no icon at all, so browsers ask its domain for `/favicon.ico` and get a 404.

**Fix:**
- `src/dashboard/static/favicon.svg`: the SCOPE-17 mark (accent `#4f51c0` tile, white paper plane).
- `deploy/landing/favicon.svg`: the same file, linked from the landing page `<head>`.

## 3. Landing page: the new tutorial video

The tutorial was re-made on the new design: 8:08 (was 13:50).

- `deploy/landing/media/testpilot-tutorial-720p.mp4` and `testpilot-tutorial-poster.webp` replaced (18 MB, faststart).
- Intro text "Fourteen minutes" becomes "Eight minutes"; the video's label says 8 minutes 8 seconds.
- Chapter buttons move to the new times: Quick run 1:29, Projects 2:37, Tests 2:59, Project results 3:55,
  Compare releases 4:39, Pull requests 5:13, API testing 5:27.

**Test change:** the test now reads the real length from the MP4's `mvhd` box instead of a hard-coded 829 s, so chapter
times are checked against the file that ships, and the "N minutes" text has to match it.

## Not changing

- The key API, its hashing and "shown once" rule.
- Any other page's layout.
