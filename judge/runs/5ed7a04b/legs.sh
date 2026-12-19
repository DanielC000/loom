#!/usr/bin/env bash
# Box legs of card 5ed7a04b (node tools only). Runs beside the uploaded src.tar (`git archive <sha>`) and frozen.tar (`git archive v0.32.0 packages/daemon/test`).
#   legs.sh <40-hex sha> check
set -u
SHA=${1:?sha}; LEG=${2:?leg}
D=$(cd "$(dirname "$0")" && pwd); T=$D/tree
export TMPDIR=$D/t; mkdir -p "$TMPDIR"
real=$(git get-tar-commit-id < "$D/src.tar"); echo "# source sha: $real"; [ "$real" = "$SHA" ] || { echo SOURCE-SHA-MISMATCH; exit 9; }
echo "# node $(node --version)"
if [ ! -d "$T" ]; then
  mkdir "$T" && tar -x -f "$D/src.tar" -C "$T" || exit 9
  mkdir "$D/frozen" && tar -x -f "$D/frozen.tar" -C "$D/frozen" || exit 9
  # a stand-in v0.32.0 holding exactly the archived test tree (the real tag is not in the archive)
  # the tree keeps its own reference copy of the tests; only the tagged commit holds the archived one
  (cd "$T" && git init -q && mv packages/daemon/test "$D/test.keep" && cp -r "$D/frozen/packages/daemon/test" packages/daemon/test && git add -f packages/daemon/test && git -c user.name=x -c user.email=x@x commit -qm stand-in && git tag v0.32.0 && rm -rf packages/daemon/test && mv "$D/test.keep" packages/daemon/test) || exit 9
fi
cd "$T" || exit 9
rc=0
for c in "judge/traceability/map-b1.mjs --check" "judge/traceability/build-matrix.mjs --check" "judge/tools/check-row-notes.mjs" "judge/tools/check-row-notes-selftest.mjs" "judge/tools/b1-rounds-selftest.mjs" "judge/tools/crate-coverage-selftest.mjs" "judge/tools/check-label-length.mjs"; do
  echo "+ node $c"; nice -n 10 node $c 2>&1 | grep -v "ExperimentalWarning\|trace-warnings" | tail -4; r=${PIPESTATUS[0]}; echo "EXIT-$c=$r"; [ "$r" = 0 ] || rc=1
done
nice -n 10 node judge/tools/check-row-notes.mjs --list > "$D/list.txt" 2>&1; echo "list lines: $(wc -l < "$D/list.txt") sha256: $(sha256sum < "$D/list.txt" | cut -c1-16)"
exit $rc
