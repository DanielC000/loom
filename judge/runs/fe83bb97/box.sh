#!/bin/bash
# Runs on judgebox under ~/loom-judge only. usage: bash -s -- <mode> [args]  (stdin: this file)
#   up        reads a tar of the source on fd 3 is NOT used; see up.sh
#   leg <cmd...>   run a command in the source tree, nice 10, TMPDIR a sibling of the tree
#   mut <name> <find> <replace> <test args...>   apply one exact-string mutation to a fresh copy, run cargo test, restore by discarding the copy
export RUSTUP_HOME=~/loom-judge/tools/rustup CARGO_HOME=~/loom-judge/tools/cargo PATH=~/loom-judge/tools/cargo/bin:$PATH
base=~/loom-judge/fe83bb97
export TMPDIR=$base/tmp CARGO_TARGET_DIR=$base/target
mkdir -p "$TMPDIR"
mode=$1
shift
mem=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
echo "# MemAvailable kB at start: $mem"
if [ "$mem" -lt 6815744 ]; then echo "RAM floor not met"; exit 3; fi
echo "# TMPDIR: $TMPDIR"
case $mode in
leg)
  cd "$base/src" || exit 9
  [ -e .git ] || { git init -q && git add -A && git -c user.name=judge -c user.email=judge@localhost -c commit.gpgsign=false commit -q -m snapshot; } || exit 9
  echo "# command: nice -n 10 $*"
  nice -n 10 "$@" </dev/null
  ;;
mut)
  name=$1 file=$2 find=$3 repl=$4
  shift 4
  rm -rf "$base/mut-$name"
  mkdir -p "$base/mut-$name"
  (cd "$base/src" && tar --exclude=./target -cf - .) | (cd "$base/mut-$name" && tar -xf -)
  cd "$base/mut-$name" || exit 9
  [ "$(grep -cF -- "$find" "$file")" = 1 ] || { echo "FIND-NOT-UNIQUE"; exit 98; }
  F="$find" R="$repl" perl -0pi -e 's/\Q$ENV{F}\E/$ENV{R}/' "$file"
  echo "# mutant $name in $file: $find  ->  $repl"
  grep -nF -- "$repl" "$file" | head -3
  echo "# command: nice -n 10 $*"
  nice -n 10 "$@" </dev/null
  rc=$?
  cd "$base" && rm -rf "$base/mut-$name"
  exit $rc
  ;;
esac
