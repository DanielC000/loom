#!/bin/sh
# Usage: sh judge/runs/fb69e110/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test. Same shape as judge/runs/ff6a862a/leg.sh, narrowed to -p loom-mcp.
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="fb69e110-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card fb69e110, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all --check' ;;
  clippy) CMD='nice -n 10 cargo clippy -p loom-mcp --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-mcp --locked -j 4 --no-fail-fast' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/fb69e110-tmp; export TMPDIR=\$HOME/loom-judge/fb69e110-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/fb69e110-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
