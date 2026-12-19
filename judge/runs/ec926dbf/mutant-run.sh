#!/bin/sh
# Runs ON the box, inside an uploaded tree. Usage: sh judge/runs/ec926dbf/mutant-run.sh <patch name> <test that must fail> <cargo test filter>
# Applies the patch, runs the filtered tests of package `loom`, and prints `MUTANT <patch> killed by <test>` (exit 0) only when the run failed AND the
# log shows that named test FAILED. A patch that does not apply, or a build error, is "NOT KILLED" (exit 1), never a kill.
set -u
PATCH=$1
EXPECTED=$2
FILTER=$3
P=judge/runs/ec926dbf/mutants/$PATCH
# the archive carries the sender's CRLF working-tree endings: bring the patched files and the patch to LF so the hunks match
for f in $(awk '/^\+\+\+ b\// { sub(/\r$/, ""); print substr($0, 7) }' "$P"); do
  tr -d '\r' < "$f" > "$f.lf" && cat "$f.lf" > "$f" && rm -f "$f.lf"
done
tr -d '\r' < "$P" | patch -p1 || { echo "MUTANT $PATCH NOT KILLED (the patch did not apply)"; exit 1; }
nice -n 10 cargo test --locked -p loom -j 4 --no-fail-fast -- "$FILTER" > mutant.log 2>&1
rc=$?
cat mutant.log
if [ "$rc" -ne 0 ] && grep -q "^test .*$EXPECTED \.\.\. FAILED" mutant.log; then
  echo "MUTANT $PATCH killed by $EXPECTED"
  exit 0
fi
echo "MUTANT $PATCH NOT KILLED (rc=$rc; $EXPECTED did not fail)"
exit 1
