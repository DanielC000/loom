#!/usr/bin/env bash
# Re-runs one saved production mutant against the current base: applies mutant-patches/<id>.patch on the box (no edit), prints the panic lines.
#   KH=<known_hosts> bash rerun.sh <base 40-hex> <id like m7692> <slug> <package> <test filter...>
set -u
BASE=$1; ID=$2; SLUG=$3; PKG=$4; shift 4
cd "$(git rev-parse --show-toplevel)" || exit 2
LOG=judge/runs/4deac1f1/mutants/$ID-$SLUG-rerun.txt
PATCH="judge/runs/4deac1f1/mutant-patches/$ID.patch" bash judge/runs/4deac1f1/box.sh "$BASE" "m${BASE:0:7}" mutant "$LOG" "$ID.patch" "$PKG" "$@"
grep -n "PATCH-FAILED\|^error\|test result: [FO]" "$LOG" | cut -c1-200 | head -4
grep -n -A3 "panicked at" "$LOG" | cut -c1-230 | head -8
