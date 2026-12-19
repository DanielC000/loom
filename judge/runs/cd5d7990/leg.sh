#!/bin/sh
# Usage: sh judge/runs/cd5d7990/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox, see batch.sh)
# Legs: fmt | clippy | build-loom | test-loom | test-loom-lib | test-loom-it (the two halves of test-loom, for a loaded box) | test-loom-boot | xtask | mutant-<name> | clean, where <name> is a patch under judge/runs/cd5d7990/mutants/ (applied to the fresh
# extract, so each mutant is the COMMITTED patch) and the mutant leg runs the pin tests of the boot, the marker and the secret.
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` (`git show rust-port:judge/ci/box-cargo-leg.sh`, never committed here) under ~/loom-judge and runs ONE leg through
# that script: `tar -x -m` extraction (fresh mtimes), the 40 GB disk and RAM floors, nice 10, its own CARGO_TARGET_DIR (mutants a second one), the DISK-FREE-KB reading first.
# The leg's checkout and archive are removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="cd5d7990-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/cd5d7990-target" "$HOME/loom-judge/cd5d7990-mutant-target" "$HOME/loom-judge/cd5d7990-tmp" "$HOME/loom-judge/cd5d7990-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card cd5d7990, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/cd5d7990-box-cargo-leg.sh"
T_PIN='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: shutdown_marker::'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  build-loom) CMD='cargo test -p loom --no-run --locked -j 4' ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  test-loom-lib) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast' ;;
  test-loom-lib1) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- resume::' ;;
  test-loom-lib1a) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- resume::tests::recycle_settle::' ;;
  test-loom-lib1b) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- resume:: --skip resume::tests::recycle_settle::' ;;
  test-loom-lib2)CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- spawn:: rate_limit:: recover::' ;;
  test-loom-lib3) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --skip resume:: --skip spawn:: --skip rate_limit:: --skip recover::' ;;
  test-loom-it) CMD="LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast --test '*'" ;;
  test-loom-boot) CMD="$T_PIN" ;;
  xtask-check) CMD='git init -q . && git add -A 2>/dev/null && cargo --locked xtask check' ;;
  xtask) CMD='git init -q . && git add -A 2>/dev/null && cargo --locked xtask ci' ;;
  mutant-*) P=${LEG#mutant-}
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < judge/runs/cd5d7990/mutants/$P.patch | patch -p1 --no-backup-if-mismatch && $T_PIN" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
TGT=cd5d7990-target
case "$LEG" in mutant-*) TGT=cd5d7990-mutant-target ;; esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/cd5d7990-tmp; export TMPDIR=\$HOME/loom-judge/cd5d7990-tmp; bash \$HOME/loom-judge/cd5d7990-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/$TGT -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/cd5d7990-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
