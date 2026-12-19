#!/bin/sh
# Usage: sh judge/runs/2ed7a0d0/batch.sh <40-hex commit> <tag> <leg>...   Runs the legs one after another through gated-run --remote judgebox, one log per leg
# at judge/runs/2ed7a0d0/box-<tag>-<leg>.txt. Refuses to start while its own lock file names a live pid, so a second copy can never run beside the first.
set -u
SHA=$1
TAG=$2
shift 2
LOCK="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/2ed7a0d0-batch.pid"
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then
  echo "a batch is already running (pid $(cat "$LOCK")); not starting a second one"
  exit 3
fi
echo $$ > "$LOCK"
trap 'rm -f "$LOCK"' EXIT
for LEG in "$@"; do
  LOG="judge/runs/2ed7a0d0/box-$TAG-$LEG.txt"
  node judge/tools/gated-run.mjs --remote judgebox "$LOG" -- sh judge/runs/2ed7a0d0/leg.sh "$SHA" "$LEG"
  echo "leg $LEG: $(grep -m1 '^EXIT=' "$LOG")"
done
