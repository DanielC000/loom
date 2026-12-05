#!/usr/bin/env bash
# Usage: gated-run.sh <log.txt> <command...>
# Waits (foreground, up to 570 s per call) until FreePhysicalMemory >= 2621440 KB, writes the gating reading as the
# first line of <log.txt>, then runs the command with its output appended to the log. Exit 3 if memory never cleared.
set -u
log="$1"; shift
min=2621440
waited=0
while :; do
  free=$(powershell -NoProfile -Command "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory" | tr -d '\r')
  if [ "${free:-0}" -ge "$min" ]; then break; fi
  if [ "$waited" -ge 570 ]; then echo "GATE-TIMEOUT free=${free}KB min=${min}KB waited=${waited}s"; exit 3; fi
  sleep 10; waited=$((waited+10))
done
echo "RAM-GATE FreePhysicalMemory=${free}KB min=${min}KB waited=${waited}s at $(date -u +%FT%TZ)" > "$log"
"$@" >> "$log" 2>&1
echo "EXIT=$?" >> "$log"
