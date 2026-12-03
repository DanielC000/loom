#!/usr/bin/env bash
# Usage: box-job.sh <run-dir> <port> <free-kb> <max-wait-s|0>        (cwd: <run-dir>; runs on the Linux box, started by scripts/linux-smoke.mjs over ssh)
# Runs box-main.sh as ONE process group of its own (setsid), echoing its log to stdout. It watches its own stdin, which the caller holds open for the whole
# run: at EOF the caller is gone (killed, timed out), so the group is TERMed then KILLed and the run dir is removed. Only that group is ever signalled,
# never a process by name or port. HUP and PIPE are ignored so the watchdog outlives the dead connection. Exit code: the job's own, or 143 when the
# caller went away. The run dir must be a direct child of ~/loom-judge named r-ls-*, so this script can never delete anything else.
set -u
trap '' HUP PIPE
dir=$1 port=$2 need=$3 maxwait=$4
case "$dir" in
  *..* | *[!A-Za-z0-9/._-]*) echo "box-job: refusing run dir $dir" >&2; exit 2 ;;
  "$HOME"/loom-judge/r-ls-[0-9a-f]*) ;;
  *) echo "box-job: refusing run dir $dir" >&2; exit 2 ;;
esac
[[ "$port" =~ ^[0-9]+$ && "$need" =~ ^[0-9]+$ && "$maxwait" =~ ^[0-9]+$ ]] || { echo "box-job: bad numeric argument" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
log=$dir/.job.log pgfile=$dir/.job.pgid rcfile=$dir/.job.rc
rm -f -- "$pgfile" "$rcfile"
: >"$log"
tail -n +1 -F -- "$log" 2>/dev/null &
tailpid=$!

( setsid bash -c 'echo $$ >"$1"; shift; exec "$@"' _ "$pgfile" bash "$here/box-main.sh" "$dir" "$port" "$need" "$maxwait" >>"$log" 2>&1 </dev/null
  echo $? >"$rcfile" ) &

while [ ! -e "$rcfile" ]; do
  read -r -t 2 _
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -le 128 ]; then
    for _ in 1 2 3 4 5; do [ -s "$pgfile" ] && break; sleep 1; done
    pg=$(cat "$pgfile" 2>/dev/null)
    echo "REAP caller's connection closed; ending process group ${pg:-?} and removing $dir" >>"$log"
    if [[ "$pg" =~ ^[0-9]+$ ]] && [ "$pg" -gt 1 ]; then
      kill -TERM -- "-$pg" 2>/dev/null
      for _ in 1 2 3 4 5 6; do kill -0 -- "-$pg" 2>/dev/null || break; sleep 1; done
      kill -KILL -- "-$pg" 2>/dev/null
    fi
    kill "$tailpid" 2>/dev/null
    cd / && rm -rf -- "$dir"
    exit 143
  fi
done
sleep 1
kill "$tailpid" 2>/dev/null
exit "$(cat "$rcfile")"
