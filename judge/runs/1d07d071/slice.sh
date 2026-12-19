#!/bin/sh
# Run by leg.sh's `slice` leg inside the uploaded tree on the box: builds the Rust binary IN the tree (an out-of-tree target dir reads /api/version 0.0.0)
# and the TS reference, then compares them over the slice fixture.
set -e
cargo build --locked -j 4 -p loom
pnpm install --frozen-lockfile
pnpm --filter @loom/shared build
pnpm --filter @loom/daemon build
node judge/tools/slice-compare.mjs --candidate "[\"$PWD/target/debug/loom\"]"
