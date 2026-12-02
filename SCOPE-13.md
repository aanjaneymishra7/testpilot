# SCOPE-13: invite codes from the super-admin panel

Owner request: create an invite code for someone from `/app/admin`, without editing server settings.

## What it does
- **Admin page → Invite codes**: create a code (who it's for, optional account limit, optional custom code; blank = a
  random `TP-XXXX-XXXX`), get a ready-to-share link `…/signup?invite=CODE` with a Copy button, see every code with
  how many accounts used it, and turn a code off or back on.
- Codes from `TP_BETA_CODES` still work and are listed too ("server settings", read-only here).
- **Invite-only switch**: sign-up needs a code while `TP_BETA_CODES` has codes **or** at least one admin code is on.
  The panel says which mode is active. Turning every code off (and no `TP_BETA_CODES`) reopens sign-up.
- Every create / off / on is written to the admin audit log.

## Rules
- Codes: 6–64 letters, digits or dashes, stored upper-case, case-insensitive at sign-up. Can't reuse a code that
  exists (in the table or in `TP_BETA_CODES`). Limit 1–100000 accounts or none. "Who is it for" 1–200 characters.
- A code turned off stops working immediately, including a sign-up already in progress (checked again inside the
  sign-up transaction, under the same per-code lock that enforces the limit).
- Same 404-for-non-admins, verified-session-only and CSRF rules as the rest of `/admin/api`.

## Out of scope
Expiry dates, emailing the code, deleting codes (turn off instead, keeps the history).
