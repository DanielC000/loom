#!/bin/sh
# Run by leg.sh's `slice` leg inside the uploaded tree on the box: builds the Rust binary IN-TREE (an out-of-tree CARGO_TARGET_DIR reads /api/version 0.0.0)
# and the TS reference, compares them over the slice fixture, then repeats with ONE candidate row perturbed, which must fail (the control that shows the
# comparison can fail).
set -e
cargo build --locked -j 4 -p loom
pnpm install --frozen-lockfile
pnpm --filter @loom/shared build
pnpm --filter @loom/daemon build
CAND="[\"$PWD/target/debug/loom\"]"
node judge/runs/77a5b637/slice-compare.mjs --candidate "$CAND"
set +e
node judge/runs/77a5b637/slice-compare.mjs --candidate "$CAND" --perturb-body > /dev/null 2>&1
rc=$?
echo "PERTURBED-CONTROL exit=$rc (must be 1)"
[ "$rc" -eq 1 ]
