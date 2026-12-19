#!/bin/sh
# Usage: sh judge/runs/d2651e9e/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox, one leg per call)
# Legs: fmt | clippy | xtask | usage | rate-limit | pin | wake-sched | resume | test-loom | mutant-<name> | control-<name> | clean, where <name> is a patch under
# judge/runs/d2651e9e/mutants/ (applied to the fresh extract, so each mutant is the COMMITTED patch; `control-` runs the same tests, it only names the RED control).
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` under ~/loom-judge and runs ONE leg through that script: fresh `tar -x -m` extract, the 40 GB disk and
# RAM floors, nice 10, one target (d2651e9e-target). The leg's checkout and archive are removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=20 -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="d2651e9e-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/d2651e9e-target" "$HOME/loom-judge/d2651e9e-tmp" "$HOME/loom-judge/d2651e9e-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card d2651e9e, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
# judge/runs holds every card's logs and is most of the repository, so only the xtask leg (which checks the whole tree) takes it; the mutant patches ride in a second small archive.
if [ "$LEG" = xtask ]; then
  git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
else
  git archive "$SHA" -- . ':(exclude)judge/runs' | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
fi
MD='$HOME/loom-judge/d2651e9e-tmp/'"$NAME"'-mut/judge/runs/d2651e9e/mutants'
git archive "$SHA" judge/runs/d2651e9e/mutants | $SSH "set -e; mkdir -p \$HOME/loom-judge/d2651e9e-tmp/$NAME-mut && tar -x -C \$HOME/loom-judge/d2651e9e-tmp/$NAME-mut"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/d2651e9e-box-cargo-leg.sh"
LOOM='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast --'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  usage) CMD="$LOOM usage::" ;;
  rate-limit) CMD="$LOOM rate_limit::" ;;
  pin) CMD="$LOOM boot::pin_tests::" ;;
  wake-sched) CMD="$LOOM wake:: scheduler:: orchestration::" ;;
  resume) CMD="$LOOM resume::" ;;
  test-lib) CMD='LOOM_TEST_NO_SKIP=1 timeout 560 cargo test -p loom --lib --locked -j 4 --no-fail-fast' ;;
  test-targets) CMD="LOOM_TEST_NO_SKIP=1 timeout 560 cargo test -p loom --bins --test '*' --locked -j 4 --no-fail-fast" ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 timeout 1500 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  mutant-* | control-*) P=${LEG#*-}
    case "$P" in
      m8766-*) T="$LOOM usage::tests::" ;;
      red-*) T="$LOOM usage::tests:: boot::pin_tests::usage_gate::" ;;
      *) T="$LOOM boot::pin_tests::usage_gate::" ;;
    esac
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < $MD/$P.patch | patch -p1 --no-backup-if-mismatch && $T" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/d2651e9e-tmp; export TMPDIR=\$HOME/loom-judge/d2651e9e-tmp; bash \$HOME/loom-judge/d2651e9e-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/d2651e9e-target -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/d2651e9e-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" \"\$HOME/loom-judge/d2651e9e-tmp/$NAME-mut\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
