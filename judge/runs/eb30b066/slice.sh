#!/bin/sh
# Usage (inside the uploaded tree on the box): sh judge/runs/eb30b066/slice.sh <198a3e33|ff6a862a|eb30b066>
# Builds the Rust binary and the TS reference, compares them over that card's slice fixture, then repeats with ONE candidate row perturbed, which must
# fail (the control that shows the comparison can fail). The rows under test here are the `1e400` ones, now ordinary rows.
set -e
CARD=$1
case "$CARD" in 198a3e33 | ff6a862a | eb30b066) ;; *) echo "unknown slice $CARD"; exit 2 ;; esac
cargo build --locked -j 4 -p loom
pnpm install --frozen-lockfile
pnpm --filter @loom/shared build
pnpm --filter @loom/daemon build
CAND="[\"$PWD/target/debug/loom\"]"
node judge/runs/$CARD/slice-compare.mjs --candidate "$CAND"
set +e
node judge/runs/$CARD/slice-compare.mjs --candidate "$CAND" --perturb-body > /dev/null 2>&1
rc=$?
echo "PERTURBED-CONTROL exit=$rc (must be 1)"
[ "$rc" -eq 1 ]
