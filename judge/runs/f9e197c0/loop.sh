#!/bin/sh
# Usage (cwd = the tree root, on the box): sh judge/runs/f9e197c0/loop.sh <iterations> <test-threads> <burners> [exact test name]
# Builds the `boot_order` test binary once, then runs it <iterations> times (the whole binary, or one test with --exact), with <burners> niced
# busy loops started first and killed by their captured pids on exit. Stops early after BURST_S seconds (a load burst is at most 10 minutes).
# Prints one line per failing run and a final tally; the exit code is 1 when any run failed.
set -u
N=$1
T=$2
B=$3
F=${4:-}
BURST_S=${BURST_S:-540}
export LOOM_TEST_NO_SKIP=1
nice -n 10 cargo test -p loom --test boot_order --locked -j 4 --no-run 2>&1 | tail -2
BIN=$(nice -n 10 cargo test -p loom --test boot_order --locked -j 4 --no-run 2>&1 | sed -n 's/.*Executable .*(\(.*\))$/\1/p')
case "$BIN" in /*) ;; *) BIN="$PWD/$BIN" ;; esac
echo "BIN=$BIN iterations=$N test-threads=$T burners=$B filter=${F:-<whole binary>}"
[ -x "$BIN" ] || { echo "no test binary"; exit 2; }
OUT=${TMPDIR:-.}/loop-out.$$
PIDS=""
trap 'for p in $PIDS; do kill "$p" 2>/dev/null; done; rm -f "$OUT"' EXIT INT TERM
i=0
while [ "$i" -lt "$B" ]; do
  nice -n 19 sh -c 'while :; do :; done' &
  PIDS="$PIDS $!"
  i=$((i + 1))
done
echo "burner pids:$PIDS"
cd crates/loom || exit 2
START=$(date +%s)
done_runs=0
failed=0
refused=0
while [ "$done_runs" -lt "$N" ]; do
  [ $(($(date +%s) - START)) -lt "$BURST_S" ] || { echo "BURST-CAP reached after $done_runs runs"; break; }
  if [ -n "$F" ]; then
    nice -n 10 "$BIN" --exact "$F" --test-threads="$T" --nocapture >"$OUT" 2>&1
  else
    nice -n 10 "$BIN" --test-threads="$T" --nocapture >"$OUT" 2>&1
  fi
  rc=$?
  done_runs=$((done_runs + 1))
  if [ "$rc" -ne 0 ]; then
    failed=$((failed + 1))
    echo "RUN $done_runs FAILED rc=$rc"
    grep -E "FAILED$|another daemon already holds" "$OUT" | sort | uniq -c | head -8
  fi
  grep -q "^reboot: the home was refused" "$OUT" && refused=$((refused + 1))
done
echo "LOOP-DONE runs=$done_runs failed=$failed runs-that-waited-out-a-refusal=$refused elapsed=$(($(date +%s) - START))s"
[ "$failed" -eq 0 ]
