#!/usr/bin/env bash
# TestPilot: one-server setup for Ubuntu 24.04 (x86_64). Safe to run again: it keeps your settings and secret key.
#
#   sudo ./deploy/setup.sh --domain testpilot.example.com --email you@example.com [--landing-domain example.com] [--db-url postgres://…] [--ssh-port 22]
#   --landing-domain also serves the landing page (deploy/landing) at that domain and www.; remembered for later runs.
#
# Installs Docker, Node 22, Caddy (automatic HTTPS) and, unless --db-url is given, Postgres 16 on this machine.
# Puts TestPilot in /opt/testpilot, settings in /etc/testpilot/env, data in /var/lib/testpilot, backups in /var/backups/testpilot.
# Testing only: TP_SETUP_NO_SYSTEMD=1 (don't touch systemd), TP_SETUP_DOCKERFILE=<file> (build the worker from another Dockerfile).
set -euo pipefail

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nSETUP STOPPED: %s\n' "$*" >&2; exit 1; }

DOMAIN="" EMAIL="" DB_URL="" SSH_PORT=22 LANDING=""
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --db-url) DB_URL="${2:-}"; shift 2 ;;
    --landing-domain) LANDING="${2:-}"; shift 2 ;;
    --ssh-port) SSH_PORT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

APP=/opt/testpilot ETC=/etc/testpilot DATA=/var/lib/testpilot BACKUPS=/var/backups/testpilot ENVF=/etc/testpilot/env
WORKER_IMAGE=testpilot-worker:current
SYSTEMD=1; [ "${TP_SETUP_NO_SYSTEMD:-}" = 1 ] && SYSTEMD=0

