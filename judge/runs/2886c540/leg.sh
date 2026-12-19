#!/bin/sh
# Usage: sh judge/runs/2886c540/leg.sh <40-hex commit> <leg>   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: fmt | clippy | test | xtask | control | control-stopping | mutant-m1 | mutant-m2 | mutant-m3
# mutant-m3: the shutdown-marker gate ignores home_cleared.
# Uploads `git archive <commit>` to a fresh folder under ~/loom-judge on the box, runs ONE leg there at nice 10 with TMPDIR outside the checkout,
# checks MemAvailable first (the owner keeps at least 4 GiB), then removes its own folder. Nothing outside ~/loom-judge is touched; nothing is pushed.
# mutant-m1: the re-check after the claim is removed. mutant-m2: the re-check moves before the claim, between the hook and `HomeLock::acquire`.
set -eu
SHA=$1
LEG=$2
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="2886c540-$LEG-$$"
TREE=$(git rev-parse "$SHA^{tree}")
echo "judgebox run, commit $SHA tree $TREE (card 2886c540, leg $LEG, fresh git archive, --locked, nice 10, TMPDIR outside the checkout)"
git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && mkdir -p \"\$D\" && tar -x -C \"\$D\""
TARGETED='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast boot::tests::'
STOPPING='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast stopping::tests::'
STRIP="tr -d '\\r' <crates/loom/src/boot.rs > boot.lf && mv boot.lf crates/loom/src/boot.rs"
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  test) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  control) CMD="$TARGETED" ;;
  mutant-m1) CMD="$STRIP && perl -0pi -e 's/(\\@decision 2886c540[^\\n]*\\n)\\s*check_home\\(env\\)\\.await\\?;/\$1/' crates/loom/src/boot.rs; grep -c 'check_home(env).await' crates/loom/src/boot.rs; $TARGETED" ;;
  mutant-m2) CMD="$STRIP && perl -0pi -e 's/(\\@decision 2886c540[^\\n]*\\n)\\s*check_home\\(env\\)\\.await\\?;/\$1/; s/(    between_check_and_claim\\(\\);\\n)/\$1    check_home(env).await?;\\n/' crates/loom/src/boot.rs; grep -c 'check_home(env).await' crates/loom/src/boot.rs; $TARGETED" ;;
  control-stopping) CMD="$STOPPING" ;;
  rh-loop) CMD="cargo test -p loom --lib --locked -j 4 --no-run 2>&1 | tail -1; for i in 1 2 3 4 5 6 7 8 9 10; do LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 real_home::tests::physical:: 2>&1 | grep -E '^test result|FAILED'; done" ;;
  mutant-m3) CMD="tr -d '\\r' < crates/loom/src/stopping.rs > st.lf && mv st.lf crates/loom/src/stopping.rs && perl -0pi -e 's/progress\\.home_locked\\(\\) && progress\\.home_cleared\\(\\)/progress.home_locked()/' crates/loom/src/stopping.rs; grep -c 'if progress.home_locked() {' crates/loom/src/stopping.rs; $STOPPING" ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/2886c540-tmp; export TMPDIR=\$HOME/loom-judge/2886c540-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
$SSH "D=\$HOME/loom-judge/$NAME; case \"\$D\" in \$HOME/loom-judge/2886c540-*) rm -rf \"\$D\" ;; esac"
exit "$RC"
