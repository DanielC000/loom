#!/bin/sh
# Usage: sh judge/runs/fdda7d4c/leg.sh <40-hex commit> <leg> [args]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | store | contract | mutants <id>... | slice
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="fdda7d4c-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card fdda7d4c, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  store) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-store --lib --locked -j 4 --no-fail-fast' ;;
  contract) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-contract --lib --locked -j 4 --no-fail-fast edge_state:: task_write::' ;;
  mutants) CMD="timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/fdda7d4c/mutants.json $*" ;;
  slice) CMD='nice -n 10 sh judge/runs/fdda7d4c/slice.sh' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
echo "COMMAND: $CMD"
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/fdda7d4c-tmp; export TMPDIR=\$HOME/loom-judge/fdda7d4c-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/fdda7d4c-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
