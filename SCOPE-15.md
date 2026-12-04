# SCOPE-15: one Settings page

Owner request (2026-12-04): "a settings panel with a dark mode toggle and every other basic setting we need". Owner's
choices: appearance, date & time, start page, fold the Account page in, plus a password-reset link and logging out of
devices.

## The page

`/app/settings`, linked as **Settings** in the sidebar (replacing **Account**). `/app/account` redirects to it.
Preferences save as soon as they change and are stored on the account, so they follow you to every device.

- **Appearance**
  - Theme: Light, Dark, or Match my device (default). The sun/moon button in the header still works and saves
    the same setting.
  - Motion: Match my device (default), Reduce motion, or Full motion.
- **Date & time** (every date and time in the app uses these)
  - Time zone: Automatic (the device's, default) or any IANA zone.
  - Clock: Automatic, 12-hour or 24-hour.
  - Date style: Automatic, 04 Dec 2026, Dec 04 2026, or 2026-12-04.
  - A live preview of the current time in the chosen format.
- **Start page**
  - After logging in, open: the organisation list (default) or one of your organisations.
  - For an organisation, open its runs (its home page) or its projects.
  - If you leave that organisation, it falls back to the list. A `?next=` link always wins.
- **Account** (moved from the Account page, unchanged): details, your organisations, change password, logged-in
  devices with log out per device, log out all other devices, delete account.
  New:
  - **Email me a reset link**, for when you've forgotten your current password. It's the normal one-hour link and
    uses the forgot-password limits.
  - **Log out everywhere**, including this device.

## Storage and API

- `users.settings` (jsonb). The server keeps only known keys with allowed values.
- The settings are returned in `GET /auth/me` and `GET /account/settings`.
- `PATCH /account/settings` takes any subset of the keys, checks each one, and returns the full settings.
  An unknown key or a bad value is a 400 and nothing is saved.
- A start organisation must be one you belong to now.

## Not in scope

Language/translation, email notification preferences (TestPilot sends no optional emails to users today), changing your
email address, two-factor login for customers, organisation-level settings.

## Tests

Validation of every key and value, defaults, persistence across sessions, no cross-user writes, CSRF, the start-organisation
membership rule and its fallback, reset-link limits, log out everywhere. Chrome E2E: theme saved and applied on another
device, reduce motion, time zone/clock/date style change how run times are shown, start page after login, account
sections still work, /app/account redirect. Full suite and mutation check.
