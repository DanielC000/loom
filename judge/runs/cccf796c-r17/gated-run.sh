#!/bin/bash
# usage: gated-run.sh <logfile> <node args...>
log="$1"; shift
for i in $(seq 1 100); do
  kb=$(powershell -NoProfile -Command "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory" | tr -d '\r')
  [ "$kb" -ge 2621440 ] && break
  sleep 5
done
echo "gate: FreePhysicalMemory=${kb} KB (>= 2621440 required)" > "$log"
node "$@" >> "$log" 2>&1
echo "EXIT=$?" >> "$log"
