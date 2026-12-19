#!/usr/bin/env bash
# Run inside a tree by box-cargo-leg.sh (or directly): one workspace test build, then what it compiled and how long it took. Card 9f438792.
set -u
log=$(mktemp -p "$TMPDIR" cost.XXXXXX)
s=$(date +%s)
cargo test --no-run --locked --workspace -j 4 >"$log" 2>&1
rc=$?
e=$(date +%s)
echo "CARGO-RC=$rc"
echo "SECONDS=$((e - s))"
echo "COMPILING-TOTAL=$(grep -cE '^ *Compiling ' "$log")"
echo "COMPILING-WORKSPACE-CRATES=$(grep -E '^ *Compiling ' "$log" | grep -c "($PWD")"
echo "COMPILING-REGISTRY-CRATES=$(grep -E '^ *Compiling ' "$log" | grep -vc "($PWD")"
rm -f "$log"
exit "$rc"
