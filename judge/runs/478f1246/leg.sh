#!/bin/sh
# Usage: sh judge/runs/478f1246/leg.sh <40-hex commit> <leg> [mode] [n]   (run it through judge/tools/gated-run.mjs --remote judgebox)
# Legs: build | loop | clean
#   build [orig|control]: uploads `git archive <commit>` to ~/loom-judge/478f1246-box; `control` also applies $LOOM_SCRATCH_DIR/control.patch; compiles the start_with test binary (nice 10, --locked, -j 4).
#   loop <idle|load> <n>: n runs of just the abandon test's binary; load = 4 busy `yes` loops started by this leg and killed by their captured PIDs.
#     One line per run; red runs show the panic text. Stops at the iteration cap or when MemAvailable drops under the 6.5 GiB floor.
#   clean: removes that folder.
# Nothing outside ~/loom-judge is touched; nothing is pushed.
set -eu
SHA=$1
LEG=$2
MODE=${3:-idle}
N=${4:-100}
case "$SHA" in *[!0-9a-f]* | "") echo "need a 40-hex commit"; exit 2 ;; esac
[ "${#SHA}" -eq 40 ] || { echo "need a 40-hex commit"; exit 2; }
case "$N" in *[!0-9]* | "") echo "n must be a number"; exit 2 ;; esac
KH="${LOOM_SCRATCH_DIR:?LOOM_SCRATCH_DIR is not set}/known_hosts"
SSH="ssh -o LogLevel=ERROR -o BatchMode=yes -o UserKnownHostsFile=$KH -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox"
NAME="478f1246-box"
echo "judgebox run, commit $SHA (card 478f1246, leg $LEG $MODE $N, --locked, nice 10, TMPDIR outside the checkout)"
if [ "$LEG" != loop ] && [ "$LEG" != clean ]; then
  git archive "$SHA" | $SSH "set -e; D=\$HOME/loom-judge/$NAME; [ -n \"\$HOME\" ] && rm -rf \"\$D\" && mkdir -p \"\$D\" && tar -x -C \"\$D\""
  if [ "$MODE" = control ]; then
    $SSH 'cd $HOME/loom-judge/478f1246-box && tr -d "\r" < crates/loom-session/tests/start_with.rs > x.lf && mv x.lf crates/loom-session/tests/start_with.rs && patch -p1' < "$LOOM_SCRATCH_DIR/control.patch"
  fi
fi
TESTNAME=an_abandoned_successful_start_releases_its_child_on_a_blocking_thread
case "$LEG" in
  build) CMD='nice -n 10 cargo test -p loom-session --test start_with --locked -j 4 --no-run 2>&1 | tail -3' ;;
  fmt) CMD='cargo fmt --all -- --check' ;;
  clippy) CMD='nice -n 10 cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings' ;;
  wstest) CMD='LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast' ;;
  xtask) CMD='git init -q . && git add -A && nice -n 10 cargo --locked xtask ci' ;;
  mutant-m6320) CMD="tr -d '\\r' < crates/loom-session/src/registry.rs > x.lf && mv x.lf crates/loom-session/src/registry.rs && perl -0pi -e 's/runtime\\.spawn_blocking\\(move \\|\\| drop\\(value\\)\\);/let _ = &runtime; drop(value);/' crates/loom-session/src/registry.rs; grep -c 'let _ = &runtime; drop(value);' crates/loom-session/src/registry.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-session --test start_with --locked -j 4 -- $TESTNAME --exact" ;;
  mutant-m6324) CMD="tr -d '\\r' < crates/loom-session/src/registry.rs > x.lf && mv x.lf crates/loom-session/src/registry.rs && perl -0pi -e 's/runtime\\.spawn_blocking\\(move \\|\\| drop\\(value\\)\\);/let _ = &runtime; std::mem::forget(value);/' crates/loom-session/src/registry.rs; grep -c 'std::mem::forget(value);' crates/loom-session/src/registry.rs; LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test -p loom-session --test start_with --locked -j 4 -- $TESTNAME --exact" ;;
  loop)
    case "$MODE" in idle|load|par) ;; *) echo "mode idle|load|par"; exit 2 ;; esac
    # idle: one run at a time. load: 2*nproc busy `yes` loops (PIDs captured, killed at the end) + one run at a time.
    # par: the same busy loops + 8 copies of the test binary at once per iteration (each copy is a run).
    CMD="BIN=\$(ls -t target/debug/deps/start_with-* | grep -v '\\.d\$' | head -1); echo \"bin=\$BIN nproc=\$(nproc)\"; PIDS=''; if [ $MODE != idle ]; then for k in \$(seq \$((2 * \$(nproc)))); do yes > /dev/null & PIDS=\"\$PIDS \$!\"; done; echo \"load pids:\$PIDS\"; fi; C=1; [ $MODE = par ] && C=8; red=0; runs=0; i=1; while [ \$i -le $N ]; do awk '/MemAvailable/ { if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor hit, stopping'; break; }; WP=''; j=1; while [ \$j -le \$C ]; do LOOM_TEST_NO_SKIP=1 nice -n 10 \$BIN $TESTNAME --exact > \$TMPDIR/run-\$i-\$j.txt 2>&1 & WP=\"\$WP \$!\"; j=\$((j+1)); done; j=1; for p in \$WP; do wait \$p; rc=\$?; runs=\$((runs+1)); if [ \$rc -ne 0 ]; then red=\$((red+1)); echo \"run \$i.\$j exit=\$rc\"; grep -E -A2 'panicked at' \$TMPDIR/run-\$i-\$j.txt | head -6; fi; j=\$((j+1)); done; i=\$((i+1)); done; for p in \$PIDS; do kill \$p; done; echo \"REDS=\$red of \$runs runs mode=$MODE\"" ;;
  clean) CMD='cd .. && case "$PWD" in $HOME/loom-judge) rm -rf 478f1246-box ;; esac' ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
set +e
$SSH "D=\$HOME/loom-judge/$NAME; cd \"\$D\" || exit 97; export RUSTUP_HOME=\$HOME/loom-judge/tools/rustup CARGO_HOME=\$HOME/loom-judge/tools/cargo PATH=\$HOME/loom-judge/tools/cargo/bin:\$PATH; mkdir -p \$HOME/loom-judge/478f1246-tmp; export TMPDIR=\$HOME/loom-judge/478f1246-tmp; df -h \$HOME | tail -1; awk '/MemAvailable/ { print \"MEM MemAvailable: \" \$2 \" kB\"; if (\$2 < 6815744) exit 1 }' /proc/meminfo || { echo 'RAM floor not met'; exit 98; }; $CMD; rc=\$?; echo EXIT-$LEG=\$rc; exit \$rc"
RC=$?
exit "$RC"
