#!/usr/bin/env bash
# Usage: box-lane.sh <lock-dir> <lanes> <free-kb> -- <command> [args...]          take one of <lanes> run lanes (no RAM check: it starts nothing heavy), run the command
#        box-lane.sh --exclusive|--shared <lock-dir> <free-kb> -- <command> ...   a phase of a run already holding a lane: wait for RAM, run the command;
#                                                                                 --exclusive also holds build.lock, so only one lane at a time is in this phase
# Runs on the shared judge box. Waits, logging, for as long as it takes: a busy box never fails a run. A phase's wait ends only when MemAvailable covers <free-kb> (the owner's
# reserve plus one run's) and a reserve for every run admitted shortly before (below); the command then runs at nice 10, bracketed by RUN-START / RUN-END lines. A lock is held
# by its file's open descriptor, which the command inherits, so it frees itself when the command and every child are gone, however they die.
set -u
usage() { echo "usage: box-lane.sh <lock-dir> <lanes> <free-kb> -- <command> [args...] | box-lane.sh --exclusive|--shared <lock-dir> <free-kb> -- <command> [args...]" >&2; exit 2; }
mode=lane
case "${1:-}" in --exclusive | --shared) mode=${1#--}; shift ;; esac
if [ "$mode" = lane ]; then
  [ "$#" -ge 5 ] && [ "$4" = "--" ] && [[ "$2" =~ ^[1-9][0-9]?$ && "$3" =~ ^[0-9]+$ ]] || usage
  dir=$1 lanes=$2 need=$3
  shift 4
else
  [ "$#" -ge 4 ] && [ "$3" = "--" ] && [[ "$2" =~ ^[0-9]+$ ]] || usage
  dir=$1 need=$2
  shift 3
fi
mkdir -p -- "$dir" || exit 2

# try_lock <file>: 0 = held (descriptor in $fd), 1 = busy; any other failure ends the run
try_lock() {
  exec {fd}>"$1" || exit 2
  flock -n "$fd"
  local rc=$?
  [ "$rc" -eq 0 ] && return 0
  exec {fd}>&-
  [ "$rc" -eq 1 ] || { echo "box-lane: flock failed with exit $rc on $1" >&2; exit 2; }
  return 1
}

# A phase is admitted only while MemAvailable >= the need (the owner's reserve plus the run's own) + the recorded reserve of every OTHER run admitted in the last BOX_RAMP_S
# seconds: a run just admitted has not yet grown into its memory (a judge ramps over about 90 s), so the next admission must count it as already spent. A run's own earlier
# admission (BOX_RUN_ID, set by box-job.sh) is not counted: its build peaks at about 20 s and is over before its judge is admitted. The admissions are recorded as
# "<epoch> <run id> <reserve kB>" (the reserve is that phase's own BOX_RUN_RESERVE_KB; a line without one, from an older script, counts as the current phase's) in <lock-dir>/admissions, written under admit.lock, which also serialises the readings. Runs of an older box-lane.sh never open admit.lock and the
# reservation cannot see them: their bound is the 2 lanes and the shared build.lock, so at worst one unreserved old build (1.9 GiB) plus one old judge at --jobs 1 (0.54 GiB).
# The RAM-REAP backstop in box-job.sh reaps only runs started by a new box-job.sh.
RUN_RESERVE_KB=${BOX_RUN_RESERVE_KB:-2621440}
RAMP_S=${BOX_RAMP_S:-150}
wait_ram() {
  local waited=0 avail afd now recent held want
  exec {afd}>"$dir/admit.lock" || exit 2
  flock "$afd"
  while :; do
    now=$(date +%s)
    read -r recent held < <(awk -v n="$now" -v w="$RAMP_S" -v me="${BOX_RUN_ID:-}" -v d="$RUN_RESERVE_KB" '$1 > n - w && !(me != "" && $2 == me) { c++; s += ($3 > 0 ? $3 : d) } END { print c + 0, s + 0 }' "$dir/admissions" 2>/dev/null)
    recent=${recent:-0} held=${held:-0}
    want=$((need + held))
    avail=$(awk '/^MemAvailable:/ {print $2}' "${BOX_MEMINFO:-/proc/meminfo}") # BOX_MEMINFO: the selftest seam for a stand-in meminfo
    [ "${avail:-0}" -ge "$want" ] && break
    [ $((waited % 60)) -eq 0 ] && echo "RAM-WAIT MemAvailable ${avail:-0} kB < ${want} kB (${recent} admitted in the last ${RAMP_S}s), waited ${waited}s"
    sleep 5
    waited=$((waited + 5))
  done
  { awk -v n="$now" -v w="$RAMP_S" '$1 > n - w' "$dir/admissions" 2>/dev/null; echo "$now ${BOX_RUN_ID:-} $RUN_RESERVE_KB"; } >"$dir/admissions.tmp" && mv -f -- "$dir/admissions.tmp" "$dir/admissions"
  echo "RAM-OK MemAvailable ${avail} kB >= ${want} kB (${recent} admitted in the last ${RAMP_S}s)"
  exec {afd}>&-
}

waited=0
if [ "$mode" = lane ]; then
  got=-1
  while [ "$got" -lt 0 ]; do
    for ((k = lanes - 1; k >= 0; k--)); do
      if try_lock "$dir/lane-$k.lock"; then got=$k; break; fi
    done
    [ "$got" -ge 0 ] && break
    [ $((waited % 60)) -eq 0 ] && echo "LANE-WAIT all $lanes lanes busy, waited ${waited}s"
    sleep 5
    waited=$((waited + 5))
  done
  echo "LANE-HELD lane $got after ${waited}s"
elif [ "$mode" = exclusive ]; then
  until try_lock "$dir/build.lock"; do
    [ $((waited % 60)) -eq 0 ] && echo "BUILD-WAIT another lane is building, waited ${waited}s"
    sleep 5
    waited=$((waited + 5))
  done
  echo "BUILD-LOCK held after ${waited}s"
fi

if [ "$mode" = lane ]; then
  exec nice -n 10 "$@"
fi
wait_ram
echo "RUN-START $mode"
nice -n 10 "$@"
rc=$?
echo "RUN-END $mode exit=$rc"
exit "$rc"
