#!/usr/bin/env bash
# Restore a backup (root):  sudo /opt/testpilot/deploy/restore.sh /var/backups/testpilot/tp-YYYYMMDD-HHMMSS.dump [--yes]
# Stops TestPilot, REPLACES the database (and baselines, if that backup has them), starts TestPilot again.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
DUMP=${1:-}; [ -f "$DUMP" ] || { echo "usage: restore.sh <backup .dump file> [--yes]"; ls -1t "$BACKUPS"/tp-*.dump 2>/dev/null | head -5; exit 1; }
pg_restore --list "$DUMP" >/dev/null || { echo "that file is not a readable backup" >&2; exit 1; }
if [ "${2:-}" != --yes ]; then read -r -p "This REPLACES all current TestPilot data with $DUMP. Type RESTORE to continue: " a; [ "$a" = RESTORE ] || exit 1; fi
URL=$(envget DATABASE_URL)
SYSTEMD=1; [ "${TP_SETUP_NO_SYSTEMD:-}" = 1 ] && SYSTEMD=0
[ "$SYSTEMD" = 1 ] && systemctl stop testpilot.service
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --dbname="$URL" "$DUMP"
TAR="${DUMP%.dump}.baselines.tar.gz"
if [ -f "$TAR" ]; then rm -rf "$DATA/output/baselines.old"; [ -d "$DATA/output/baselines" ] && mv "$DATA/output/baselines" "$DATA/output/baselines.old"
  tar -C "$DATA/output" -xzf "$TAR"; chown -R testpilot:testpilot "$DATA/output/baselines" 2>/dev/null || true; rm -rf "$DATA/output/baselines.old"; fi
[ "$SYSTEMD" = 1 ] && systemctl start testpilot.service
echo "restored $DUMP"
