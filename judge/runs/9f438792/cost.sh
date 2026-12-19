#!/usr/bin/env bash
# Runs on the judge box: `bash cost.sh <run-dir>` where <run-dir> holds src.tar (git archive), box-cargo-leg.sh and cost-inner.sh. Card 9f438792.
# Leg 1: cold target. Leg 2: re-extract through box-cargo-leg.sh (every mtime new), same target. Leg 3: the tree of leg 2 untouched (what a cache hit costs).
set -u
R=${1:?run dir}
mkdir -p "$R/t"
export TMPDIR=$R/t
bash "$R/box-cargo-leg.sh" cold "$R/src.tar" "$R/tree" "$R/target" -- bash "$R/cost-inner.sh"
bash "$R/box-cargo-leg.sh" reextract "$R/src.tar" "$R/tree" "$R/target" -- bash "$R/cost-inner.sh"
export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo CARGO_TARGET_DIR=$R/target PATH=$HOME/loom-judge/tools/cargo/bin:$PATH
cd "$R/tree" && echo "== untouched tree" && bash "$R/cost-inner.sh"
echo "EXIT-all=$?"
