#!/usr/bin/env bash
# Usage: box-main.sh <run-dir> <port> <free-kb> <max-wait-s|0>        (cwd: the unpacked tree; own process group, started by box-job.sh)
# Steps 2-3 of the Linux smoke, then hands over to box-drive.mjs. Everything it writes is under <run-dir>: HOME is redirected there so the pnpm/npm/corepack
# caches and any ~/.claude the fake engine touches land in the run dir, never in the box owner's home. Waits (logging) for RAM, then holds the box's shared
# build lock around install + pack, at nice 10. Prints STEP/PASS/FAIL lines; a failing step prints SMOKE-FAIL and exits non-zero.
set -u
dir=$1 port=$2 need=$3 maxwait=$4
real_home=$HOME
export PATH="$real_home/loom-judge/tools/node/bin:$PATH"
export HOME="$dir/home" XDG_CACHE_HOME="$dir/home/.cache" COREPACK_HOME="$dir/home/.corepack" npm_config_cache="$dir/home/.npm" npm_config_store_dir="$real_home/loom-judge/pnpm-store"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
mkdir -p "$HOME" "$real_home/loom-judge/locks"
cd "$dir" || exit 2

fail() { echo "SMOKE-FAIL $1"; exit 1; }

echo "STEP 0 box facts"
echo "node $(node --version) npm $(npm --version) git $(git --version | cut -d' ' -f3) kernel $(uname -r) $(. /etc/os-release && echo "$PRETTY_NAME")"
echo "MemAvailable $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) kB at start"

waited=0
while :; do
  avail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  [ "${avail:-0}" -ge "$need" ] && break
  [ "$maxwait" -gt 0 ] && [ "$waited" -ge "$maxwait" ] && fail "box busy: MemAvailable ${avail} kB < ${need} kB after ${waited}s"
  [ $((waited % 60)) -eq 0 ] && echo "RAM-WAIT MemAvailable ${avail:-0} kB < ${need} kB, waited ${waited}s"
  sleep 5
  waited=$((waited + 5))
done
echo "RAM-OK MemAvailable ${avail} kB >= ${need} kB"

exec {lockfd}>"$real_home/loom-judge/locks/build.lock" || fail "cannot open the build lock"
lw=0
until flock -n "$lockfd"; do
  [ "$maxwait" -gt 0 ] && [ "$lw" -ge "$maxwait" ] && fail "box busy: build lock held for ${lw}s"
  [ $((lw % 60)) -eq 0 ] && echo "BUILD-WAIT another run is building, waited ${lw}s"
  sleep 5
  lw=$((lw + 5))
done
echo "BUILD-LOCK held after ${lw}s"

echo "STEP 1 pnpm install --frozen-lockfile"
nice -n 10 pnpm install --frozen-lockfile >"$dir/install.log" 2>&1 || { tail -n 40 "$dir/install.log"; fail "pnpm install"; }
echo "PASS pnpm install ($(grep -c . "$dir/install.log") log lines)"

echo "STEP 2 pnpm pack:npm"
nice -n 10 pnpm pack:npm >"$dir/pack.log" 2>&1 || { tail -n 60 "$dir/pack.log"; fail "pnpm pack:npm"; }
tgz=$(ls "$dir"/loomctl-*.tgz 2>/dev/null | head -n 1)
[ -n "$tgz" ] || fail "pack:npm produced no loomctl-*.tgz"
echo "PASS pack:npm -> $(basename "$tgz") ($(stat -c %s "$tgz") bytes)"
flock -u "$lockfd"

echo "STEP 3 npm install --global --prefix <run>/prefix"
nice -n 10 npm install --global --prefix "$dir/prefix" "$tgz" >"$dir/npm-install.log" 2>&1 || { tail -n 60 "$dir/npm-install.log"; fail "npm install --global"; }
[ -x "$dir/prefix/bin/loom" ] || fail "no loom bin under the prefix"
echo "PASS npm i -g into the prefix ($(grep -ci 'warn' "$dir/npm-install.log") npm warn lines)"
grep -i 'warn\|gyp ERR' "$dir/npm-install.log" | head -n 20

chmod +x scripts/linux-smoke/fake-claude.mjs
node scripts/linux-smoke/box-drive.mjs "$dir" "$port"
rc=$?
[ "$rc" -eq 0 ] || echo "SMOKE-FAIL box-drive exit $rc"
exit "$rc"
