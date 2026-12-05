#!/usr/bin/env bash
# usage: run-selftest-n.sh <label> <selftest-path> <n>; RAM-gated (raw KB FreePhysicalMemory >= 2621440) before every run.
label=$1; st=$2; n=$3; pass=0
for i in $(seq 1 "$n"); do
  while :; do kb=$(powershell -NoProfile -Command "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory" | tr -d '\r'); [ "$kb" -ge 2621440 ] && break; echo "waiting: FreePhysicalMemory_KB=$kb"; sleep 20; done
  t0=$(date +%s); out=$(node "$st" 2>&1); rc=$?; t1=$(date +%s)
  first=$(echo "$out" | grep -E "AssertionError|OK" | head -1)
  [ $rc -eq 0 ] && pass=$((pass+1))
  echo "$label run $i FreePhysicalMemory_KB=$kb exit=$rc secs=$((t1-t0)) ${first:-no-assert-line}"
done
echo "$label SUMMARY pass=$pass/$n"
