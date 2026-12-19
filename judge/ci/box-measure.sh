#!/usr/bin/env bash
# Usage: box-measure.sh <interval-s> -- <command> [args...]     (runs on the judge box; prints one line per sample and a PEAK summary)
# Runs the command as a session of its own (a tool that gives its children their own process groups, as turbo does, stays inside it) and samples that session's summed RSS, its processes' summed CPU share and the box's MemAvailable and load every
# <interval-s>. It only reads /proc and ps; it signals nothing but its own group, by exact group id, when it is itself interrupted.
set -u
[ "$#" -ge 3 ] && [ "$2" = "--" ] && [[ "$1" =~ ^[1-9][0-9]*$ ]] || { echo "usage: box-measure.sh <interval-s> -- <command> [args...]" >&2; exit 2; }
every=$1
shift 2
setsid "$@" &
pid=$!
trap 'kill -TERM -- "-$pid" 2>/dev/null; exit 130' INT TERM
peak_rss=0 peak_cpu=0 min_avail=999999999 start=$(date +%s)
while kill -0 "$pid" 2>/dev/null; do
  read -r rss cpu procs < <(ps -eo sid=,rss=,pcpu= | awk -v g="$pid" '$1 == g { r += $2; c += $3; n++ } END { printf "%d %.0f %d\n", r, c, n }')
  avail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  load=$(cut -d' ' -f1 /proc/loadavg)
  echo "SAMPLE t=$(($(date +%s) - start))s procs=${procs:-0} groupRssKb=${rss:-0} groupCpuPct=${cpu:-0} memAvailableKb=$avail load1=$load"
  [ "${rss:-0}" -gt "$peak_rss" ] && peak_rss=$rss
  [ "${cpu:-0}" -gt "$peak_cpu" ] && peak_cpu=$cpu
  [ "$avail" -lt "$min_avail" ] && min_avail=$avail
  sleep "$every"
done
wait "$pid"
rc=$?
echo "PEAK groupRssKb=$peak_rss groupCpuPct=$peak_cpu minMemAvailableKb=$min_avail elapsedS=$(($(date +%s) - start)) exit=$rc"
exit "$rc"
