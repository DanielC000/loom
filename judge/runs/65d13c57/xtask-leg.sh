#!/usr/bin/env bash
# Runs on the judge box inside the tree extracted by box-cargo-leg.sh: a git work tree over the archive, then `cargo xtask check`.
set -u
export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo
export PATH=$CARGO_HOME/bin:$PATH
git init -q && git add -A 2>/dev/null
cargo xtask check
echo "XTASK_RC=$?"
