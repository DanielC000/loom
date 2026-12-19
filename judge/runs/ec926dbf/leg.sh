#!/bin/sh
# Usage: sh judge/runs/ec926dbf/leg.sh <40-hex commit> <leg> [args...]   (run it through judge/tools/gated-run.mjs --remote judgebox <log> -- sh ...)
# Legs: check | fmt | clippy | test | testf <cargo test filter...> | xtask | mutant <patch file under judge/runs/ec926dbf/mutants> <test that must fail> <cargo test filter>
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
# `mutant` runs mutant-run.sh in the uploaded tree: exit 0 and `MUTANT <patch> killed by <test>` only when that named test FAILED in the log.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="ec926dbf-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card ec926dbf, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  check) CMD='nice -n 10 cargo check --locked --workspace -j 4' ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  testf) CMD="nice -n 10 cargo test --locked -p loom -j 4 --no-fail-fast -- $*" ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutant)
    case "$1$2$3" in *[!A-Za-z0-9._-]*) echo "bad mutant argument"; exit 2 ;; esac
    CMD="sh judge/runs/ec926dbf/mutant-run.sh $1 $2 $3" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/ec926dbf-tmp; export TMPDIR=\$HOME/loom-judge/ec926dbf-tmp LOOM_TEST_NO_SKIP=1; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/ec926dbf-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
