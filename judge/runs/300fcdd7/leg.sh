#!/bin/sh
# Usage: sh judge/runs/300fcdd7/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test-loom | test-store | test-gateway | test-rest | xtask | control | mutant-<name> | clean, where <name> is a patch under judge/runs/300fcdd7/mutants/; the
# patch is applied to the fresh archive, then the targeted tests run, so each mutant is the COMMITTED patch. `clean` removes both build folders.
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout and its own
# CARGO_TARGET_DIR under ~/loom-judge (mutant legs a second one), refuses to start with less than 40 GB free on the home volume (the df line is the log's first output) or with
# MemAvailable under the owner's 4 GiB floor, then removes its own checkout. Every file of the archive is touched first (git archive stamps them all with the
# commit time, so cargo would otherwise reuse a test binary built in an earlier leg's deleted checkout). Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="300fcdd7-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/300fcdd7-target" "$HOME/loom-judge/300fcdd7-mutant-target" "$HOME/loom-judge/300fcdd7-tmp"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 300fcdd7, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
TARGETED='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: real_home:: stopping:: shutdown_marker:: backup::'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  test-store) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-store --locked -j 4 --no-fail-fast' ;;
  test-gateway) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-gateway --locked -j 4 --no-fail-fast' ;;
  test-rest) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --exclude loom --exclude loom-store --exclude loom-gateway --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  control) CMD="$TARGETED" ;;
  mutant-*) P=${LEG#mutant-}; CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < judge/runs/300fcdd7/mutants/$P.patch | patch -p1 --no-backup-if-mismatch && $TARGETED" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
TGT=300fcdd7-target
case "$LEG" in mutant-*) TGT=300fcdd7-mutant-target ;; esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; find . -type f -exec touch {} +; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/300fcdd7-tmp; export TMPDIR=\$HOME/loom-judge/300fcdd7-tmp CARGO_TARGET_DIR=\$HOME/loom-judge/$TGT; df -h \$HOME | tail -1; df -k \$HOME | awk 'NR==2 { print \"DISK-FREE-KB \" \$4; if (\$4 < 41943040) exit 1 }' || { echo 'DISK floor (40 GB) not met'; exit 99; }; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/300fcdd7-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
