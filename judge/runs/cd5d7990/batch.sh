#!/bin/sh
# Usage: sh judge/runs/cd5d7990/batch.sh <40-hex commit> <tag> <leg>...   Runs the legs one after another through gated-run --remote judgebox, one log per leg
# at judge/runs/cd5d7990/box-<tag>-<leg>.txt (`--min-kb 524288`, JUDGE_WSL_EXE=none). Refuses to start while its own lock file names a live pid.
set -u
SHA=$1
TAG=$2
shift 2
LOCK="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/cd5d7990-batch.pid"
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then
  echo "a batch is already running (pid $(cat "$LOCK")); not starting a second one"
  exit 3
fi
echo $$ > "$LOCK"
trap 'rm -f "$LOCK"' EXIT
export JUDGE_WSL_EXE=none
for LEG in "$@"; do
  LOG="judge/runs/cd5d7990/box-$TAG-$LEG.txt"
  node judge/tools/gated-run.mjs --remote judgebox --min-kb 524288 --wait-s 120 --run-s 570 "$LOG" -- sh judge/runs/cd5d7990/leg.sh "$SHA" "$LEG"
  echo "leg $LEG: $(grep -m1 '^EXIT=' "$LOG")"
done
