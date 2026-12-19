#!/bin/sh
# Usage: sh judge/runs/ad2eeae5/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | xtask | test-skills | test-skills-doc | test-gateway | test-mcp | test-loom-lib-boot | test-loom-lib-rest | test-loom-int | mutants | clean
# Uploads `git archive <commit>` and the rust-port `judge/ci/box-cargo-leg.sh` under ~/loom-judge and runs ONE leg through that script: it extracts with `tar -x -m`, refuses below
# 40 GB free disk or the RAM floor, runs at nice 10 with CARGO_TARGET_DIR=ad2eeae5-target, and prints the DISK-FREE-KB reading first. The mutant patches ride in a second small archive.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=20 -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="ad2eeae5-$LEG-$$"
if [ "$LEG" = clean ]; then
  $SSH 'rm -rf "$HOME/loom-judge/ad2eeae5-target" "$HOME/loom-judge/ad2eeae5-tmp" "$HOME/loom-judge/ad2eeae5-box-cargo-leg.sh"; df -h "$HOME" | tail -1; echo EXIT-clean=0'
  exit 0
fi
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card ad2eeae5, leg $LEG, fresh git archive via box-cargo-leg.sh, --locked, nice 10)"
if [ "$LEG" = xtask ]; then
  git archive "$SHA" | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
else
  git archive "$SHA" -- . ':(exclude)judge/runs' | $SSH "set -e; mkdir -p \$HOME/loom-judge && cat > \$HOME/loom-judge/$NAME.tar"
fi
MD='$HOME/loom-judge/ad2eeae5-tmp/'"$NAME"'-mut/judge/runs/ad2eeae5/mutants'
git archive "$SHA" judge/runs/ad2eeae5/mutants | $SSH "set -e; mkdir -p \$HOME/loom-judge/ad2eeae5-tmp/$NAME-mut && tar -x -C \$HOME/loom-judge/ad2eeae5-tmp/$NAME-mut"
git show rust-port:judge/ci/box-cargo-leg.sh | $SSH "cat > \$HOME/loom-judge/ad2eeae5-box-cargo-leg.sh"
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  xtask) CMD='git init -q . && git add -A && cargo --locked xtask check' ;;
  test-skills) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-skills --locked -j 4 --no-fail-fast' ;;
  test-skills-doc) CMD='LOOM_TEST_NO_SKIP=1 cargo test -p loom-skills --doc --locked -j 4 --no-fail-fast -- --nocapture' ;;
  test-gateway) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-gateway --locked -j 4 --no-fail-fast' ;;
  test-mcp) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-mcp --locked -j 4 --no-fail-fast' ;;
  test-loom-lib-boot) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 520 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- boot:: --test-threads=4' ;;
  test-loom-lib-rest) CMD='LOOM_TEST_NO_SKIP=1 timeout -k 5 520 cargo test -p loom --lib --locked -j 4 --no-fail-fast -- --skip boot:: --test-threads=4' ;;
  test-loom-int) CMD='LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom --locked -j 4 --no-fail-fast $(for f in crates/loom/tests/*.rs; do echo --test $(basename $f .rs); done)' ;;
  mutants)
    # One extract: m8811 against the doctests, then m8812 against the lib tests. Each is applied, run, reversed. A kill is a non-zero test exit.
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; k=0; s=0; for P in m8811 m8812; do f=\$(ls $MD/\$P-*.patch); case \$P in m8811) T='--doc';; *) T='--lib';; esac; tr -d '\\r' < \$f | patch -p1 --no-backup-if-mismatch >/dev/null || { echo PATCH-FAILED-\$P; exit 96; }; echo MUTANT-START-\$P; LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-skills \$T --locked -j 4 --no-fail-fast; rc=\$?; echo MUTANT-END-\$P rc=\$rc; tr -d '\\r' < \$f | patch -R -p1 --no-backup-if-mismatch >/dev/null || { echo REVERT-FAILED-\$P; exit 95; }; if [ \$rc -ne 0 ]; then k=\$((k+1)); else s=\$((s+1)); echo SURVIVED-\$P; fi; done; echo MUTANTS killed=\$k survived=\$s; [ \$s -eq 0 ] && exit 101 || exit 0" ;;
  mutants-r2)
    # Round 2: the unmutated doctests first (the control), then m8819, m8820 and m8821 one after another against the doctests, each applied and reversed.
    CMD="find crates -name '*.rs' | xargs sed -i 's/\\r\$//'; echo CONTROL-START; LOOM_TEST_NO_SKIP=1 cargo test -p loom-skills --doc --locked -j 4 --no-fail-fast; crc=\$?; echo CONTROL-END rc=\$crc; [ \$crc -eq 0 ] || exit 94; k=0; s=0; for P in m8819 m8820 m8821; do f=\$(ls $MD/\$P-*.patch); tr -d '\\r' < \$f | patch -p1 --no-backup-if-mismatch >/dev/null || { echo PATCH-FAILED-\$P; exit 96; }; echo MUTANT-START-\$P; LOOM_TEST_NO_SKIP=1 timeout 480 cargo test -p loom-skills --doc --locked -j 4 --no-fail-fast; rc=\$?; echo MUTANT-END-\$P rc=\$rc; tr -d '\\r' < \$f | patch -R -p1 --no-backup-if-mismatch >/dev/null || { echo REVERT-FAILED-\$P; exit 95; }; if [ \$rc -ne 0 ]; then k=\$((k+1)); else s=\$((s+1)); echo SURVIVED-\$P; fi; done; echo MUTANTS killed=\$k survived=\$s; [ \$s -eq 0 ] && exit 101 || exit 0" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
Q=$(printf '%q' "$CMD")
set +e
$SSH "mkdir -p \$HOME/loom-judge/ad2eeae5-tmp; export TMPDIR=\$HOME/loom-judge/ad2eeae5-tmp; bash \$HOME/loom-judge/ad2eeae5-box-cargo-leg.sh $LEG \$HOME/loom-judge/$NAME.tar \$HOME/loom-judge/$NAME \$HOME/loom-judge/ad2eeae5-target -- bash -c $Q"
RC=$?
$SSH "case \"\$HOME/loom-judge/$NAME\" in \$HOME/loom-judge/ad2eeae5-*) rm -rf \"\$HOME/loom-judge/$NAME\" \"\$HOME/loom-judge/$NAME.tar\" \"\$HOME/loom-judge/ad2eeae5-tmp/$NAME-mut\" ;; esac"
echo "EXIT-leg-$LEG=$RC"
exit "$RC"
