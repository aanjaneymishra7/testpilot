# SCOPE-12: Super admin area and Account page (roadmap P0 #2)

Owner's choices (2026-11-29): both pages; admins can view, suspend and change plans; admins are set by an email list.

## Super admin (`/app/admin`)

- **Who:** `TP_SUPER_ADMINS=a@x.com,b@y.com` in the server settings. Only a logged-in browser session whose email is on the list and verified. Never through an API key. Everyone else gets 404, so the area isn't advertised.
- **Overview:** counts of users, orgs, runs (24 hours, 7 days); queue health (queued, running, oldest waiting, failed in 24 hours); the latest feedback; invite-code use.
- **Users:** search by email. A user's page shows email, verified, joined, last seen, suspended (why, by whom), orgs and roles, invite code, feedback, recent runs they started.
- **Orgs:** search by name or id. An org's page shows plan and this month's usage, members, projects, recent runs, suspended.
- **Actions** (a reason is required for each):
  - suspend or unsuspend a user: they are logged out everywhere and can't log in;
  - suspend or unsuspend an org: dashboard and API keys refused, queued runs cancelled, no new runs from anywhere (dashboard, API, schedules, CI, GitHub), no uptime checks;
  - change an org's plan, through the same path as `support.sh set-plan`.
  - An admin can't suspend a super admin.
- **Audit log:** every admin action, including viewing a user or an org and every search, is recorded with the admin, time, target and reason. It is visible in the admin area and can't be edited from there.

## Account page (`/app/account`), for every user

- Email, verified, joined, organisations and roles.
- Change password: needs the current one. Logs out every other device and sends the existing "password changed" email.
- Devices: logged-in sessions (started, last seen, this device); log out one, or all others.
- Delete account: type your email and password. Refused while you're the only owner of an organisation that has other members (make someone else owner first). Organisations where you're the only member are deleted with you, and the page lists them first.

## Tests

API and route tests for every rule above (access, audit, suspension everywhere it applies, tenancy, account actions); mutation checks; Chrome E2E for both pages; full suite; `stress-attack` stays green.

## Not in scope

Impersonation, editing users' details, refunds or payments, admin roles (all admins are equal), two-factor login for admins.
