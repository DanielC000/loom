#!/bin/sh
# Usage: sh judge/runs/7619ce82/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs (round 2 adds mutants-r2 | mutant-m8768-mcp | test-gateway-skills | test-loom-pin): fmt | clippy | xtask | test-skills | test-store | test-gateway | test-mcp | test-loom-lib | test-loom-int | control | mutants-skills | mutant-m8754 | clean
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` under ~/loom-judge and runs ONE leg through that script: it extracts with `tar -x -m` (fresh mtimes),
# refuses below 40 GB free disk or the RAM floor, runs at nice 10 with CARGO_TARGET_DIR=7619ce82-target, and prints the DISK-FREE-KB reading first. The leg's checkout and archive are
# removed afterwards. Nothing outside ~/loom-judge is touched; nothing is pushed. The mutant patches ride in a second small archive and are applied to the fresh extract.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=20 -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="7619ce82-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/7619ce82-target" "$HOME/loom-judge/7619ce82-tmp" "$HOME/loom-judge/7619ce82-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 7619ce82, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
# judge/runs holds every card's logs and is most of the repository, so only the xtask leg (which checks the whole tree) takes it.
if [ "$LEG" = xtask ]; then
  git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
else
  git archive "$SHA" -- . ':(exclude)judge/runs' | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
fi
MD='$HOME/loom-judge/7619ce82-tmp/'"$NAME"'-mut/judge/runs/7619ce82/mutants'
git archive "$SHA" judge/runs/7619ce82/mutants | $SSH "set -e; mkdir -p \$HOME/loom-judge/7619ce82-tmp/$NAME-mut && tar -x -C \$HOME/loom-judge/7619ce82-tmp/$NAME-mut"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/7619ce82-box-cargo-leg.sh"
T_SKILLS='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-skills --lib --locked -j 4 --no-fail-fast -- home_root_tests::'
T_GATEWAY='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-gateway --lib --locked -j 4 --no-fail-fast -- skills_routes::tests::a_skill_write_while_the_home_is_refused'
T_MCP='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-mcp --lib --locked -j 4 --no-fail-fast -- setup_tools::tests::skills::'
T_LOOMS='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot::pin_tests::skills_guard'
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  test-skills) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-skills --locked -j 4 --no-fail-fast' ;;
  test-store) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-store --locked -j 4 --no-fail-fast' ;;
  test-gateway) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-gateway --locked -j 4 --no-fail-fast' ;;
  test-mcp) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-mcp --locked -j 4 --no-fail-fast' ;;
  test-loom-lib) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --test-threads=4' ;;
  test-loom-lib-boot) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 520 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: --test-threads=4' ;;
  test-loom-lib-rest) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 520 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --skip boot:: --test-threads=4' ;;
  test-loom-int) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --locked -j 4 --no-fail-fast $(for f in crates/loom/tests/*.rs; do echo --test $(basename $f .rs); done)' ;;
  control) CMD="$T_SKILLS && $T_GATEWAY && $T_LOOMS" ;;
  mutants-skills) M=$MD
    # One extract, the skills mutants one after another: apply, run the targeted tests, reverse, next. A kill is a non-zero test exit.
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; k=0; s=0; for P in m8752 m8753; do f=\$(ls $M/\$P-*.patch); tr -d '\\r' < \$f | patch -p1 --no-backup-if-mismatch >/dev/null || { echo PATCH-FAILED-\$P; exit 96; }; echo MUTANT-START-\$P; $T_SKILLS; rc=\$?; echo MUTANT-END-\$P rc=\$rc; tr -d '\\r' < \$f | patch -R -p1 --no-backup-if-mismatch >/dev/null || { echo REVERT-FAILED-\$P; exit 95; }; if [ \$rc -ne 0 ]; then k=\$((k+1)); else s=\$((s+1)); echo SURVIVED-\$P; fi; done; echo MUTANTS killed=\$k survived=\$s; [ \$s -eq 0 ] && exit 101 || exit 0" ;;
  mutants-r2) M=$MD
    # Round 2: one extract, m8768 and m8769 one after another, each against the loom-skills tests.
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; k=0; s=0; for P in m8768 m8769; do f=\$(ls $M/\$P-*.patch); tr -d '\\r' < \$f | patch -p1 --no-backup-if-mismatch >/dev/null || { echo PATCH-FAILED-\$P; exit 96; }; echo MUTANT-START-\$P; $T_SKILLS; rc=\$?; echo MUTANT-END-\$P rc=\$rc; tr -d '\\r' < \$f | patch -R -p1 --no-backup-if-mismatch >/dev/null || { echo REVERT-FAILED-\$P; exit 95; }; if [ \$rc -ne 0 ]; then k=\$((k+1)); else s=\$((s+1)); echo SURVIVED-\$P; fi; done; echo MUTANTS killed=\$k survived=\$s; [ \$s -eq 0 ] && exit 101 || exit 0" ;;
  mutant-m8768-mcp) CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < $MD/m8768-write-skill-does-not-ask-the-home-first.patch | patch -p1 --no-backup-if-mismatch && $T_MCP" ;;
  test-gateway-skills) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-gateway --lib --locked -j 4 --no-fail-fast -- skills_routes released_skills_routes' ;;
  test-loom-pin) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot::pin_tests' ;;
  mutant-m8754) CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; tr -d '\\r' < $MD/m8754-the-boots-store-is-not-guarded.patch | patch -p1 --no-backup-if-mismatch && $T_LOOMS" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/7619ce82-tmp; export TMPDIR=\$HOME/loom-judge/7619ce82-tmp; bash \$HOME/loom-judge/7619ce82-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/7619ce82-target -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/7619ce82-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" \"\$HOME/loom-judge/7619ce82-tmp/$NAME-mut\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
