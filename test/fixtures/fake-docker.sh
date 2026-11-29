#!/usr/bin/env bash
# Stand-in for "docker run ... image": runs the REAL worker entry point (src/worker/runOne.ts) without a container,
# so the host <-> worker stdio protocol can be tested where Docker isn't available. Output goes where "-v" points.
if [ "$1" = "kill" ]; then pkill -f -- "--tp-name=$2" ; exit 0; fi
out=""; name=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-v" ]; then out="${a%%:*}"; fi
  if [ "$prev" = "--name" ]; then name="$a"; fi
  prev="$a"
done
cd "$(dirname "$0")/../.."
exec env TP_WORKER_OUT="$(dirname "$out")" node --import tsx src/worker/runOne.ts --tp-name="$name"
