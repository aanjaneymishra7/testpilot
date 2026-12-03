# SCOPE-14: the super admin becomes a separate entity

Owner request (2026-12-03): "make the super admin a different entity: he can control anything, see the users, their
emails, etc." Owner's choices: a separate admin login; full user list, account controls, all activity across tenants,
and managing other admins.

## Who an admin is

- Admins live in their own table (`platform_admins`), not in `users`. An admin has no organisations, can't use the
  customer app with their admin login, and a customer login can never open the admin console.
- `TP_SUPER_ADMINS` is retired. If it is still set, the server logs a warning at start and ignores it.
- **The first admin** is created on the server: `sudo /opt/testpilot/deploy/support.sh create-admin <email>`. It prints a
  one-time password and an authenticator setup key (and an `otpauth://` link). Nothing is emailed.
- `support.sh reset-admin <email>` prints a new one-time password and setup key and logs that admin out (lost phone).
  `support.sh list-admins` lists them.

## Login and sessions

- Page: `/admin/login`. Email + password + the 6-digit code from an authenticator app, all three required every time.
- Wrong anything gives the same answer ("Wrong email, password or code") and takes the same time.
- Limits: 5 failed tries per email and 10 per IP per 15 minutes. A code can't be used twice.
- Every login and every failed login is written to the audit log.
- Its own cookie (`__Host-tp_admin`: HttpOnly, Secure, SameSite=Strict), its own session table and its own CSRF token.
  A session ends after 30 minutes without use or 8 hours after login, whichever comes first.
- A one-time password must be changed before anything else works (every other admin call answers 403 until then).
- Logging out ends the session. A disabled admin is logged out immediately.

## What an admin can do (all audited; a reason is required for every change)

Existing (SCOPE-12/13, unchanged): overview, search and view users and organisations, suspend/unsuspend users and
organisations, change plans, invite codes, audit log.

New:
- **All users:** every account with email, email confirmed, joined, last seen, organisations, plans, suspended. Filter
  (all / confirmed / not confirmed / suspended), search, sort (newest, last seen, email), 50 per page.
  **Download as CSV** (every user, audited; cells that start with `= + - @` are made safe for spreadsheets).
- **Account controls** on a user's page:
  - log them out everywhere;
  - email them a password-reset link (the normal 1-hour link; the admin never sees or sets the password);
  - mark their email as confirmed;
  - change their role in an organisation (owner / member; an organisation always keeps at least one owner);
  - delete the account: type their email to confirm. Refused while they are the only owner of an organisation with
    other members (change a role first). Organisations where they are the only member are deleted with them.
- **Delete an organisation** from its page: type its name to confirm. Its projects, runs and keys go with it.
- **All activity:** every test run across every organisation, newest first. Filter by status and type, search by
  organisation or site address. A run's page shows its organisation, who started it, the site, timings, result, error
  and its issues. An organisation's page also lists its projects.
- **Admins:** list admins (email, created, by whom, last login, active). Add an admin (shown a one-time password and
  setup key once, to pass on privately). Turn an admin off or back on. Reset an admin's password and authenticator.
  You can't turn yourself off, and the last active admin can't be turned off.
- **My password:** change your own password (needs the current one; ends your other sessions).

## Not in scope

Logging in as a user (impersonation), editing a user's email, seeing or setting user passwords, opening a run's full
report files (screenshots, videos) from the admin console, admin roles (all admins are equal), emailing admins.

## Tests

Access (anonymous, customer session, API key, disabled admin, expired/idle session, password-change gate: all 404 or
403 and nothing changes), login rules (wrong password/code/email look the same, limits, code reuse, timing floor),
CSRF on every admin POST, every new action and its audit row, the rules above (last owner, last admin, self), CSV
content and escaping, pagination and filters, support.sh create/reset/list, Chrome E2E for the console, full suite,
mutation checks.