# ---------- checks ----------
[ "$(id -u)" = 0 ] || die "run with sudo"
[ "$(uname -m)" = x86_64 ] || die "this server is $(uname -m); TestPilot's test runner needs x86_64 (Google Chrome)"
. /etc/os-release; [ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ] || die "this script is for Ubuntu 24.04 (found ${PRETTY_NAME:-unknown})"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "give your domain, e.g. --domain testpilot.example.com (lowercase)"
[[ "$EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[a-z]{2,}$ ]] || die "give your email, e.g. --email you@example.com (for HTTPS certificates and alerts)"
DOMRE='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
if [ -z "$LANDING" ] && [ -f "$ENVF" ]; then LANDING=$(grep '^TP_LANDING_DOMAIN=' "$ENVF" | tail -1 | cut -d= -f2- || true); fi   # remembered from an earlier run
[ -z "$LANDING" ] || [[ "$LANDING" =~ $DOMRE ]] || die "--landing-domain must be a domain, e.g. --landing-domain example.com (lowercase)"
[ "$LANDING" != "$DOMAIN" ] || die "--landing-domain must differ from --domain (the app needs its own address)"
[[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] || die "--ssh-port must be a number"
[ -z "$DB_URL" ] || [[ "$DB_URL" =~ ^postgres(ql)?:// ]] || die "--db-url must start with postgres://"
[ -f "$SRC/src/platform/main.ts" ] || die "run this from an unpacked TestPilot folder (no src/platform/main.ts next to deploy/)"
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
[ "$MEM_MB" -ge 3500 ] || echo "WARNING: only ${MEM_MB} MB of memory. 8 GB is recommended (each test run uses up to 2 GB)."

# ---------- packages ----------
say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends ca-certificates curl gnupg openssl iptables caddy postgresql-client-16 rsync iproute2
command -v docker >/dev/null || apt-get install -y -q --no-install-recommends docker.io   # keep an existing Docker (e.g. Docker CE)
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then
  say "Installing Node 22 (NodeSource)"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q && apt-get install -y -q nodejs
fi
NODE=$(command -v node)
[ "$SYSTEMD" = 1 ] && systemctl enable --now docker >/dev/null
docker info >/dev/null 2>&1 || die "Docker is not running (systemctl status docker)"

# ---------- user and folders ----------
# Uid 10001 on purpose: test containers run as 10001 and write into their run folder; the service must own those folders.
say "Creating the testpilot user and folders"
if ! id testpilot >/dev/null 2>&1; then
  getent passwd 10001 >/dev/null && die "user id 10001 is taken by $(getent passwd 10001 | cut -d: -f1); TestPilot needs it"
  groupadd -g 10001 testpilot 2>/dev/null || groupadd testpilot
  useradd -u 10001 -g testpilot -r -M -d "$DATA" -s /usr/sbin/nologin testpilot
fi
[ "$(id -u testpilot)" = 10001 ] || die "the testpilot user exists but its id is $(id -u testpilot), not 10001"
usermod -aG docker testpilot   # starts test containers (note: Docker access is root-equivalent; the service is locked down by systemd)
install -d -m 0755 -o root -g root "$APP"
install -d -m 0750 -o root -g testpilot "$ETC"
install -d -m 0750 -o testpilot -g testpilot "$DATA" "$DATA/output"
install -d -m 0700 -o root -g root "$BACKUPS"
[ -f "$BACKUPS/.installed" ] || date -u +%s > "$BACKUPS/.installed"

# ---------- the app ----------
say "Installing TestPilot into $APP"
rsync -a --delete --exclude node_modules --exclude output --exclude .pg --exclude .dev-secret-key --exclude .engines-verified.json --exclude .shots --exclude .git "$SRC/" "$APP/"
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
chown -R root:root "$APP"; chmod -R go-w "$APP"

# ---------- database ----------
if [ -z "$DB_URL" ] && ! grep -q '^DATABASE_URL=' "$ENVF" 2>/dev/null; then
  say "Installing Postgres 16 on this server (local connections only)"
  apt-get install -y -q postgresql-16
  if [ "$SYSTEMD" = 1 ]; then systemctl enable --now postgresql >/dev/null; else pg_ctlcluster 16 main start 2>/dev/null || true; fi
  DBPASS=$(openssl rand -hex 24)
  if ! su postgres -c "psql -tAc \"select 1 from pg_roles where rolname='testpilot'\"" | grep -q 1; then
    su postgres -c "psql -q -c \"create role testpilot login password '$DBPASS'\""
    su postgres -c "createdb -O testpilot testpilot"
  else
    su postgres -c "psql -q -c \"alter role testpilot password '$DBPASS'\""
  fi
  DB_URL="postgres://testpilot:$DBPASS@127.0.0.1:5432/testpilot"
fi

# ---------- settings (kept on re-runs) ----------
say "Writing settings to $ENVF"
touch "$ENVF"; chown root:testpilot "$ENVF"; chmod 0640 "$ENVF"
setkv() { # setkv KEY VALUE [keep]   (any characters in VALUE are safe; "keep" = only if not set yet)
  if grep -q "^$1=" "$ENVF" && [ "${3:-}" = keep ]; then return 0; fi
  local tmp; tmp=$(mktemp); grep -v "^$1=" "$ENVF" > "$tmp" || true; printf '%s=%s\n' "$1" "$2" >> "$tmp"; cat "$tmp" > "$ENVF"; rm -f "$tmp"
}
setkv TP_SECRET_KEY "$(openssl rand -hex 32)" keep   # generated ONCE. Losing it makes stored secrets unreadable: keep a copy safe.
[ -n "$DB_URL" ] && setkv DATABASE_URL "$DB_URL"
setkv APP_URL "https://$DOMAIN"
setkv HOST 127.0.0.1; setkv PORT 4000; setkv TP_TRUST_PROXY 1; setkv TP_MIGRATE 1; setkv NODE_ENV production
setkv TP_OUT_ROOT "$DATA/output"; setkv TP_WORKER_IMAGE "$WORKER_IMAGE"; setkv TP_SECCOMP "$APP/infra/seccomp-worker.json"
setkv TP_METRICS_TOKEN "$(openssl rand -hex 24)" keep
setkv TP_OPS_EMAIL "$EMAIL" keep
setkv TP_SUPER_ADMINS "$EMAIL" keep   # who can open /app/admin (comma-separated emails)
[ -n "$LANDING" ] && setkv TP_LANDING_DOMAIN "$LANDING"
for k in SMTP_URL MAIL_FROM TP_BETA_CODES; do grep -q "^$k=" "$ENVF" || echo "$k=" >> "$ENVF"; done

# ---------- worker image ----------
say "Building the test-run image (a few minutes the first time)"
(cd "$APP" && docker build -q -f "${TP_SETUP_DOCKERFILE:-infra/Dockerfile}" -t "$WORKER_IMAGE" . >/dev/null)

# ---------- firewall, HTTPS, services ----------
say "Firewall and HTTPS"
install -m 0644 "$APP/deploy/Caddyfile" /etc/caddy/Caddyfile
[ -n "$LANDING" ] && sed "s|__LANDING__|$LANDING|g" "$APP/deploy/Caddyfile.landing" >> /etc/caddy/Caddyfile
sed -i "s|__DOMAIN__|$DOMAIN|; s|__EMAIL__|$EMAIL|" /etc/caddy/Caddyfile
echo "SSH_PORT=$SSH_PORT" > "$ETC/firewall"
for u in testpilot.service testpilot-firewall.service testpilot-backup.service testpilot-backup.timer testpilot-health.service testpilot-health.timer; do
  install -m 0644 "$APP/deploy/systemd/$u" "/etc/systemd/system/$u"
done
sed -i "s|__NODE__|$NODE|" /etc/systemd/system/testpilot.service
if [ "$SYSTEMD" = 1 ]; then
  systemctl daemon-reload
  systemctl enable --now testpilot-firewall.service
  systemctl enable --now testpilot-backup.timer testpilot-health.timer
  systemctl reload-or-restart caddy
else
  "$APP/infra/egress-firewall.sh"; SSH_PORT=$SSH_PORT "$APP/deploy/host-firewall.sh"
fi

# ---------- start (only once email is set) ----------
if grep -q '^SMTP_URL=.\+' "$ENVF" && grep -q '^MAIL_FROM=.\+' "$ENVF"; then
  if [ "$SYSTEMD" = 1 ]; then
    systemctl enable testpilot.service >/dev/null; systemctl restart testpilot.service
    say "Waiting for TestPilot to start"
    for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:4000/readyz >/dev/null 2>&1 && break; sleep 2; done
    curl -fsS http://127.0.0.1:4000/readyz >/dev/null 2>&1 || die "TestPilot did not start. See: journalctl -u testpilot -n 50"
  fi
  say "Done. Open https://$DOMAIN"
  [ -z "$LANDING" ] || echo "    Landing page: https://$LANDING (point $LANDING and www.$LANDING at this server)"
else
  say "Almost done: add your email provider"
  cat <<EOF
  1. Edit $ENVF and fill in:
       SMTP_URL=smtps://USER:PASSWORD@SMTP-HOST:465
       MAIL_FROM=TestPilot <hello@$DOMAIN>
       TP_BETA_CODES=YOUR-CODE-1:50        (leave empty for open signup)
  2. Run this script again (same command). It keeps everything else.
EOF
fi
echo
echo "IMPORTANT: copy TP_SECRET_KEY from $ENVF into your password manager now. Backups can't be used without it."
