# shellcheck shell=bash disable=SC2034
# Shared helpers for TestPilot's deploy scripts (sourced, not run).
ENVF=${TP_ENV_FILE:-/etc/testpilot/env}
DATA=${TP_DATA_DIR:-/var/lib/testpilot}
BACKUPS=${TP_BACKUP_DIR:-/var/backups/testpilot}
# envget KEY: value from the settings file WITHOUT running it as shell code (values may contain spaces, <, >, &…).
envget() { [ -r "$ENVF" ] || return 0; grep -m1 "^$1=" "$ENVF" | cut -d= -f2- || true; }

# notify "subject" "text": emails TP_OPS_EMAIL through the same SMTP_URL the app uses (curl speaks SMTP).
# SMTP_URL is parsed by Node exactly like the app does; the password reaches curl on stdin (never on a command line or in output).
notify() {
  local to url from tmp
  to=$(envget TP_OPS_EMAIL); url=$(envget SMTP_URL); from=$(envget MAIL_FROM)
  if [ -z "$to" ] || [ -z "$url" ] || [ -z "$from" ]; then echo "notify: no TP_OPS_EMAIL/SMTP_URL/MAIL_FROM; message was: $1" >&2; return 0; fi
  tmp=$(mktemp); chmod 600 "$tmp"
  printf 'From: %s\r\nTo: %s\r\nSubject: [TestPilot] %s\r\nDate: %s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n' \
    "$(printf '%s' "$from" | tr -d '\r\n')" "$(printf '%s' "$to" | tr -d '\r\n')" "$(printf '%s' "$1" | tr -d '\r\n')" "$(date -R)" "$2" > "$tmp"
  if ! SMTP_URL="$url" MAIL_FROM="$from" MAIL_TO="$to" MAIL_FILE="$tmp" node -e '
    const u = new URL(process.env.SMTP_URL), local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    const q = s => JSON.stringify(s);   // curl config strings use C-style escapes, like JSON
    const from = (/<([^>]+)>/.exec(process.env.MAIL_FROM) || [, process.env.MAIL_FROM])[1].trim();
    const lines = [`url = ${q(`${u.protocol}//${u.host}`)}`, `mail-from = ${q(from)}`, `mail-rcpt = ${q(process.env.MAIL_TO)}`, `upload-file = ${q(process.env.MAIL_FILE)}`, "max-time = 30", "silent", "show-error"];
    if (u.protocol === "smtp:" && !local) lines.push("ssl-reqd");
    if (u.username) lines.push(`user = ${q(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password))}`);
    process.stdout.write(lines.join("\n") + "\n");' | curl -K - >/dev/null; then
    echo "notify: could not send email ($1)" >&2
  fi
  rm -f "$tmp"
}
