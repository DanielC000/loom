#!/bin/sh
# Usage: sh judge/runs/d1f7da42/leg.sh <40-hex commit> <leg> [args]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | filtered | xtask | mutants <id>... (m6661-m6672)
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder it made. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="d1f7da42-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card d1f7da42, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
# A red proof lays the files of an OLDER commit ($1) over the tree, so the new test runs against the code it was written to catch.
overlay() {
  _sha=$1
  shift
  git archive "$_sha" "$@" | $SSH "D=\$HOME/loom-judge/$NAME; tar -x -C \"\$D\""
}
case "$LEG" in
  redproof-cycle) OLD=$1; overlay "$OLD" crates/loom/src/spawn/run_end.rs crates/loom/src/start.rs crates/loom/src/start/tests.rs ;;
  redproof-socket) OLD=$1; overlay "$OLD" crates/loom-gateway/src/fleet.rs crates/loom-gateway/src/listener/mod.rs crates/loom/src/fleet_signals.rs ;;
esac
case "$LEG" in
  redproof-cycle) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom --test boot_order the_parts_start_build_makes' ;;
  redproof-socket) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom --test boot_order a_fleet_socket_connected' ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  filtered) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom-gateway --lib session_feed && LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom-gateway --lib fleet:: &&LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom --test fleet_signals --test boot_order && LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --locked -j 4 -p loom --lib the_boot_built_context' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutants) CMD="timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/d1f7da42/mutants.json $*" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
echo "COMMAND: $CMD"
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/d1f7da42-tmp; export TMPDIR=\$HOME/loom-judge/d1f7da42-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/d1f7da42-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
