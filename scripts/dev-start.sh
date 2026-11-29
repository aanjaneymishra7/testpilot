#!/usr/bin/env bash
# Start the whole TestPilot platform locally (web + worker + scheduler) in DEVELOPMENT mode.
#   - emails (sign-up confirmation, password reset) are printed to this terminal instead of being sent
#   - test runs execute in-process (NO container isolation): for development only
#   - runs may target private/local addresses (e.g. http://localhost:3000) so you can test local sites
# Needs: Node 22+, Google Chrome (or Chromium) installed, a Postgres 14+ database. Run as a NORMAL user (not root).
#   DATABASE_URL=postgres://user:pass@localhost:5432/testpilot ./scripts/dev-start.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL, e.g. postgres://postgres:postgres@localhost:5432/testpilot}"
if [ "$(id -u)" = "0" ]; then echo "Run as a normal user: Chrome's sandbox refuses to run as root." >&2; exit 1; fi
KEYFILE=.dev-secret-key
[ -f "$KEYFILE" ] || { node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > "$KEYFILE"; chmod 600 "$KEYFILE"; }
export TP_SECRET_KEY="${TP_SECRET_KEY:-$(cat "$KEYFILE")}"
export TP_DEV=1 TP_RUNNER=inprocess TP_MIGRATE=1 ALLOW_PRIVATE_TARGETS="${ALLOW_PRIVATE_TARGETS:-1}"
export PORT="${PORT:-4000}" HOST="${HOST:-127.0.0.1}"
export APP_URL="${APP_URL:-http://localhost:$PORT}"
export TP_ROLES="${TP_ROLES:-web,worker,scheduler}" TP_WORKERS="${TP_WORKERS:-2}"
export TESTPILOT_ENGINES_VERIFIED="${TESTPILOT_ENGINES_VERIFIED:-$PWD/.engines-verified.json}"
echo "TestPilot (dev) on $APP_URL  — sign up at $APP_URL/signup (the confirmation link appears below)"
exec node --import tsx src/platform/main.ts
