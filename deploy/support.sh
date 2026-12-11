#!/usr/bin/env bash
# Operator tool on the server (root):  sudo /opt/testpilot/deploy/support.sh <command>
#   feedback [days]   beta feedback, newest first (default 7 days)
#   beta-codes        accounts created per invite code (history from the invite-code beta)
#   find <email | org name>, show <orgId>, history <orgId>, set-plan <orgId> <free|pro|team> --by <you> --reason "<why>"
#   create-admin <email>, reset-admin <email>, list-admins   (SCOPE-14: the separate admin console at /admin)
set -euo pipefail
. "$(dirname "$0")/lib.sh"
APP=$(cd "$(dirname "$0")/.." && pwd)
URL=$(envget DATABASE_URL); [ -n "$URL" ] || { echo "DATABASE_URL is not set in $ENVF" >&2; exit 1; }
KEY=$(envget TP_SECRET_KEY)   # admin authenticator secrets are encrypted with it
cd "$APP"
if [ "$(id -u)" = 0 ] && id testpilot >/dev/null 2>&1; then exec env DATABASE_URL="$URL" TP_SECRET_KEY="$KEY" runuser -u testpilot -- node --import tsx scripts/support.ts "$@"; fi
exec env DATABASE_URL="$URL" TP_SECRET_KEY="$KEY" node --import tsx scripts/support.ts "$@"
