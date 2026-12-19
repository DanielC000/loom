#!/bin/sh
# Usage: sh judge/runs/e77c8572/leg.sh <40-hex commit> <leg> [args...]   (run it through judge/tools/gated-run.mjs --remote judgebox <log> -- sh ...)
# Legs: fmt | clippy | test | testf <cargo test filter...> | xtask | node <script under judge/runs/e77c8572> | mutant <patch under judge/runs/e77c8572/mutants> <package> <cargo test filter...>
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
# `mutant` applies the patch to the uploaded tree, runs the filtered tests of the named package, and prints `MUTANT <patch> killed` only when they FAIL.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="e77c8572-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card e77c8572, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  testf) CMD="nice -n 10 cargo test --locked -p loom -p loom-pty -p loom-engine -j 4 --no-fail-fast -- $*" ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  node)
    SCRIPT=$1
    case "$SCRIPT" in *[!A-Za-z0-9._/-]*) echo "bad script name"; exit 2 ;; esac
    CMD="node --version && node judge/runs/e77c8572/$SCRIPT" ;;
  mutant)
    PATCH=$1
    PKG=$2
    shift 2
    case "$PATCH" in *[!A-Za-z0-9._-]*) echo "bad patch name"; exit 2 ;; esac
    case "$PKG" in *[!A-Za-z0-9_-]*) echo "bad package name"; exit 2 ;; esac
    # the archive may carry CRLF working-tree endings: bring the patched files and the patch to LF so the hunks match
    CMD="P=judge/runs/e77c8572/mutants/$PATCH; sed -i 's/\\r\$//' \$(sed -n 's/^+++ b\\///p' \$P | tr -d '\\r') && tr -d '\\r' < \$P | patch -p1 && { nice -n 10 cargo test --locked -p $PKG -j 4 --no-fail-fast -- $*; t=\$?; if [ \$t -ne 0 ]; then echo 'MUTANT $PATCH killed'; exit 0; else echo 'MUTANT $PATCH SURVIVED'; exit 1; fi; }" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/e77c8572-tmp; export TMPDIR=\$HOME/loom-judge/e77c8572-tmp LOOM_TEST_NO_SKIP=1; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/e77c8572-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
