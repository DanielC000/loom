#!/bin/bash
# Usage: bash judge/runs/647839e6/move-proof.sh <split commit>   (run through judge/tools/gated-run.mjs)
# Proves the fspath split moved lines without changing them: every line only in the old file, and every line only in the new files, as a multiset diff.
set -eu
C=$1
OLD=crates/loom-engine/src/fspath.rs
git --no-pager diff --stat -M "$C~1" "$C" -- $OLD crates/loom-fspath
echo "== lines only in the OLD fspath.rs (not present in either new file)"
comm -23 <(git show "$C~1:$OLD" | tr -d '\r' | sort) <({ git show "$C:$OLD"; git show "$C:crates/loom-fspath/src/lib.rs"; } | tr -d '\r' | sort) || true
echo "== lines only in the NEW files (not present in the old fspath.rs)"
comm -13 <(git show "$C~1:$OLD" | tr -d '\r' | sort) <({ git show "$C:$OLD"; git show "$C:crates/loom-fspath/src/lib.rs"; } | tr -d '\r' | sort)
echo "== per-file moved check, git diff --color-moved=plain --color-moved-ws=no -M (plain text, - and + lines)"
git --no-pager diff --color-moved=plain --color-moved-ws=no -M "$C~1" "$C" -- $OLD crates/loom-fspath/src/lib.rs
