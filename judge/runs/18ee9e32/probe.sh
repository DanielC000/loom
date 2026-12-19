#!/bin/sh
# Run by leg.sh's `probe` leg inside the uploaded tree on the box: the real `loom` binary, a scrubbed environment (`env -i`) and a fake HOME under
# the run's TMPDIR, never a real home. Every case names a scratch home through the daemon stamp, so no case can reach the account's real home even
# if the refusal were missing. Each refusal case must exit 1 with EXACTLY the refusal line on stderr and leave the home as it was.
set -u
cargo build --locked -j 4 -p loom || exit 1
BIN=$PWD/target/debug/loom
P=$(mktemp -d "$TMPDIR/probe-XXXXXX")
H=$P/home
mkdir -p "$H"
fail=0

line() {
  printf '[boot] REFUSING to start: this process runs inside a Loom agent session (%s is set) and LOOM_HOME resolves to a real Loom home (%s). Starting a daemon here would touch the live home'"'"'s records. Set LOOM_HOME to a throwaway directory (and LOOM_PORT to a free port); to deliberately run on the real home set LOOM_ALLOW_REAL_HOME_IN_SESSION=1 (human-only).\n' "$1" "$2"
}

refuses() {
  name=$1
  marker=$2
  home=$3
  shift 3
  env -i PATH="$PATH" HOME="$H" LOOM_PORT=0 "$@" timeout 20 "$BIN" > "$P/out.txt" 2> "$P/err.txt"
  rc=$?
  line "$marker" "$home" > "$P/want.txt"
  if [ "$rc" -eq 1 ] && cmp -s "$P/err.txt" "$P/want.txt"; then echo "PROBE $name: refused (exit 1, exact stderr line)"; else echo "PROBE $name: NOT REFUSED AS EXPECTED (exit $rc)"; fail=1; fi
}

for marker in LOOM_WORKTREE LOOM_SCRATCH_DIR LOOM_PROJECT_WORK_DIR; do
  rm -rf "$P/custom"
  refuses "stamped-home-$marker" "$marker" "$P/custom" "$marker=x" LOOM_HOME="$P/custom" LOOM_DAEMON_HOME="$P/custom"
  [ ! -e "$P/custom" ] && echo "PROBE stamped-home-$marker: home absent" || { echo "PROBE stamped-home-$marker: HOME WAS CREATED"; fail=1; }
done

mkdir "$P/real"
ln -s "$P/real" "$P/alias"
refuses symlink-to-the-stamped-home LOOM_WORKTREE "$P/alias" LOOM_WORKTREE=x LOOM_HOME="$P/alias" LOOM_DAEMON_HOME="$P/real"
[ -z "$(ls -A "$P/real")" ] && echo "PROBE symlink-to-the-stamped-home: home still empty" || { echo "PROBE symlink-to-the-stamped-home: HOME WAS WRITTEN"; fail=1; }

rm -rf "$P/custom"
env -i PATH="$PATH" HOME="$H" LOOM_PORT=0 LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 LOOM_WORKTREE=x LOOM_HOME="$P/custom" LOOM_DAEMON_HOME="$P/custom" LOOM_ALLOW_REAL_HOME_IN_SESSION=1 timeout 15 "$BIN" > "$P/out.txt" 2> "$P/err.txt"
if grep -q 'REFUSING to start' "$P/err.txt"; then echo "PROBE opt-in: REFUSED"; fail=1; elif [ -e "$P/custom/daemon.lock" ]; then echo "PROBE opt-in: booted and claimed the throwaway home"; else echo "PROBE opt-in: did not claim the home"; fail=1; fi

rm -rf "$P"
echo "PROBE-EXIT=$fail"
exit "$fail"
