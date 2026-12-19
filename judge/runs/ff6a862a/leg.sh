#!/bin/sh
# Usage: sh judge/runs/ff6a862a/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | routes | mutants <id>... | slice
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes the folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
shift 2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="ff6a862a-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card ff6a862a, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  routes) CMD='nice -n 10 cargo test -p loom-gateway -p loom-store -p loom-contract --locked -j 4 --no-fail-fast -- connection tier' ;;
  mutants) CMD="for f in crates/loom-gateway/src/connection_routes.rs crates/loom-gateway/src/lib.rs crates/loom-gateway/src/remote_tier.rs crates/loom-store/src/connections.rs crates/loom-contract/src/connection/edit.rs crates/loom-contract/src/connection/host.rs crates/loom-contract/src/connection/lan.rs crates/loom-contract/src/connection/header.rs crates/loom-contract/src/connection/new.rs crates/loom-contract/src/connection/view.rs; do tr -d '\r' < \$f > \$f.lf && mv \$f.lf \$f; done; nice -n 10 node judge/runs/cc7649ae/mutate.mjs judge/runs/ff6a862a/mutants.json $*" ;;
  slice) CMD='nice -n 10 sh judge/runs/ff6a862a/slice.sh' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/ff6a862a-tmp; export TMPDIR=\$HOME/loom-judge/ff6a862a-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/ff6a862a-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
