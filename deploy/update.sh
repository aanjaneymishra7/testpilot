#!/usr/bin/env bash
# Install a new TestPilot version (root). Testing only: TP_SETUP_NO_SYSTEMD=1, TP_SETUP_RESTART=<command>, TP_SETUP_DOCKERFILE=<file>. From the NEW version's unpacked folder:
#   sudo ./deploy/update.sh
# 1) backs up the database, 2) installs the new code next to the old one, 3) rebuilds the test-run image,
# 4) restarts and waits for /readyz. If the new version doesn't come up within 2 minutes, the old code is put back.
# Database changes (migrations) only ever add things; if you need the old data back too: deploy/restore.sh.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; APP=/opt/testpilot
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
[ -f "$SRC/src/platform/main.ts" ] || { echo "run this from the new, unpacked TestPilot folder" >&2; exit 1; }
[ "$SRC" != "$APP" ] || { echo "run it from the NEW version's folder, not from $APP" >&2; exit 1; }
[ -d "$APP" ] || { echo "TestPilot isn't installed yet: run deploy/setup.sh" >&2; exit 1; }
SYSTEMD=1; [ "${TP_SETUP_NO_SYSTEMD:-}" = 1 ] && SYSTEMD=0
PORT=$(envget PORT); PORT=${PORT:-4000}
restart() { if [ "$SYSTEMD" = 1 ]; then systemctl daemon-reload; systemctl restart testpilot.service; elif [ -n "${TP_SETUP_RESTART:-}" ]; then bash -c "$TP_SETUP_RESTART"; fi; }   # TP_SETUP_RESTART: testing only
ready() { for _ in $(seq 1 60); do curl -fsS --max-time 5 "http://127.0.0.1:$PORT/readyz" >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }

echo "==> Backing up first"; "$APP/deploy/backup.sh"
echo "==> Preparing the new version"
rm -rf "$APP.new"; mkdir -p "$APP.new"
rsync -a --exclude node_modules --exclude output --exclude .pg --exclude .dev-secret-key --exclude .engines-verified.json --exclude .shots --exclude .git "$SRC/" "$APP.new/"
(cd "$APP.new" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
chown -R root:root "$APP.new"; chmod -R go-w "$APP.new"
IMG=$(envget TP_WORKER_IMAGE); IMG=${IMG:-testpilot-worker:current}
(cd "$APP.new" && docker build -q -f "${TP_SETUP_DOCKERFILE:-infra/Dockerfile}" -t "$IMG.next" . >/dev/null)
echo "==> Switching over"
docker image inspect "$IMG" >/dev/null 2>&1 && docker tag "$IMG" "$IMG.prev"
docker tag "$IMG.next" "$IMG"
rm -rf "$APP.prev"; mv "$APP" "$APP.prev"; mv "$APP.new" "$APP"
for u in "$APP"/deploy/systemd/*; do install -m 0644 "$u" "/etc/systemd/system/$(basename "$u")"; done
sed -i "s|__NODE__|$(command -v node)|" /etc/systemd/system/testpilot.service
restart
if ready; then echo "==> Updated. The previous version is kept in $APP.prev"; exit 0; fi
echo "==> The new version did not start: putting the previous one back" >&2
rm -rf "$APP.failed"; mv "$APP" "$APP.failed"; mv "$APP.prev" "$APP"
docker image inspect "$IMG.prev" >/dev/null 2>&1 && docker tag "$IMG.prev" "$IMG"
restart
ready && echo "Previous version is running again. The failed one is in $APP.failed (journalctl -u testpilot -n 100 shows why)." >&2
notify "Update failed on $(hostname)" "A new version did not start and the previous one was restored. Failed copy: $APP.failed"
exit 1
