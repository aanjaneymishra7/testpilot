# Putting TestPilot online (one server, for the beta)

About an hour the first time. You need: a credit/debit card for the server, a domain name, and an email-sending account.

## 1. Rent a server

Any cloud provider works. Choose:
- **Ubuntu 24.04**, **x86_64** (Intel/AMD; not ARM). Test runs use Google Chrome, which needs x86_64.
- **4 CPUs and 8 GB memory** to start. Each test run uses up to 2 GB and 1 CPU; with `TP_WORKERS=2` (the default) two run at once.
- **80 GB disk** or more (screenshots and reports).
- A region near your users (for India, a Mumbai region).

Note the server's public IP address. Make sure you can log in with SSH.

In your provider's own firewall settings ("security group"), allow incoming ports **22, 80 and 443** only.

## 2. Point your domain at it

At your domain registrar, add a DNS record: type **A**, name e.g. `testpilot`, value = the server's IP address.
Wait until `ping testpilot.yourdomain.com` shows that IP (minutes to an hour).

## 3. Get email sending

TestPilot sends signup, password-reset and alert emails. Any provider with SMTP works. With **Resend**, for example:
1. Sign up, add and verify your domain (Resend shows DNS records to add).
2. Create an API key.
3. Your settings will be:
   ```
   SMTP_URL=smtps://resend:YOUR_API_KEY@smtp.resend.com:465
   MAIL_FROM=TestPilot <hello@yourdomain.com>
   ```
Amazon SES, Postmark, Brevo and Zoho work the same way: use the SMTP host, user name and password they give you,
as `smtps://USER:PASSWORD@HOST:465`. If the password contains `@ : / ? #` or `%`, replace those characters with
`%40 %3A %2F %3F %23 %25`.

## 4. Install

Copy the TestPilot zip to the server (e.g. `scp testpilot.zip you@SERVER:`), then on the server:
```bash
sudo apt-get install -y unzip && unzip testpilot.zip && cd testpilot
sudo ./deploy/setup.sh --domain testpilot.yourdomain.com --email you@yourdomain.com
```
The first run installs everything, then asks you to add your email settings. Edit the settings file:
```bash
sudo nano /etc/testpilot/env
```
Fill in `SMTP_URL`, `MAIL_FROM`, and your beta invite codes, e.g. `TP_BETA_CODES=LAUNCH-2026:50,FRIENDS-ABCD`
(a code, optionally `:` and how many accounts it may create). Save, then run the **same setup command again**.
It ends with **Done. Open https://testpilot.yourdomain.com**.

**Copy `TP_SECRET_KEY` from `/etc/testpilot/env` into your password manager now.** It encrypts stored passwords and
tokens. If you lose it, backups can't restore them.

Already have a managed Postgres database? Add `--db-url postgres://USER:PASSWORD@HOST:5432/DB` (Postgres 16) to the setup command.

## Landing page (optional)

`deploy/landing/index.html` is the public landing page. To show it at your main domain, add
`--landing-domain yourdomain.com` to the setup command (once; later runs remember it), and point both
`yourdomain.com` and `www.yourdomain.com` at the server. The app stays at its own address (`--domain`).

## 5. Invite your beta testers

Send them: `https://testpilot.yourdomain.com/signup?invite=LAUNCH-2026`. The code is filled in for them.
- People a tester invites to their organisation can sign up without a code.
- See how many accounts each code made: `sudo /opt/testpilot/deploy/support.sh beta-codes`
- Close a code: remove it from `TP_BETA_CODES` and run `sudo systemctl restart testpilot`.
- Open signup for everyone: leave `TP_BETA_CODES=` empty and restart.

## 6. Read feedback

Every message from the **Feedback** button is emailed to you (`TP_OPS_EMAIL`, set to your `--email`) and saved.
List the last 30 days: `sudo /opt/testpilot/deploy/support.sh feedback 30`

## The admin console

The super admin is a separate account, not a customer account. Create the first one on the server:

```
sudo /opt/testpilot/deploy/support.sh create-admin you@example.com
```

It prints a one-time password and an authenticator setup key. Add the key to an authenticator app (Google
Authenticator, Microsoft Authenticator, 1Password...) by choosing "enter a setup key", then log in at
`https://<your domain>/admin/login` with the email, the one-time password and the 6-digit code. You'll be asked to
choose your own password first.

In the console you can:
- see every user with their email, filter and sort them, and download the list as CSV;
- log a user out everywhere, email them a password-reset link, confirm their email, change their role in an
  organisation, suspend them, or delete their account;
- see every organisation (members, projects, runs, plan), change its plan, suspend it or delete it;
- see every test run across all organisations, with its result and issues;
- manage invite codes;
- add other admins, turn them off, or reset their password and authenticator.

Each change needs a reason, and every login, view, search and change is written to the audit log.

Lost your authenticator? `sudo /opt/testpilot/deploy/support.sh reset-admin you@example.com` prints a new one-time
password and setup key. `support.sh list-admins` lists admins. (`TP_SUPER_ADMINS` from older versions is ignored.)

Every user also has an **Account** page: their details, change password, logged-in devices, and delete account.

## What runs on the server

| What | Where |
|---|---|
| TestPilot | `systemctl status testpilot` · logs: `journalctl -u testpilot -f` |
| Settings | `/etc/testpilot/env` (restart after changes: `sudo systemctl restart testpilot`) |
| HTTPS | Caddy, certificates renewed automatically (`/etc/caddy/Caddyfile`) |
| Firewall | `testpilot-firewall`: incoming SSH, 80, 443 only; test runs reach only the public internet, never this server |
| Backups | every night ~02:30: database + visual baselines in `/var/backups/testpilot`, 14 kept |
| Health check | every 5 minutes; emails you if the app is down (twice in a row), the disk is 85% full, or there was no backup for 26 hours; and once when it recovers |

## Backups off the server (recommended)

A backup on the same server is lost with the server. To also copy each backup elsewhere (S3, Cloudflare R2, Backblaze,
Google Drive…): `sudo apt-get install -y rclone && sudo rclone config` (create a remote, e.g. `offsite`), then add
`BACKUP_RCLONE_DEST=offsite:testpilot-backups` to `/etc/testpilot/env`. Test it: `sudo /opt/testpilot/deploy/backup.sh`.

## Restore a backup

```bash
ls -t /var/backups/testpilot/          # newest first
sudo /opt/testpilot/deploy/restore.sh /var/backups/testpilot/tp-YYYYMMDD-HHMMSS.dump
```
This replaces all current data. On a new server: run setup first, put the old `TP_SECRET_KEY` into `/etc/testpilot/env`, then restore.

## Install a new version

Unzip the new version anywhere on the server, then from that folder:
```bash
sudo ./deploy/update.sh
```
It backs up first, installs the new version, and checks it starts. If it doesn't, it puts the previous version back
by itself and emails you. The previous version stays in `/opt/testpilot.prev`.

## If something is wrong

- Site doesn't open: `systemctl status testpilot caddy`, then `journalctl -u testpilot -n 50`. TestPilot explains in plain words why it refuses to start (e.g. wrong email password).
- No HTTPS certificate: check the DNS record points at this server and ports 80/443 are open at your provider.
- Signup emails don't arrive: check your email provider's dashboard and that `MAIL_FROM` uses your verified domain.
