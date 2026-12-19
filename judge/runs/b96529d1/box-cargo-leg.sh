#!/usr/bin/env bash
# Usage: box-cargo-leg.sh <leg> <archive.tar> <tree-dir> <target-dir> -- <command...>     (runs on the judge box, as the one cargo-leg runner every new card script calls)
# Extracts <archive.tar> (a `git archive`) into a fresh <tree-dir> with `tar -x -m`, so every file carries the extraction time, refuses the leg unless the disk (40 GB) and
# RAM (6815744 kB, the owner's 4 GiB plus the run) floors hold, runs <command> inside the tree at nice 10 with CARGO_TARGET_DIR=<target-dir>, and ends with `EXIT-<leg>=<rc>`.
# WHY -m: `git archive` stamps every file with the commit time, and cargo's freshness check for workspace crates is mtime-based, so a source restored by a later extract
# looks OLDER than a build cached from a mutated copy and cargo reuses the mutant (card 39df0ffa lost round r5 to it). Every extract through this script is newer than any build.
# STILL A HOLE: restoring a mutated file by `cp -p`, `tar` from an older tree, `rsync -t` or `touch -r` hands back an OLD mtime; restore with `git apply -R`, `git checkout --`,
# a plain write, or by re-running this script. Mutants of one run keep their own <target-dir>, never a normal leg's.
# Every path must lie under $HOME/loom-judge; nothing else on the box is touched.
set -u
leg=${1:?leg} archive=${2:?archive} tree=${3:?tree-dir} target=${4:?target-dir}
[ "${5:-}" = "--" ] || { echo "usage: box-cargo-leg.sh <leg> <archive.tar> <tree-dir> <target-dir> -- <command...>" >&2; exit 2; }
shift 5
root=$HOME/loom-judge
for p in "$archive" "$tree" "$target"; do
  case "$p" in
    *..* | *[!A-Za-z0-9/._-]*) echo "box-cargo-leg: refusing path $p" >&2; exit 2 ;;
    "$root"/*) ;;
    *) echo "box-cargo-leg: refusing path $p" >&2; exit 2 ;;
  esac
done
free_kb=$(df -k "$HOME" | awk 'NR==2 { print $4 }')
echo "DISK-FREE-KB $free_kb"
[ "${free_kb:-0}" -ge 41943040 ] || { echo "DISK floor (40 GB) not met"; echo "EXIT-$leg=99"; exit 99; }
mem_kb=$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)
echo "MEM MemAvailable: $mem_kb kB"
[ "${mem_kb:-0}" -ge 6815744 ] || { echo "RAM floor not met"; echo "EXIT-$leg=98"; exit 98; }
rm -rf -- "$tree" && mkdir -p -- "$tree" "$target" && tar -x -m -f "$archive" -C "$tree" || { echo "EXTRACT-FAILED"; echo "EXIT-$leg=9"; exit 9; }
old=$(find "$tree" -type f -mmin +5 -print -quit)
[ -z "$old" ] || { echo "STALE-MTIME $old"; echo "EXIT-$leg=9"; exit 9; }
export RUSTUP_HOME=$root/tools/rustup CARGO_HOME=$root/tools/cargo CARGO_TARGET_DIR=$target
export PATH=$CARGO_HOME/bin:$PATH
cd -- "$tree" || exit 97
nice -n 10 "$@"
rc=$?
echo "EXIT-$leg=$rc"
exit "$rc"
