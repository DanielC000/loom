#!/bin/sh
# Usage: sh judge/runs/2b280a30/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | presets | mutants | slice | compare | compare-red-trim | compare-red-position (the last two build the Rust side from a mutated tree: the differential must FAIL)
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="2b280a30-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 2b280a30, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  presets) CMD='nice -n 10 cargo test -p loom-store -p loom-contract --locked -j 4 --no-fail-fast -- presets preset' ;;
  mutants) CMD='nice -n 10 node judge/tools/store-presets-mutate.mjs all' ;;
  compare) CMD='nice -n 10 cargo build --locked -j 4 -p loom-store --example presets && nice -n 10 pnpm install --frozen-lockfile && nice -n 10 pnpm --filter @loom/shared build && nice -n 10 pnpm --filter @loom/daemon build && nice -n 10 node judge/tools/store-presets-compare.mjs' ;;
  compare-red-trim) CMD='node judge/tools/store-presets-mutate.mjs dedupe-without-trim --apply && nice -n 10 cargo build --locked -j 4 -p loom-store --example presets && nice -n 10 pnpm install --frozen-lockfile && nice -n 10 pnpm --filter @loom/shared build && nice -n 10 pnpm --filter @loom/daemon build && nice -n 10 node judge/tools/store-presets-compare.mjs' ;;
  compare-red-position) CMD='node judge/tools/store-presets-mutate.mjs preset-position-is-the-count-not-max-plus-one --apply && nice -n 10 cargo build --locked -j 4 -p loom-store --example presets && nice -n 10 pnpm install --frozen-lockfile && nice -n 10 pnpm --filter @loom/shared build && nice -n 10 pnpm --filter @loom/daemon build && nice -n 10 node judge/tools/store-presets-compare.mjs' ;;
  slice) CMD='nice -n 10 sh judge/runs/2b280a30/slice.sh' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/2b280a30-tmp; export TMPDIR=\$HOME/loom-judge/2b280a30-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/2b280a30-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
