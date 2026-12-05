#!/bin/bash
# usage: mut.sh <diff>...   (env: RUN, MUT, TMPDIR, LOGS, SRC_SHA)
export RUSTUP_HOME=~/loom-judge/tools/rustup CARGO_HOME=~/loom-judge/tools/cargo PATH=~/loom-judge/tools/cargo/bin:$PATH
if [ ! -d "$MUT" ]; then
  mkdir -p "$MUT"
  (cd "$RUN" && tar --exclude=./target -cf - .) | (cd "$MUT" && tar -xf -)
fi
cd "$MUT" || exit 9
for d in "$@"; do
  n=$(basename "$d" .diff)
  log="$LOGS/$n.txt"
  mem=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
  {
    echo "# mutant: $n"
    echo "# apply: git apply --ignore-whitespace $(basename "$d")   (the tree has CRLF line endings, the diff LF)"
    echo "# command: nice -n 10 cargo test -p loom-gateway --locked --no-fail-fast"
    echo "# cwd: $PWD"
    echo "# TMPDIR: $TMPDIR"
    echo "# source sha: $SRC_SHA (plus the mutant diff)"
    echo "# MemAvailable kB at start: $mem"
  } > "$log"
  if [ "$mem" -lt 6815744 ]; then echo "RAM floor not met" >> "$log"; echo "EXIT=3" >> "$log"; continue; fi
  if ! git apply --ignore-whitespace "$d" >> "$log" 2>&1; then echo "PATCH-FAILED" >> "$log"; echo "EXIT=99" >> "$log"; continue; fi
  nice -n 10 cargo test -p loom-gateway --locked --no-fail-fast >> "$log" 2>&1
  rc=$?
  git apply -R --ignore-whitespace "$d" >> "$log" 2>&1
  if git diff --quiet --ignore-cr-at-eol -- crates 2>/dev/null; then echo "# restore check: no change left under crates (cr-at-eol ignored)" >> "$log"; else echo "# restore check: a change is left under crates" >> "$log"; fi
  echo "EXIT=$rc" >> "$log"
done
