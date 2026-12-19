#!/bin/sh
# Usage: sh judge/runs/0cce76a6/leg.sh <40-hex commit> <leg> [mutant ids]   (run it through judge/tools/gated-run.mjs --remote judgebox, one leg at a time)
# Legs: check | fmt | clippy | test | xtask | scenarios | clippy-private-latch (a seeded main.rs mutant, killed when clippy fails) | single <test filter> | mutants <id>...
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
NAME="0cce76a6-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 0cce76a6, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  check) CMD='nice -n 10 cargo check --workspace --all-targets --locked -j 4' ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  clippy-private-latch) CMD="sed -i 's|ResumeRecoverer::new((\*control).clone(), orchestration.pause_control())|ResumeRecoverer::new((*control).clone(), Arc::new(loom_gateway::PauseLatch::new()))|' crates/loom/src/main.rs && grep -c 'loom_gateway::PauseLatch::new' crates/loom/src/main.rs && nice -n 10 cargo clippy -p loom --bin loom --locked -j 4 -- -D warnings" ;;
  single) CMD="nice -n 10 cargo test -p loom --lib --locked -j 4 -- $*" ;;
  mutants) CMD="nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/0cce76a6/mutants.json $*" ;;
  scenarios) CMD='nice -n 10 cargo build --locked -j 4 -p loom && nice -n 10 pnpm install --frozen-lockfile && JUDGE_DAEMON_CMD="$PWD/target/debug/loom" JUDGE_TARGET=rust nice -n 10 node judge/run.mjs --filter db-scheduler-,pty-fired-schedule,pty-schedule-prompt' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/0cce76a6-tmp; export TMPDIR=\$HOME/loom-judge/0cce76a6-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/0cce76a6-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
