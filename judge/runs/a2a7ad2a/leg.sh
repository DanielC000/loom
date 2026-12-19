#!/bin/sh
# Usage: sh judge/runs/a2a7ad2a/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test-loom | test-store | test-gateway | xtask | control | mutant-<crate>-<name> | clean, where <crate> is store | loom | gw (which targeted tests run) or
# clippy (the clippy leg runs instead and must go RED) and <name> is a patch under judge/runs/a2a7ad2a/mutants/. The patch is applied to the fresh extract, so each mutant is the COMMITTED patch.
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` (read with `git show rust-port:judge/ci/box-cargo-leg.sh`, never committed here) under ~/loom-judge, and runs ONE
# leg through that script: it extracts with `tar -x -m` (fresh mtimes), refuses below 40 GB free disk or the RAM floor, runs at nice 10 with its own CARGO_TARGET_DIR (mutant legs a second one), and prints
# the DISK-FREE-KB reading first. The leg's checkout and archive are removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="a2a7ad2a-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/a2a7ad2a-target" "$HOME/loom-judge/a2a7ad2a-mutant-target" "$HOME/loom-judge/a2a7ad2a-tmp" "$HOME/loom-judge/a2a7ad2a-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card a2a7ad2a, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/a2a7ad2a-box-cargo-leg.sh"
T_LOOM='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: real_home:: stopping:: shutdown_marker:: backup::'
T_LOOM_IT='LOOM_TEST_NO_SKIP=1 cargo test -p loom --test boot_order --locked -j 4 --no-fail-fast -- a_permanent_delete'
T_STORE='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --lib --locked -j 4 --no-fail-fast -- backup:: home_job::'
T_GW='LOOM_TEST_NO_SKIP=1 cargo test -p loom-gateway --lib --locked -j 4 --no-fail-fast -- project_routes::'
T_CLIPPY='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD="$T_CLIPPY" ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  resume-halted) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- resume::tests::recycle_settle::halted::hand_back::' ;;
  test-store) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --locked -j 4 --no-fail-fast' ;;
  test-gateway) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-gateway --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask ci' ;;
  control) CMD="$T_STORE && $T_GW && $T_LOOM && $T_LOOM_IT" ;;
  mutant-*) W=${LEG#mutant-}; C=${W%%-*}; P=${W#*-}
    case "$C" in store) T=$T_STORE ;; loom) T="$T_LOOM && $T_LOOM_IT" ;; gw) T=$T_GW ;; clippy) T=$T_CLIPPY ;; *) echo "unknown mutant crate $C"; exit 2 ;; esac
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < judge/runs/a2a7ad2a/mutants/$P.patch | patch -p1 --no-backup-if-mismatch && $T" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
TGT=a2a7ad2a-target
case "$LEG" in mutant-*) TGT=a2a7ad2a-mutant-target ;; esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/a2a7ad2a-tmp; export TMPDIR=\$HOME/loom-judge/a2a7ad2a-tmp; bash \$HOME/loom-judge/a2a7ad2a-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/$TGT -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/a2a7ad2a-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
