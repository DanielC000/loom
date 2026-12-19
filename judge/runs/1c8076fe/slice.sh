#!/bin/sh
# Run by leg.sh's `slice` leg inside the uploaded tree on the box: builds the Rust binary and the TS reference, then compares them over the slice fixture.
set -e
cargo build --locked -j 4 -p loom
pnpm install --frozen-lockfile
pnpm --filter @loom/shared build
pnpm --filter @loom/daemon build
node judge/tools/slice-compare.mjs --candidate "[\"$PWD/target/debug/loom\"]"
