# SCOPE-16: the tutorial video on the landing page

Owner request (2026-12-10): "add the video to the TestPilot landing page". The video is the narrated 13:50 tutorial
made on 2026-12-08, re-encoded for the web (1280×720, 24 fps, H.264 + mono AAC, 37.5 MB).

## What visitors see

A new section on `deploy/landing/index.html`, right after "From link to report in three steps":

- **Heading:** "Watch the full tour". One line under it says what the video covers and that it has narration and
  captions.
- **The video**, full width up to the page's 1240 px column, 16:9, in the page's card style (2 px ink border, rounded
  corners, hard shadow). It shows a poster image until someone presses play.
- **Chapter buttons** under the video: Quick run, Projects, Tests, Project results, Compare releases, Pull requests,
  API testing. Pressing one jumps the video to that chapter and plays it.
- A **"Watch the tour"** link in the header nav, between "How it works" and "Safety", scrolls to the section.

## Rules

- **The page must stay fast.** The video loads nothing until someone presses play (`preload="none"`); only the
  56 KB poster loads with the page. The MP4 has its index at the front, so it starts playing while it downloads,
  and Caddy's `file_server` already answers range requests, so seeking works without downloading the whole file.
- **Works on phones:** `playsinline`, so iPhones play it in the page, not full screen.
- **Accessible:** the video has an `aria-label`; the chapter controls are real `<button>`s with their time in the
  label; captions are burned into the video, so they show on every player.
- **Same origin:** both files live in `deploy/landing/media/` and are served by the existing landing block. No
  third-party player, no new Caddy rules, no new links that leave the page.
- Chapter times come from the tutorial's `chapters.txt`.

## Tests (test/landing.test.ts)

- The section, heading, nav link and every chapter button are on the page; each button's time is a whole number of
  seconds inside the video's length.
- The `<video>` has `controls`, `playsinline`, `preload="none"`, a poster and one MP4 source, and both paths point to
  files that exist in `deploy/landing/media/`.
- The MP4 is under 50 MB and its `moov` box comes before `mdat` (starts playing before it finishes downloading);
  the poster is under 200 KB.
- The existing rule that every link goes only to the app, the Google Form or mail still holds.

Mutation check: remove `preload="none"`, point the source at a missing file, and write the MP4 with its index at the
end. Each must fail a test.

## Not in scope

- Hosting on YouTube or a CDN. If bandwidth on the VPS becomes a problem, the same section can switch to an embed.
- The 9:16 version and the feature clips.
- A separate captions track: captions are already in the picture.

## Rollout

Merge, then run `deploy/update.sh` on the server as usual. The files ship with the repository.
