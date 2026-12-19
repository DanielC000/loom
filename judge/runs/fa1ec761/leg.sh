#!/bin/sh
# Usage: sh judge/runs/fa1ec761/leg.sh <40-hex commit> <leg> [mutant id ...]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | mutants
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
NAME="fa1ec761-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card fa1ec761, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutants) CMD="for f in crates/loom-engine/src/deny_rules.rs crates/loom-engine/src/disallow.rs crates/loom-engine/src/env.rs crates/loom-engine/src/env_warnings.rs crates/loom-engine/src/fspath.rs crates/loom-engine/src/claude_config.rs crates/loom-engine/src/permission_rules.rs crates/loom-engine/src/loom_home_registry.rs crates/loom/src/spawn_env.rs; do tr -d '\\r' < \$f > \$f.lf && mv \$f.lf \$f; done; LOOM_TEST_NO_SKIP=1 timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/fa1ec761/mutants.json $*" ;;
  mutants-r1) CMD="for f in crates/loom-engine/src/deny_rules.rs crates/loom-engine/src/env.rs crates/loom-engine/src/fspath.rs crates/loom-engine/src/claude_config.rs crates/loom-engine/src/permission_rules.rs crates/loom/src/spawn_env.rs; do tr -d '\\r' < \$f > \$f.lf && mv \$f.lf \$f; done; LOOM_TEST_NO_SKIP=1 timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/fa1ec761/mutants-r1.json $*" ;;
  mutants-r2) CMD="for f in crates/loom-engine/src/fspath.rs; do tr -d '\\r' < \$f > \$f.lf && mv \$f.lf \$f; done; LOOM_TEST_NO_SKIP=1 timeout 3000 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/fa1ec761/mutants-r2.json $*" ;;
  mutants-loom) CMD="for f in crates/loom-engine/src/env.rs crates/loom-engine/src/env_warnings.rs; do tr -d '\\r' < \$f > \$f.lf && mv \$f.lf \$f; done; LOOM_TEST_NO_SKIP=1 timeout 1500 nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/fa1ec761/mutants-loom.json $*" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
echo "COMMAND: $CMD"
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/fa1ec761-tmp; export TMPDIR=\$HOME/loom-judge/fa1ec761-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/fa1ec761-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
