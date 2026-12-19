#!/bin/sh
# Usage: sh judge/runs/4efe2dc4/leg.sh <40-hex commit> <leg> [mode] [n]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: build | loop | clean
#   build: uploads `git archive <commit>` to ~/loom-judge/4efe2dc4-box and compiles the loom lib test binary there (nice 10, --locked, -j 4).
#   loop <par|st> <n>: n full `cargo test -p loom --lib` runs in that folder; par = default threads, st = --test-threads=1. One line per run, the
#     failing test names and their panic text on a red run. Stops itself at the iteration cap or when MemAvailable drops under the 6.5 GiB floor.
#   clean: removes that folder.
# Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
MODE=${3:-par}
N=${4:-5}
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
case "$N" in *[!0-9]* | "") echo "n must be a number"; exit 2 ;; esac
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="4efe2dc4-box"
echo "judgebox run, commit $SHA (card 4efe2dc4, leg $LEG $MODE $N, --locked, nice 10, TMPDIR outside the checkout)"
if [ "$LEG" != loop ] && [ "$LEG" != clean ] && [ "$LEG" != probe ]; then
  git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && rm -rf \"\$D\" && mkdir -p \"\$D\" && tar -x -C \"\$D\""
fi
if [ "$LEG" = probe ]; then
  $SSH 'mkdir -p $HOME/loom-judge/4efe2dc4-box/probe && cat > $HOME/loom-judge/4efe2dc4-box/probe/forklock.rs' < judge/runs/4efe2dc4/forklock.rs
fi
case "$LEG" in
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  wstest) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutant-physical-key) CMD="tr -d '\\r' < crates/loom/src/env.rs > x.lf && mv x.lf crates/loom/src/env.rs && perl -0pi -e 's/let home = loom_engine::resolve\\(&home_raw\\);/let home = loom_engine::real_path(&home_raw).unwrap_or_else(|_| loom_engine::resolve(&home_raw));/' crates/loom/src/env.rs; grep -c 'real_path(&home_raw)' crates/loom/src/env.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast real_home::tests::physical::posix::" ;;
  mutant-leak-boot) CMD="tr -d '\\r' < crates/loom/src/boot.rs > x.lf && mv x.lf crates/loom/src/boot.rs && perl -0pi -e 's/    check_home\\(env\\)\\.await\\?;\\n    progress\\.mark_home_cleared\\(\\);/    if let Err(e) = check_home(env).await {\\n        std::mem::forget(lock);\\n        return Err(e);\\n    }\\n    progress.mark_home_cleared();/' crates/loom/src/boot.rs; grep -c 'mem::forget(lock)' crates/loom/src/boot.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast boot::tests::a_home_swapped" ;;
  mutant-leak-99) CMD="tr -d '\\r' < crates/loom/src/real_home/tests/physical.rs > x.lf && mv x.lf crates/loom/src/real_home/tests/physical.rs && perl -0pi -e 's/drop\\(plain\\);/std::mem::forget(plain);/' crates/loom/src/real_home/tests/physical.rs; grep -c 'mem::forget(plain)' crates/loom/src/real_home/tests/physical.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast a_symlink_dotdot_spelling" ;;
  mutant-m1) CMD="tr -d '\\r' < crates/loom/src/boot.rs > x.lf && mv x.lf crates/loom/src/boot.rs && perl -0pi -e 's/(\\@decision 2886c540[^\\n]*\\n)\\s*check_home\\(env\\)\\.await\\?;/\$1/' crates/loom/src/boot.rs; grep -c 'check_home(env).await' crates/loom/src/boot.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast boot::tests::a_home_swapped" ;;
  mutant-m2) CMD="tr -d '\\r' < crates/loom/src/boot.rs > x.lf && mv x.lf crates/loom/src/boot.rs && perl -0pi -e 's/(\\@decision 2886c540[^\\n]*\\n)\\s*check_home\\(env\\)\\.await\\?;/\$1/; s/(    between_check_and_claim\\(\\);\\n)/\$1    check_home(env).await?;\\n/' crates/loom/src/boot.rs; grep -c 'check_home(env).await' crates/loom/src/boot.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 --no-fail-fast boot::tests::a_home_swapped" ;;
  probe) CMD='cd probe && rustc -O forklock.rs -o forklock 2>&1 | tail -3 && nice -n 10 ./forklock 1 0 10 && nice -n 10 ./forklock 1 4 10 && nice -n 10 ./forklock 1 4 10' ;;
  build) CMD='nice -n 10 cargo test -p loom --lib --locked -j 4 --no-run 2>&1 | tail -3' ;;
  loop)
    case "$MODE" in par) ARGS='' ;; st) ARGS='--test-threads=1' ;; *) echo "mode par|st"; exit 2 ;; esac
    CMD="red=0; i=1; while [ \$i -le $N ]; do awk '/MemAvailable/ { if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor hit, stopping'; break; }; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom --lib --locked -j 4 -- $ARGS > \$TMPDIR/run-\$i.txt 2>&1; rc=\$?; echo \"run \$i exit=\$rc \$(grep -E '^test result' \$TMPDIR/run-\$i.txt)\"; if [ \$rc -ne 0 ]; then red=\$((red+1)); grep -E -A2 'panicked at' \$TMPDIR/run-\$i.txt | head -12; fi; i=\$((i+1)); done; echo \"REDS=\$red of $N mode=$MODE\"" ;;
  clean) CMD='cd .. && case "$PWD" in $HOME/loom-judge) rm -rf 4efe2dc4-box ;; esac' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/4efe2dc4-tmp; export TMPDIR=\$HOME/loom-judge/4efe2dc4-tmp; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
exit "$RC"
