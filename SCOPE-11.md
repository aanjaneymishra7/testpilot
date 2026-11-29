# SCOPE-11: Production hosting for a public beta (roadmap P0 #4)

Goal: one person can put TestPilot on one rented Linux server, with HTTPS, real emails, backups and basic monitoring, and let beta users sign up.

## Build

1. **Real email (blocker today).** An SMTP mailer (`SMTP_URL`, `MAIL_FROM`) using the `nodemailer` dependency already in the project. Works with Resend, Postmark, Amazon SES, Zoho, Brevo and others: all offer SMTP. TLS required unless the host is localhost. The server refuses to start in production without it (as today), and checks the connection at start-up with a plain-words error.
2. **Beta signup gate** (if chosen): `TP_BETA_CODES` = a list of invite codes. Signup needs one of them; usage per code is counted. Unset = open signup.
3. **Feedback button** (if chosen): a "Send feedback" box in the dashboard. Stored in Postgres (org, user, page, text, max 4,000 characters, 10 per person per day) and emailed to `TP_OPS_EMAIL`. Read with `npm run support feedback`.
4. **Deploy kit** in `deploy/` for Ubuntu 24.04 (any provider):
   - `setup.sh`: one command, safe to re-run. Installs Docker, Node 22, Caddy (automatic HTTPS) and, if no `DATABASE_URL` is given, local Postgres 16. Creates a `testpilot` system user, builds the worker image, installs the services, writes `/etc/testpilot/env` (secret key generated once, file readable by the service only).
   - `testpilot.service` (restarts on crash), `testpilot-firewall.service` (the egress firewall on every boot, before TestPilot starts), `Caddyfile`.
   - `update.sh`: install a new version (zip or git), migrate, rebuild the worker image, restart, roll back if `/readyz` fails.
5. **Backups:** daily `pg_dump` (systemd timer), 14 kept, optional copy to S3-compatible storage. Plus `restore.sh` and a test that a backup restores.
6. **Monitoring:** every 5 minutes a timer checks `/readyz` and the queue; after 2 failures it emails `TP_OPS_EMAIL` (and once on recovery). Disk-space warning at 85%.
7. **Docs:** `deploy/README.md`, a step-by-step for a non-expert: server, domain, email, run setup, first login, upgrades, restore.

## Tests

- Mailer against a local SMTP server (the project's `smtp-server` dependency): delivery, TLS required for remote hosts, bad credentials give a clear start-up error. Mutation checks.
- Beta codes and feedback: unit and route tests, limits, tenancy, mutation checks.
- Deploy scripts: `shellcheck`; `setup.sh` run for real in a fresh Ubuntu 24.04 container (as far as a container allows: no systemd boot); backup then restore round-trip on a real Postgres.
- Full suite and `tsc`.

## Not in scope

Multiple servers or Kubernetes, managed load balancers, error tracking (for example Sentry), payments. Real-server testing on your provider needs you: I can't rent a server from here.
