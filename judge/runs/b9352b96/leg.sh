#!/bin/sh
# Usage: sh judge/runs/b9352b96/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test-session | test-store | test-loom | test-loom-full | xtask | mutant-<crate>-<name> | clean, where <crate> is session | store | loomrl | loomrc (which targeted tests run: the whole of loom-session, the session_limits and session_lifecycle tests of loom-store, rate_limit:: and resume::tests::recycle:: of loom)
# and <name> is a patch under judge/runs/b9352b96/mutants/. The patch is applied to the fresh extract, so each mutant is the COMMITTED patch.
# Uploads `git archive <commit>` and the commit's own judge/ci/box-cargo-leg.sh under ~/loom-judge and runs ONE leg through that script: it extracts with `tar -x -m`
# (fresh mtimes), refuses below 40 GB free disk or the RAM floor, runs at nice 10 with its own CARGO_TARGET_DIR (mutant legs a second one), and prints the DISK-FREE-KB
# reading first. The leg's checkout and archive are removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="b9352b96-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/b9352b96-target" "$HOME/loom-judge/b9352b96-mutant-target" "$HOME/loom-judge/b9352b96-tmp" "$HOME/loom-judge/b9352b96-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card b9352b96, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
git show "$SHA:judge/ci/box-cargo-leg.sh" | $SSH "cat > \$HOME/loom-judge/b9352b96-box-cargo-leg.sh"
T_SESSION='LOOM_TEST_NO_SKIP=1 cargo test -p loom-session --locked -j 4 --no-fail-fast'
T_STORE='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --lib --locked -j 4 --no-fail-fast -- session_limits:: session_lifecycle::'
T_LOOM='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- rate_limit:: resume:: start:: recycle:: spawn::kickoff'
T_LOOM_RL='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- rate_limit::'
T_LOOM_RC='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- resume::tests::recycle::'
T_CLIPPY='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD="$T_CLIPPY" ;;
  test-session) CMD="$T_SESSION" ;;
  test-store) CMD="$T_STORE" ;;
  test-loom) CMD="$T_LOOM" ;;
  test-loom-full) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  mutant-*) W=${LEG#mutant-}; C=${W%%-*}; P=${W#*-}
    case "$C" in session) T=$T_SESSION ;; store) T=$T_STORE ;; loomrl) T=$T_LOOM_RL ;; loomrc) T=$T_LOOM_RC ;; *) echo "unknown mutant crate $C"; exit 2 ;; esac
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < judge/runs/b9352b96/mutants/$P.patch | patch -p1 --no-backup-if-mismatch && $T" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
TGT=b9352b96-target
case "$LEG" in mutant-*) TGT=b9352b96-mutant-target ;; esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/b9352b96-tmp; export TMPDIR=\$HOME/loom-judge/b9352b96-tmp; bash \$HOME/loom-judge/b9352b96-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/$TGT -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/b9352b96-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
