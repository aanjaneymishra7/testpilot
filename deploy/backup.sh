#!/usr/bin/env bash
# Daily backup (root, via testpilot-backup.timer): database dump + visual baselines, 14 kept.
# Optional off-server copy: BACKUP_RCLONE_DEST=remote:bucket/folder in /etc/testpilot/env (any rclone remote: S3, R2, B2, Drive…).
# The secret key (TP_SECRET_KEY) is NOT in the backup on purpose: keep it in your password manager.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
KEEP=$(envget BACKUP_KEEP); KEEP=${KEEP:-14}
URL=$(envget DATABASE_URL); [ -n "$URL" ] || { echo "backup: DATABASE_URL not set in $ENVF" >&2; exit 1; }
install -d -m 0700 "$BACKUPS"
STAMP=$(date -u +%Y%m%d-%H%M%S); OUT="$BACKUPS/tp-$STAMP"
ERR=$(mktemp); trap 'rm -f "$ERR"' EXIT
fail() { notify "Backup FAILED" "The nightly backup failed on $(hostname): $1"; echo "backup: $1" >&2; rm -f "$OUT.dump.part" "$OUT.baselines.tar.gz.part"; exit 1; }
umask 077
pg_dump --format=custom --no-owner --no-privileges --dbname="$URL" --file="$OUT.dump.part" 2>"$ERR" || fail "pg_dump: $(head -c 300 "$ERR")"
pg_restore --list "$OUT.dump.part" >/dev/null || fail "the dump can't be read back"
mv "$OUT.dump.part" "$OUT.dump"
if [ -d "$DATA/output/baselines" ]; then
  tar -C "$DATA/output" -czf "$OUT.baselines.tar.gz.part" baselines || fail "could not archive baselines"
  mv "$OUT.baselines.tar.gz.part" "$OUT.baselines.tar.gz"
fi
# keep the newest $KEEP
ls -1t "$BACKUPS"/tp-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do rm -f "$old" "${old%.dump}.baselines.tar.gz"; done
DEST=$(envget BACKUP_RCLONE_DEST)
if [ -n "$DEST" ]; then
  command -v rclone >/dev/null || fail "BACKUP_RCLONE_DEST is set but rclone is not installed (apt install rclone; rclone config)"
  rclone copy "$BACKUPS" "$DEST" --include "tp-$STAMP.*" || fail "copy to $DEST failed"
fi
date -u +%s > "$BACKUPS/.last-ok"
echo "backup ok: $OUT.dump ($(du -h "$OUT.dump" | cut -f1))"
