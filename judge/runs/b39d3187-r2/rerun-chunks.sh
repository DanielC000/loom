#!/bin/bash
cd "$(dirname "$0")/../../.." || exit 1
R=judge/runs/b39d3187-r2
for i in 1 2 3; do
  for try in 1 2 3 4 5 6; do
    node judge/tools/gated-run.mjs --wait-s 560 $R/w4-mutants-chunk-$i.txt -- node judge/mutants/run-mutants.mjs --only "$(cat $R/chunk-$i.ids)" --log-dir $R/mutants-win-chunk-$i > $R/chunk-$i.done 2>&1
    grep -q "^GATE-TIMEOUT" $R/w4-mutants-chunk-$i.txt 2>/dev/null || break
    mv $R/w4-mutants-chunk-$i.txt $R/w4-mutants-chunk-$i-gate-timeout-$try.txt
  done
done
echo ALLDONE > $R/rerun.done
