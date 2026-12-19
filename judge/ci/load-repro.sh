#!/bin/sh
# Runs a command N times under a bounded CPU burner and prints one verdict line per run.
# usage: load-repro.sh <burners> <runs> <cmd...>   (burners self-terminate after 240 s; pids are killed on exit)
n=$1; runs=$2; shift 2
pids=""
for i in $(seq 1 "$n"); do timeout 240 sh -c 'while :; do :; done' & pids="$pids $!"; done
trap 'kill $pids 2>/dev/null' EXIT
echo "BURNERS $n pids:$pids load: $(cut -d' ' -f1-3 /proc/loadavg)"
for r in $(seq 1 "$runs"); do
  "$@" > "run-$r.log" 2>&1; echo "RUN $r EXIT=$? $(grep -c '^FAIL' "run-$r.log") FAIL lines"
done
