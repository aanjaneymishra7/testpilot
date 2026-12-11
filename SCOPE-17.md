# SCOPE-17: a professional look for the dashboard and the landing page

Owner request (2026-12-11): "improve the UI… looks very childish, I want a more professional looking one". Both the app
(app.testpilot.ai.id) and the landing page (testpilot.ai.id). Show screenshots first; push only after approval.

## What reads as childish today

Thick black outlines on everything, hard offset "sticker" shadows, bouncy buttons that jump on hover and press, lime /
coral / lavender pastel blocks, the heavy Bricolage display font, and all-caps typewriter labels. On the landing page:
tilted pastel cards in the hero.

## The new look: calm, precise, data first

People use TestPilot to decide whether a release is safe. The UI should feel like an instrument panel: quiet chrome, so
the only strong colour on screen is a real signal (failed, passed, running).

- **Colour.** Cool neutral greys for the page, white panels, one blue accent for actions, links and focus. Status
  colours are reserved for status: green passed, red failed/major, amber running/warning, blue info, grey queued.
  They appear as a tinted chip with coloured text, never as a full pastel block.
  - Light: page `#f5f6f8`, panel `#ffffff`, text `#141a26`, border `#e2e5ea`, accent `#2f4fd8`.
  - Dark: page `#0e1117`, panel `#161b23`, text `#e8ebf0`, border `#262d38`, accent `#7d93ff`.
- **Type.** IBM Plex Sans everywhere, headings at 600 weight with normal tracking; IBM Plex Mono only for real data
  (URLs, ids, keys, code). Labels are sentence case, not all caps. The Bricolage font file is removed.
- **Shape.** 1px hairline borders, 8px corners on panels, 6px on controls. Soft, low shadows only where something
  floats (menus, dialogs, toasts) plus a faint one on panels. No offset shadows, no hover jumps.
- **Buttons.** Primary: solid accent with white text. Secondary: white with a border. Danger: red text, red on hover.
- **Navigation.** Active page shown with a light accent tint and accent icon, not a lime block.
- **Motion.** Kept, but quieter: a short fade on page entry, no bounce. Settings > Motion and reduced-motion still win.

## Landing page

Same words, sections, links, form and video. Restyled to match the app: self-hosted IBM Plex (no Google Fonts request),
the hero mock becomes a realistic report panel (findings list with severity chips) instead of tilted cards, sections
separated by spacing and hairlines, step numbers kept because the three steps really are a sequence. Styles move from
~140 inline `style=""` attributes into one `<style>` block.

## Not changing

Page structure, routes, copy, the JavaScript behaviour, accessibility features (skip link, focus rings, dialog focus,
drawer), CSP (the dashboard still has no inline styles), and the run-report HTML download.

## Tests

- `test/landing.test.ts`: existing rules still pass (11 `<h3>`, allowed links only, the beta form, the video). New: no
  request to Google Fonts; the font files the page uses exist in `deploy/landing/fonts/`.
- New `test/design.test.ts`: the dashboard stylesheet has no hard offset shadows (`Npx Npx 0`), no `text-transform:
  uppercase`, and no reference to the removed display font; every `var(--x)` used in `app.css` is defined.
- Mutation check: put back one offset shadow, one uppercase label, and the Google Fonts link; each must fail a test.


## Revision 2 (2026-12-11): the owner's design brief

The owner then gave a fuller brief: Swiss International / enterprise SaaS / understated minimalism, Inter, IBM Plex
Mono for technical metadata, muted indigo accent, neutral light theme and layered deep-charcoal dark theme, a complete
semantic token system, ~250px fixed sidebar, ~64px top bar, 8px grid, and a consistent component set. Changes on top of
the first pass:

- **Type:** Inter (self-hosted; latin always, latin-ext only when a page needs ₹ or accented letters) replaces IBM Plex
  Sans. Plex Mono stays for URLs, ids, keys, code and timings. App type scale tops out at 28px.
- **Colour:** accent is muted indigo (`#4f51c0` light, `#5d60d6` fill / `#a5a7f3` text in dark). Dark mode is charcoal
  in layers: canvas `#0f1012` → sidebar `#131417` → panel `#17181b` → raised `#1e1f23` → `#26272c`. Tokens grouped as
  surfaces, text, borders, brand, status (fg / bg / border each), charts, elevation, scrim, inverse, plus scale tokens for
  type, spacing, radii, motion, layout and z-index.
- **Shell:** sidebar 250px; a 64px top bar on every screen size with breadcrumbs (organisation › section › page),
  Feedback, the theme switch and an account menu. Email, Settings and Log out move from the sidebar footer into that menu.
- **New components:** account dropdown (menu-button pattern: arrow keys, Home/End, Esc returns focus, closes on outside
  click), tooltips on icon-only controls (hover and keyboard focus), analytics cards and a 14-day "Runs per day" chart on
  the Runs page (from the runs already loaded; the numbers are also in a screen-reader table), underlined tabs.
- **Landing page:** same fonts and palette; headline reduced to 48px max; safety band is charcoal.

Extra tests: account menu keyboard behaviour (dashboard E2E), Inter and font files present and served, layout sizes.

## Rollout

Normal PR, then `deploy/update.sh`. No migrations.
