#!/bin/sh
# Usage: sh judge/runs/579bb935/leg.sh <40-hex commit> <leg> [args]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | filtered <test filter>... | mutants <id>... (m6808-m6817) | scen-rust <scenario ids, comma separated> | scen-ts <ids>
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
NAME="579bb935-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 579bb935, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  check) CMD='nice -n 10 cargo check --workspace --all-targets --locked -j 4' ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  filtered) CMD="LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom -p loom-gateway --locked -j 4 --no-fail-fast -- $*" ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutants) CMD="timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/579bb935/mutants.json $*" ;;
  mutants-h) CMD="timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/579bb935/mutants-hardening.json $*" ;;
  mutants-f) CMD="timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/579bb935/mutants-fix.json $*" ;;
  scen-rust) CMD="nice -n 10 cargo build --locked -j 4 -p loom && pnpm install --frozen-lockfile && JUDGE_TARGET=rust JUDGE_DAEMON_CMD=\"\$PWD/target/debug/loom\" nice -n 10 node judge/run.mjs --scenario-id $1" ;;
  scen-ts) CMD="pnpm install --frozen-lockfile && pnpm --filter @loom/shared build && pnpm --filter @loom/daemon build && nice -n 10 node judge/run.mjs --scenario-id $1" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
echo "COMMAND: $CMD"
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/579bb935-tmp; export TMPDIR=\$HOME/loom-judge/579bb935-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/579bb935-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
