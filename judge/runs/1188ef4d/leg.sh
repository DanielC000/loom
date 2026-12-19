#!/bin/sh
# Usage: sh judge/runs/1188ef4d/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox, one leg per call, each under the 600 s shell cap)
# Legs: fmt | clippy | xtask | red-dropped | green-dropped | red-owed | red-owed-shown | green-owed | resume-settle | resume-rest | recycle | clean
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` under ~/loom-judge and runs ONE leg through that script in the FOREGROUND of this ssh call
# (no background job, no detach): it extracts with fresh mtimes, refuses below the disk and RAM floors, runs at nice 10 with its own CARGO_TARGET_DIR.
# red-*: the committed `old-tests.patch` puts the pre-fix tests back, and the committed mutant patch (a 500 ms delay before the resumability write, or a 100 ms default
# settle timeout) is applied on top. green-*: the same mutant patch against the fixed tests. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="1188ef4d-$LEG-$(echo "$SHA" | cut -c1-12)"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/1188ef4d-target" "$HOME/loom-judge/1188ef4d-tmp" "$HOME/loom-judge/1188ef4d-box-cargo-leg.sh" "$HOME"/loom-judge/1188ef4d-*.tar "$HOME"/loom-judge/1188ef4d-*-tree; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
echo "judgebox run, commit $SHA tree $(git rev-parse "$SHA^{tree}") (card 1188ef4d, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10, foreground)"
git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
git show "$SHA:judge/ci/box-cargo-leg.sh" | $SSH "cat > \$HOME/loom-judge/1188ef4d-box-cargo-leg.sh"
T='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4'
DROPPED=a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done
OWED=every_episode_of_a_reopened_pair_gets_a_fresh_three_refusals_and_no_second_alert
STRIP="sed -i 's/\\r\$//' crates/loom/src/resume.rs crates/loom/src/env.rs crates/loom/src/resume/tests.rs crates/loom/src/resume/tests/recycle_settle.rs crates/loom/src/resume/tests/recycle_settle/halted/owed.rs"
PATCH() { printf '%s' "tr -d '\\r' < judge/runs/1188ef4d/$1.patch | patch -p1 --no-backup-if-mismatch"; }
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  xtask) CMD='git init -q . && git add -A 2>/dev/null && cargo --locked xtask check' ;;
  red-dropped) CMD="$STRIP && $(PATCH old-tests) && $(PATCH delay-resumability-write) && $T $DROPPED" ;;
  green-dropped) CMD="$STRIP && $(PATCH delay-resumability-write) && $T $DROPPED" ;;
  red-owed) CMD="$STRIP && $(PATCH old-tests) && $(PATCH settle-timeout-100ms) && $(PATCH stall-before-reclaim) && $T $OWED" ;;
  red-owed-shown) CMD="$STRIP && $(PATCH old-tests) && $(PATCH show-alerts) && $(PATCH settle-timeout-100ms) && $(PATCH stall-before-reclaim) && $T $OWED" ;;
  green-owed) CMD="$STRIP && $(PATCH settle-timeout-100ms) && $(PATCH stall-before-reclaim) && $T $OWED" ;;
  resume-settle) CMD="$T resume::tests::recycle_settle::" ;;
  resume-rest) CMD="$T resume:: --skip resume::tests::recycle_settle::" ;;
  recycle) CMD="$T recycle::" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/1188ef4d-tmp; env TMPDIR=\$HOME/loom-judge/1188ef4d-tmp bash \$HOME/loom-judge/1188ef4d-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME-tree \$HOME/loom-judge/1188ef4d-target -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/1188ef4d-*) rm -rf \"\$HOME/loom-judge/$NAME-tree\" \"\$HOME/loom-judge/$NAME.tar\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
