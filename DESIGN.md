# TestPilot dashboard design system

Neo-brutalist, built for people deciding pass / fail. Files: `src/dashboard/static/app.css` (tokens + components),
`app.js` (helpers: `icon`, `panel`, `pageHead`, `empty`, `msg`, `statusChip`, `toast`, `confirmBox`, `skeleton`).

- **Colour means something.** Paper + ink base. Pastels only as signals:
  - mint: passed
  - coral: failed / major
  - butter: running / warning
  - lavender: queued / focus
  - sky: info
  - lime: brand + primary action

  Text on pastels is always `--on-pastel` (dark), in both themes.
- **Edges and shadows.** 2px ink borders. Hard offset shadows only on panels, buttons and the stat strip, never on rows
  or chips. Radii are small (4 / 6 / 10px); chips are square-cornered, not pills.
- **Type:**
  - Bricolage Grotesque for headings (800, tight tracking)
  - IBM Plex Sans for text
  - IBM Plex Mono for URLs, keys, ids and eyebrow labels
- **Spacing scale:** 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64 (`--s1`…`--s8`).
- **Themes:** `data-theme` on `<html>`, set before first paint by `theme.js` (saved choice, else the system setting).
- **Motion:**
  - staggered rise on page entry, press-down buttons, toast slide-in, meter/bar growth, skeleton shimmer
  - all of it is off with `prefers-reduced-motion`
- **Accessibility:**
  - skip link; visible lavender focus ring
  - real `<dialog>` for confirmations
  - the mobile drawer takes focus, closes with Esc and is out of the Tab order when closed
  - the theme toggle and icon-only buttons carry labels
- **Security is unchanged:** no innerHTML, no inline scripts or styles (strict CSP; only `font-src 'self'` was added).
  Icons are Lucide shape data drawn with `createElementNS` and tagged `data-icon`.
- **Icons:** regenerate with `node scripts/build-icons.mjs` (add names to its list).

Licences: Lucide icons (ISC). Bricolage Grotesque and IBM Plex fonts (SIL Open Font License 1.1), self-hosted from
the `@fontsource` packages.
