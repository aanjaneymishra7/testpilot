# SCOPE-19: open sign-up (remove the invite-code system)

Owner request (2026-12-11): "remove invite only system". Anyone can create an account. Joining an existing team by
email invite (organisation invites) is a different feature and does not change.

## Removed

- **Sign-up:**
  - The code requirement, and the `invite_required` and `invite_used_up` errors.
  - The Invite code box on the sign-up page and the private-beta wording.
  - `GET /auth/signup-options`, which only reported whether a code was needed.
  - `POST /auth/signup` still accepts an `inviteCode` field and ignores it, so old links and scripts don't break.
- **Admin console:** the Invite codes page, its nav item, `/admin/api/invite-codes*`, and the invite-code numbers on
  the overview and user pages.
- **Server settings:** `TP_BETA_CODES`.
  - If it is still set, the server starts normally and logs a warning that it is ignored.
  - `setup.sh` no longer adds it.

- **Landing page:**
  - "Request an invite" form (Google Form) → "Create a free account" and "Watch the tour".
  - Header "Join the beta" → "Sign up free".
  - Closing section → "Run your first test in a few minutes" with sign-up and log-in links.

## Kept

- **Tables `invite_codes` and `beta_signups`:** no migration drops them. They record which codes existed and who
  signed up with which code during the beta; deleting them can't be undone and isn't needed for open sign-up. Nothing
  writes to them any more.
- **`support.sh beta-codes`:** read-only, so that history can still be looked at.
- **The other sign-up protections:**
  - the per-network rate limit
  - email confirmation before login
  - the same answer for existing emails (no account enumeration)

## Tests

- `test/beta.test.ts`, `test/invite-codes.test.ts` and `test/invite-codes-ui.test.ts` test the removed feature, so
  they are deleted.
- New `test/open-signup.test.ts`:
  - sign-up works with no code
  - a leftover `inviteCode` is ignored and writes nothing
  - `/auth/signup-options` and `/admin/api/invite-codes` are gone (404)
  - the sign-up page has no invite box
  - the rate limit still applies
- `test/feedback.test.ts` no longer goes through a code.
- `test/landing.test.ts`: every link goes to the app's sign-up or log-in, and no invite wording is left.

**Mutation check:** put the code requirement back; the new test must fail.
