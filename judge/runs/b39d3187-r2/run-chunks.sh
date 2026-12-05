#!/bin/bash
cd "$(dirname "$0")/../../.." || exit 1
R=judge/runs/b39d3187-r2
for i in 0 1 2 3 4; do
  node judge/tools/gated-run.mjs $R/w4-mutants-chunk-$i.txt -- node judge/mutants/run-mutants.mjs --only "$(cat $R/chunk-$i.ids)" --log-dir $R/mutants-win-chunk-$i > $R/chunk-$i.done 2>&1
done
echo ALLDONE > $R/chunks.done
