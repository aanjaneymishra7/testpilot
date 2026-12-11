# TestPilot dashboard design system

Swiss / enterprise SaaS, calm and precise, built for people deciding pass / fail (SCOPE-17). Files: `src/dashboard/static/app.css` (tokens +
components), `app.js` (helpers: `icon`, `panel`, `pageHead`, `empty`, `msg`, `statusChip`, `toast`, `confirmBox`, `skeleton`).
The landing page (`deploy/landing/index.html`) uses the same palette and type.

- **Colour means something.** Neutral greys, white panels, one blue accent (`--accent`) for primary actions, links,
  focus and the current page. Status colours only for status, as a tinted chip with coloured text:
  - ok (green): passed
  - bad (red): failed / major / critical
  - warn (amber): running / warning / minor
  - info (blue): info
  - neutral grey: queued / cancelled

  Each has `--x-text`, `--x-tint` and `--x-line` in both themes.
- **Edges and shadows.** 1px hairlines (`--line`, `--edge` for inputs). Soft shadows only: `--elev-1` on panels,
  buttons and inputs, `--elev-3` on things that float (dialogs, toasts, the mobile drawer). No offset shadows, no hover
  jumps. Radii 4 / 6 / 8px; chips are pills.
- **Type:**
  - Inter for all interface text, headings at 600; scale 12 / 13 / 14 / 16 / 18 / 22 / 28px (`--fs-*`)
  - IBM Plex Mono only for technical metadata: URLs, keys, ids, code, timings
  - labels are sentence case, never all caps
- **Colour tokens:** surfaces (`--paper`, `--paper-2`, `--surface`, `--surface-2`, `--surface-3`), text (`--ink`,
  `--ink-2`, `--ink-3`), borders (`--line`, `--edge`), brand (`--accent`, `--accent-hover`, `--accent-tint`,
  `--accent-text`, `--on-accent`, `--focus`), status (`--{ok,bad,warn,info}-{text,tint,line}`), charts (`--chart-*`),
  `--elev-1`, `--elev-3`, `--scrim`, `--inverse-*`. Light is neutral grey and white; dark is layered charcoal.
- **Layout:** 250px sidebar, 64px top bar (breadcrumbs, Feedback, theme, account menu), 8px spacing grid.
- **Components:** buttons, inputs, selects, account dropdown, dialogs, tables, analytics cards (`.kpi`), chart
  (`.chart`), status chips, underlined tabs, tooltips (`data-tip`), toasts, skeletons, empty states.
- **Spacing scale:** 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64 (`--s1`…`--s8`).
- **Themes:** `data-theme` on `<html>`, set before first paint by `theme.js` (saved choice, else the system setting).
- **Motion:**
  - a short fade on page entry, toast slide-in, meter/bar growth, skeleton shimmer
  - all of it is off with `prefers-reduced-motion`
- **Accessibility:**
  - skip link; visible accent focus ring
  - real `<dialog>` for confirmations
  - the mobile drawer takes focus, closes with Esc and is out of the Tab order when closed
  - the theme toggle and icon-only buttons carry labels
- **Security is unchanged:** no innerHTML, no inline scripts or styles (strict CSP; only `font-src 'self'` was added).
  Icons are Lucide shape data drawn with `createElementNS` and tagged `data-icon`.
- **Icons:** regenerate with `node scripts/build-icons.mjs` (add names to its list).

Licences: Lucide icons (ISC). Inter and IBM Plex Mono fonts (SIL Open Font License 1.1), self-hosted from
the `@fontsource` packages.
