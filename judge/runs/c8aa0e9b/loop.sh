#!/bin/sh
# Usage (on the judge box, inside the uploaded checkout): sh judge/runs/c8aa0e9b/loop.sh <exact|module> <iterations> <burners> <burst-seconds>
# Loops the claude-version cancel test beside <burners> CPU burners. `exact` runs only the cancel test (`--exact`); `module` runs every test of
# spawn::claude_version::tests, so the sibling tests that spawn fixtures run in parallel with it. Each burner is `timeout`-bounded and killed by its
# captured pid on exit. Stops starting iterations once <burst-seconds> have passed. Prints one line per iteration and the output of a failed one.
set -u
MODE=$1 ITER=$2 BURNERS=$3 BURST=$4
TEST=spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child
export LOOM_TEST_NO_SKIP=1
echo "LOOP mode=$MODE iterations=$ITER burners=$BURNERS burst=${BURST}s"
echo "TIP $(cat .tip 2>/dev/null || echo unknown)"
echo "ENV LOOM_TEST_NO_SKIP=$LOOM_TEST_NO_SKIP TMPDIR=${TMPDIR:-unset} cargo=$(cargo --version) nproc=$(nproc)"
echo "LOAD-BEFORE $(cut -d' ' -f1-3 /proc/loadavg)"
cargo test -p loom --lib --locked -j 4 --no-run 2>&1 | tail -3 || exit 97
pids=""
cleanup() { for p in $pids; do kill "$p" 2>/dev/null; done; }
trap cleanup EXIT INT TERM
i=0
while [ "$i" -lt "$BURNERS" ]; do
  nice -n 19 timeout "$((BURST + 30))" sh -c 'while :; do :; done' &
  pids="$pids $!"
  i=$((i + 1))
done
echo "BURNERS pids:$pids load: $(cut -d' ' -f1-3 /proc/loadavg)"
case "$MODE" in
  exact) FILTER="$TEST -- --exact" ;;
  module) FILTER="spawn::claude_version::tests::" ;;
  *) echo "unknown mode"; exit 2 ;;
esac
start=$(date +%s)
n=0 fail=0 ran=0
while [ "$n" -lt "$ITER" ]; do
  [ "$(( $(date +%s) - start ))" -ge "$BURST" ] && break
  n=$((n + 1))
  case "$MODE" in
    exact) out=$(nice -n 10 timeout 120 cargo test -p loom --lib --locked -j 4 -- "$TEST" --exact 2>&1) ;;
    module) out=$(nice -n 10 timeout 120 cargo test -p loom --lib --locked -j 4 -- spawn::claude_version::tests:: 2>&1) ;;
  esac
  rc=$?
  ran=$((ran + 1))
  echo "ITER $n EXIT=$rc $(echo "$out" | grep -E '^test result' | head -1)"
  if [ "$rc" -ne 0 ]; then
    fail=$((fail + 1))
    echo "$out" | grep -v -E '^\s+(Compiling|Finished|Running)' | head -40
  fi
done
echo "SUMMARY mode=$MODE ran=$ran failed=$fail elapsed=$(( $(date +%s) - start ))s load-after: $(cut -d' ' -f1-3 /proc/loadavg)"
cleanup
for p in $pids; do kill -0 "$p" 2>/dev/null && echo "BURNER $p STILL ALIVE"; done
echo "BURNERS-GONE"
[ "$fail" -eq 0 ]
