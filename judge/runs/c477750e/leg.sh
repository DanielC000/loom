#!/bin/sh
# Usage: sh judge/runs/c477750e/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test-engine | test-loom | xtask | control | mutant-<crate>-<name> | clean, where <crate> is engine | loom (which targeted tests run) and <name> is a patch
# under judge/runs/c477750e/mutants/. The patch is applied to the fresh extract, so each mutant is the COMMITTED patch.
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` under ~/loom-judge and runs ONE leg through that script: it extracts with `tar -x -m` (fresh mtimes),
# refuses below 40 GB free disk or the RAM floor, runs at nice 10 with CARGO_TARGET_DIR=c477750e-target, and prints the DISK-FREE-KB reading first. The leg's checkout and archive are
# removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=20 -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="c477750e-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/c477750e-target" "$HOME/loom-judge/c477750e-tmp" "$HOME/loom-judge/c477750e-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card c477750e, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
# judge/runs holds every card's logs and is most of the repository (a full archive was 3.4 GB), so only the xtask leg (which checks the whole tree) takes it; the mutant patches ride in a second small archive.
if [ "$LEG" = xtask ]; then
  git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
else
  git archive "$SHA" -- . ':(exclude)judge/runs' | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
fi
MD='$HOME/loom-judge/c477750e-tmp/'"$NAME"'-mut/judge/runs/c477750e/mutants'
git archive "$SHA" judge/runs/c477750e/mutants | $SSH "set -e; mkdir -p \$HOME/loom-judge/c477750e-tmp/$NAME-mut && tar -x -C \$HOME/loom-judge/c477750e-tmp/$NAME-mut"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/c477750e-box-cargo-leg.sh"
T_ENGINE='LOOM_TEST_NO_SKIP=1 cargo test -p loom-engine --lib --locked -j 4 --no-fail-fast -- claude_usage::'
T_LOOM='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot::pin_tests::usage_guard rate_limit:: real_home::'
T_LOOMU='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot::pin_tests::usage_guard'
T_LOOMC='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- rate_limit::cap::tests::'
T_LOOMH='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- rate_limit::tests::home_check'
T_LOOMR='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- real_home::tests::'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test-engine) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-engine --locked -j 4 --no-fail-fast' ;;
  test-loom) CMD='LOOM_TEST_NO_SKIP=1 timeout 1500 cargo test -p loom --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  test-loom-lib) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 450 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4; rc=$?; pkill -9 -f c477750e-target/debug/deps/loom-; exit $rc' ;;
  usage-guard-times) CMD='for t in a_human_clear_over_a_swapped_home_tells_the_client_nothing_about_the_home a_record_and_both_clears_while_the_home_led_elsewhere_touch_neither_home_and_work_once_it_is_back the_share_the_usage_check_hands_out_keeps_the_home_locked_until_it_is_dropped a_record_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused; do s=$(date +%s); LOOM_TEST_NO_SKIP=1 timeout 300 cargo test -p loom --lib --locked -j 4 -- --exact boot::pin_tests::usage_guard::$t 2>&1 | grep -E "^test |test result"; echo "SECONDS $(( $(date +%s) - s )) $t"; done' ;;
  merged-engine) CMD=$T_ENGINE ;;
  merged-loom) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: rate_limit:: real_home::' ;;
  merged-boot-order) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --test boot_order --locked -j 4 --no-fail-fast' ;;
  control) CMD="$T_ENGINE && $T_LOOM" ;;
  mutants-loom-a | mutants-loom-b) M=$MD; case "$LEG" in mutants-loom-a) L='m8625 m8626 m8627 m8628 m8629' ;; *) L='m8651 m8652 m8653' ;; esac
    # One extract, the loom mutants one after another: apply, run the targeted tests, reverse (a plain write, so a fresh mtime) so only the patched file rebuilds. A kill is a non-zero test exit.
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; k=0; s=0; for P in $L; do f=\$(ls $M/\$P-*.patch); tr -d '\\r' < \$f | patch -p1 --no-backup-if-mismatch >/dev/null || { echo PATCH-FAILED-\$P; exit 96; }; echo MUTANT-START-\$P; $T_LOOM; rc=\$?; echo MUTANT-END-\$P rc=\$rc; tr -d '\\r' < \$f | patch -R -p1 --no-backup-if-mismatch >/dev/null || { echo REVERT-FAILED-\$P; exit 95; }; if [ \$rc -ne 0 ]; then k=\$((k+1)); else s=\$((s+1)); echo SURVIVED-\$P; fi; done; echo MUTANTS killed=\$k survived=\$s; [ \$s -eq 0 ] && exit 101 || exit 0" ;;
  mutant-*) W=${LEG#mutant-}; C=${W%%-*}; P=${W#*-}
    case "$C" in engine) T=$T_ENGINE ;; loom) T=$T_LOOM ;; loomu) T=$T_LOOMU ;; loomc) T=$T_LOOMC ;; loomh) T=$T_LOOMH ;; loomr) T=$T_LOOMR ;; *) echo "unknown mutant crate $C"; exit 2 ;; esac
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < $MD/$P.patch | patch -p1 --no-backup-if-mismatch && $T" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/c477750e-tmp; export TMPDIR=\$HOME/loom-judge/c477750e-tmp; bash \$HOME/loom-judge/c477750e-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/c477750e-target -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/c477750e-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" \"\$HOME/loom-judge/c477750e-tmp/$NAME-mut\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
