#!/bin/sh
# Usage: sh judge/runs/2ed7a0d0/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test-loom | test-store | store-slow | store-rest | loom-resume | loom-settle | loom-two | loom-dropped | loom-dropped-x8 | loom-rest | test-contract | xtask | control | mutant-<name> | clean, where <name> is a patch under judge/runs/2ed7a0d0/mutants/ (the store then the loom crash tests run). The patch is applied to the fresh extract, so each mutant is the COMMITTED patch.
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` (read with `git show "$SHA:judge/ci/box-cargo-leg.sh"`, never committed here) under ~/loom-judge, and runs ONE
# leg through that script: it extracts with `tar -x -m` (fresh mtimes), refuses below 40 GB free disk or the RAM floor, runs at nice 10 with its own CARGO_TARGET_DIR (a mutant leg shares it: every extract has fresh mtimes), and prints
# the DISK-FREE-KB reading first. The leg's checkout and archive are removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="2ed7a0d0-$LEG-$(echo "$SHA" | cut -c1-12)"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/2ed7a0d0-target" "$HOME/loom-judge/2ed7a0d0-mutant-target" "$HOME/loom-judge/2ed7a0d0-tmp" "$HOME/loom-judge/2ed7a0d0-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 2ed7a0d0, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
OUT="\$HOME/loom-judge/$NAME.out"
# A leg longer than the 10-minute shell cap is re-attached, never restarted: the remote run writes its own output file, and a second call with the same commit and leg tails it.
if ! $SSH "[ -e $OUT ]"; then
  git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
  git show "$SHA:judge/ci/box-cargo-leg.sh" | $SSH "cat > \$HOME/loom-judge/2ed7a0d0-box-cargo-leg.sh"
  FRESH=1
fi
T_STORE='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --lib --locked -j 4 --no-fail-fast -- --test-threads=4 crash_recovery:: session_exit::'
T_LOOM='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4 crash_watch:: resume::tests::crash_episode:: resume::tests::kill_in_flight:: resume::tests::kill_all:: resume::tests::stop::'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast -- --test-threads=4' ;;
  test-store) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --locked -j 4 --no-fail-fast -- --test-threads=4' ;;
  store-slow) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --lib --locked -j 4 --no-fail-fast -- --test-threads=4 session_limits::' ;;
  store-rest) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --locked -j 4 --no-fail-fast -- --test-threads=4 --skip session_limits::' ;;
  loom-resume) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4 resume::' ;;
  loom-settle) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4 resume::tests::recycle_settle::' ;;
  loom-two) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=2 a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done every_episode_of_a_reopened_pair_gets_a_fresh_three_refusals_and_no_second_alert a_live_watch_files_nothing_more_once_a_reattempt_has_finished_the_hand_back a_halted_successor_that_dies_before_ready_is_reclaimed_by_the_watch_and_the_predecessor_is_never_stopped' ;;
  loom-dropped) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4 a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done' ;;
  loom-dropped-x8) CMD='f=0; for i in 1 2 3 4 5 6 7 8; do LOOM_TEST_NO_SKIP=1 cargo test -p loom --lib --locked -j 4 -- --test-threads=4 a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done >/dev/null 2>\&1 || f=$((f+1)); done; echo DROPPED-FAILS-OF-8=$f; [ $f = 0 ]' ;;
  loom-rest) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom --locked -j 4 --no-fail-fast -- --test-threads=4 --skip resume::' ;;
  test-contract) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-contract --locked -j 4 --no-fail-fast -- --test-threads=4' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  control) CMD="$T_STORE && $T_LOOM" ;;
  mutant-*) P=${LEG#mutant-}
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < judge/runs/2ed7a0d0/mutants-r2/$P.patch | patch -p1 --no-backup-if-mismatch && $T_STORE && $T_LOOM" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
TGT=2ed7a0d0-target

Q=$(printf '%q' "$CMD")
set +e
if [ "${FRESH:-0}" = 1 ]; then
  $SSH "mkdir -p \$HOME/loom-judge/2ed7a0d0-tmp; setsid nohup env TMPDIR=\$HOME/loom-judge/2ed7a0d0-tmp bash \$HOME/loom-judge/2ed7a0d0-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/$TGT -- bash -c $Q > $OUT 2>&1 < /dev/null & echo \$! > $OUT.pid"
fi
$SSH "tail -n +1 -f --pid=\$(cat $OUT.pid) $OUT"
$SSH "grep -q '^EXIT-$LEG=' $OUT"
RC=$?
if [ "$RC" = 0 ]; then
  RC=$($SSH "sed -n 's/^EXIT-$LEG=//p' $OUT | tail -1")
  $SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/2ed7a0d0-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" $OUT $OUT.pid ;; esac"
fi
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
