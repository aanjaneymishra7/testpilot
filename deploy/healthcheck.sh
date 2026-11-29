#!/usr/bin/env bash
# Every 5 minutes (testpilot-health.timer). Emails TP_OPS_EMAIL when a check fails twice in a row, and once when it recovers.
# Checks: the app answers /readyz (database reachable); disk under 85%; last backup under 26 hours old.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
STATE="$BACKUPS/.health"; install -d -m 0700 "$BACKUPS"; touch "$STATE"
APP=${TP_HEALTH_URL:-http://127.0.0.1:$(envget PORT | grep -E '^[0-9]+$' || echo 4000)}
problems=()
curl -fsS --max-time 10 "$APP/readyz" >/dev/null 2>&1 || problems+=("TestPilot is not answering ($APP/readyz). See: journalctl -u testpilot -n 50")
use=$(df -P "$DATA" | awk 'NR==2 {gsub("%","",$5); print $5}'); [ "${use:-0}" -lt "${TP_DISK_ALERT_PCT:-85}" ] || problems+=("Disk is ${use}% full on $DATA")
last=$(cat "$BACKUPS/.last-ok" 2>/dev/null || cat "$BACKUPS/.installed" 2>/dev/null || echo 0); age=$(( $(date -u +%s) - last ))   # .installed: grace period before the first nightly backup
[ "$age" -lt $((26 * 3600)) ] || problems+=("No successful backup for $((age / 3600)) hours")
# state: "<consecutive failures> <alerted 0|1>"
read -r fails alerted _ < "$STATE" 2>/dev/null || true; fails=${fails:-0}; alerted=${alerted:-0}
if [ ${#problems[@]} -gt 0 ]; then
  fails=$((fails + 1))
  if [ "$fails" -ge 2 ] && [ "$alerted" = 0 ]; then notify "Problem on $(hostname)" "$(printf '%s\n' "${problems[@]}")"; alerted=1; fi
  printf '%s\n' "${problems[@]}" >&2
else
  [ "$alerted" = 1 ] && notify "Recovered on $(hostname)" "All TestPilot checks pass again."
  fails=0; alerted=0
fi
echo "$fails $alerted" > "$STATE"
[ ${#problems[@]} -eq 0 ]
