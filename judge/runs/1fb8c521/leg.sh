#!/bin/sh
# Usage: sh judge/runs/1fb8c521/leg.sh <40-hex commit> <leg> [args]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: check | fmt | clippy | test | xtask | slice | red <test name filter> | mutant <name> <test name filter>
# Same shape as judge/runs/1fea9e90/leg.sh. Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with
# TMPDIR outside the checkout, reads MemAvailable first (6815744 kB floor), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="1fb8c521-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 1fb8c521, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
if [ "$LEG" = mutant ]; then
  # leg mutant <name> <test filter>...: the committed patch is applied to the box copy only; the committed tree is never mutated.
  MUT=$1
  shift
  case "$MUT" in *[!a-z0-9-]* | "") echo "bad mutant name"; exit 2 ;; esac
  echo "MUTANT $MUT: judge/runs/1fb8c521/mutants/$MUT.patch applied to the box copy"
  git show "$SHA:judge/runs/1fb8c521/mutants/$MUT.patch" | $SSH "cd \$HOME/loom-judge/$NAME && git apply --ignore-whitespace -" || {
    echo "mutant patch did not apply"
    $SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/1fb8c521-*) rm -rf \"\$D\" ;; esac"
    exit 96
  }
fi
case "$LEG" in
  mutant) CMD="LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-store --locked -j 4 --no-fail-fast -- $*" ;;
  check) CMD='nice -n 10 cargo check --locked --workspace -j 4' ;;
  slice) CMD="nice -n 10 cargo build -j 4 --locked -p loom && nice -n 10 pnpm install --frozen-lockfile --store-dir \$HOME/loom-judge/tools/pnpm-store && nice -n 10 pnpm --filter @loom/shared build && nice -n 10 pnpm --filter @loom/daemon build && nice -n 10 node judge/tools/slice-compare.mjs --candidate \$PWD/target/debug/loom" ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  final) CMD='cargo fmt --all -- --check && nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings && LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-store --locked -j 4 --no-fail-fast' ;;
  fmtpatch) CMD='git init -q . && git add -A && git -c user.name=box -c user.email=box@invalid commit -q -m base && cargo fmt --all && echo PATCH-BEGIN && git --no-pager diff --no-color && echo PATCH-END' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  red) CMD="LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-store --locked -j 4 --no-fail-fast -- $*" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/1fb8c521-tmp; export TMPDIR=\$HOME/loom-judge/1fb8c521-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/1fb8c521-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
