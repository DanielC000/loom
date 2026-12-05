#!/usr/bin/env bash
# Usage: box-job.sh <run-dir> <lock-dir> <lanes> <free-kb> -- <box-run shape args...>     (cwd: <run-dir>; runs on the judge box, started by ssh-run.mjs)
# Runs box-lane.sh + box-phases.sh as ONE process group of its own (setsid), logging to <run-dir>/.job.log, which is echoed to ssh's stdout. It watches its own stdin, which
# ssh-run holds open for the whole run. When stdin reaches EOF the caller is gone (killed, recycled, timed out): the group is TERMed, then KILLed, which frees the lane and
# the RAM, and the run dir is removed. Only that group is ever signalled, never a process by name. HUP and PIPE are ignored so the watchdog outlives the dead connection.
# OWNER BACKSTOP: each 2 s, while a phase is running (between its RUN-START and RUN-END lines), MemAvailable below BOX_REAP_BELOW_KB (default: the owner's 4 GiB) ends the
# group the same way, prints `RAM-REAP <MemAvailable kB> <reserve kB>` and aborts the run. Exit code: the job's own, 143 when the caller went away, 144 when the backstop reaped it
# (never a pass; the run dir is left for the caller to remove).
set -u
trap '' HUP PIPE
dir=$1 locks=$2 lanes=$3 need=$4
REAP_EXIT=144
reserve=${BOX_REAP_BELOW_KB:-4194304}
[ "${5:-}" = "--" ] || { echo "usage: box-job.sh <run-dir> <lock-dir> <lanes> <free-kb> -- <args...>" >&2; exit 2; }
shift 5
case "$dir" in
  *..* | *[!A-Za-z0-9/._-]*) echo "box-job: refusing run dir $dir" >&2; exit 2 ;;
  "$HOME"/loom-judge/r-[0-9a-f]*) ;;
  *) echo "box-job: refusing run dir $dir" >&2; exit 2 ;;
esac
# temp files of the judge, the reference daemon and every engine land in the run's own folder (short name: unix socket paths are capped at 108 bytes), so nothing stays in /tmp
mkdir -p -- "$dir/t" || exit 2
export TMPDIR=$dir/t TMP=$dir/t TEMP=$dir/t
export BOX_RUN_ID=${dir##*/}
export JUDGE_FILTER_JOBS=3 # measured on this box (judge/runs/judgebox-lanes-2026-12-03): 3 shards = 2.2x faster than 1 for about 0.5 GB RSS each
here=$(cd "$(dirname "$0")" && pwd)
phases=${BOX_JOB_PHASES:-$here/box-phases.sh} # the selftest seam: a stand-in for the install, build and judge phases
pgfile=$dir/.job.pgid rcfile=$dir/.job.rc log=$dir/.job.log
rm -f -- "$pgfile" "$rcfile"
: >"$log"
tail -n +1 -F -- "$log" 2>/dev/null &
tailpid=$!

( setsid bash -c 'echo $$ >"$1"; shift; exec "$@"' _ "$pgfile" bash "$here/box-lane.sh" "$locks" "$lanes" "$need" -- bash "$phases" "$locks" "$need" "$@" >>"$log" 2>&1 </dev/null
  echo $? >"$rcfile" ) &

# ends exactly this job's own session: its group, then any member that left the group (a tool that gives its children their own groups), each by pid
reap_group() {
  local pg=$1 p
  [[ "$pg" =~ ^[0-9]+$ ]] && [ "$pg" -gt 1 ] || return 0
  kill -TERM -- "-$pg" 2>/dev/null
  for _ in 1 2 3 4 5 6; do kill -0 -- "-$pg" 2>/dev/null || break; sleep 1; done
  kill -KILL -- "-$pg" 2>/dev/null
  for p in $(ps -eo pid=,sid= | awk -v s="$pg" '$2 == s { print $1 }'); do kill -KILL -- "$p" 2>/dev/null; done
}
in_phase() { [[ "$(grep -E '^RUN-(START|END) ' "$log" | tail -n 1)" == RUN-START* ]]; }

while [ ! -e "$rcfile" ]; do
  read -r -t 2 _
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -le 128 ]; then
    for _ in 1 2 3 4 5; do [ -s "$pgfile" ] && break; sleep 1; done
    pg=$(cat "$pgfile" 2>/dev/null)
    echo "REAP caller's connection closed; ending process group ${pg:-?} and removing $dir" >>"$log"
    reap_group "$pg"
    kill "$tailpid" 2>/dev/null
    cd / && rm -rf -- "$dir" "$dir"-lane*
    exit 143
  fi
  avail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  if [ "${avail:-0}" -lt "$reserve" ] && in_phase; then
    echo "RAM-REAP $avail $reserve" >>"$log"
    reap_group "$(cat "$pgfile" 2>/dev/null)"
    rm -rf -- "$dir"-lane*
    sleep 1
    kill "$tailpid" 2>/dev/null
    exit "$REAP_EXIT"
  fi
done
sleep 1
kill "$tailpid" 2>/dev/null
exit "$(cat "$rcfile")"
