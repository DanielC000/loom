#!/bin/bash
# usage: leg.sh <logname> <command...>   (env: RUN, TMPDIR, LOGS, SRC_SHA)
export RUSTUP_HOME=~/loom-judge/tools/rustup CARGO_HOME=~/loom-judge/tools/cargo PATH=~/loom-judge/tools/cargo/bin:$PATH
name=$1; shift
cd "$RUN" || exit 9
mem=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
{
  echo "# command: nice -n 10 $*"
  echo "# cwd: $PWD"
  echo "# TMPDIR: $TMPDIR"
  echo "# source sha: $SRC_SHA"
  echo "# MemAvailable kB at start: $mem"
} > "$LOGS/$name.txt"
if [ "$mem" -lt 6815744 ]; then echo "RAM floor not met" >> "$LOGS/$name.txt"; echo "EXIT=3" >> "$LOGS/$name.txt"; exit 3; fi
nice -n 10 "$@" >> "$LOGS/$name.txt" 2>&1
echo "EXIT=$?" >> "$LOGS/$name.txt"
