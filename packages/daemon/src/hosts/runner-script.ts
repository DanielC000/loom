/**
 * The fixed, Loom-authored POSIX runner uploaded to a compute host (card 0e742b2a, design §4 "Run execution").
 * It is a constant: nothing agent-authored is ever concatenated into it, and every argument it takes is a hex id,
 * a bounded integer, a validated path or a base64 blob that is decoded into a FILE (never evaluated by the shell
 * that received it).
 *
 * Contract (what the daemon relies on):
 *  - `run`  takes a flock lane lock, waits (bounded) for the RAM floor, extracts the tar on stdin into a fresh lane
 *           dir, then starts the command in its OWN session/process group (setsid), with a minimal env. It streams
 *           the command's output on stdout. Its stderr carries only runner control lines (LOOM-*); the command's own
 *           stdout/stderr go to a log file, so a hostile build cannot forge a control line. THE VERDICT IS NEVER READ
 *           FROM THE STREAM: it is the `exit` marker file, fetched by `result`, which must carry this run id and tree sha.
 *  - `cancel` kills ONLY the recorded process group, after verifying the pid still carries this run's id in its
 *           environment. Never by name or port.
 *  - A dropped ssh link makes `run` kill its own group. A no-pty exec session gets NO SIGHUP from sshd, so `run` detects the loss
 *           itself: it heartbeats a control line to stderr (a dead session pipe raises SIGPIPE in the runner shell) and notices
 *           when its parent (sshd's session process) has gone. The daemon additionally sends `cancel` over a fresh session.
 *  - `cleanup` / `gc` refuse to delete anything unless the work dir carries the `.loom-host-root` marker.
 * No `${...}` and no backticks appear in the script body so it can live in a template literal unescaped.
 *
 * @decision 0e742b2a — never rely on a SIGHUP from sshd for the lost-link kill (the fixture used to fake one); keep the heartbeat and parent poll.
 */
import crypto from "node:crypto";

export const RUNNER_SCRIPT = String.raw`#!/bin/sh
# Loom compute-host runner. Daemon-authored; do not edit on the host.
set -u
cmd=$(printf '%s' "$1")
W=$2
case "$W" in /*) ;; *) echo "LOOM-ERR bad work dir" >&2; exit 64;; esac
case "$W" in *..*|*" "*) echo "LOOM-ERR bad work dir" >&2; exit 64;; esac

is_hex() { # $1 value, $2 length
  case "$1" in ""|*[!0-9a-f]*) return 1;; esac
  [ "$(printf %s "$1" | wc -c | tr -d ' ')" -eq "$2" ]
}
is_int() { case "$1" in ""|*[!0-9]*) return 1;; esac; return 0; }
# The ONE group-kill: $1 = signal name, $2 = the run's pgid (== its setsid leader pid). Numeric and > 1 only, never a name/pattern.
# No "--": dash's kill builtin rejects "kill -TERM -- -PID" ("Illegal number"), which silently left the group alive.
kill_group() {
  is_int "$2" && [ "$2" -gt 1 ] || return 1
  kill "-$1" "-$2" 2>/dev/null
}
alive() {
  s=$(ps -o stat= -p "$1" 2>/dev/null | tr -d " ")
  case "$s" in Z*) return 1;; "") kill -0 "$1" 2>/dev/null; return $?;; esac
  return 0
}
free_mb() {
  v=$(free_mb_raw); [ -n "$v" ] || v=0; echo "$v"
}
free_mb_raw() {
  if [ -r /proc/meminfo ]; then
    awk '/^MemAvailable:/ { printf "%d", $2/1024 }' /proc/meminfo
  else
    vm_stat 2>/dev/null | awk '/Pages free|Pages inactive|Pages speculative/ { gsub("\\.","",$NF); s+=$NF } END { printf "%d", s*4096/1048576 }'
  fi
}
decode() { base64 -d 2>/dev/null || base64 -D 2>/dev/null; }
path_with_prefix() { # $1 = base64 of the prefix list ("-" = none)
  out=$PATH
  if [ "$1" != "-" ]; then
    pfx=$(printf '%s' "$1" | decode)
    case "$pfx" in *[!A-Za-z0-9_./~:-]*) echo "LOOM-ERR bad path prefix" >&2; exit 64;; esac
    exp=""
    oldifs=$IFS; IFS=:
    for seg in $pfx; do
      case "$seg" in "~") seg=$HOME;; "~/"*) seg=$HOME/$(printf %s "$seg" | cut -c3-);; esac
      [ -n "$seg" ] && exp=$exp:$seg
    done
    IFS=$oldifs
    out=$(printf %s "$exp" | cut -c2-):$PATH
  fi
  printf %s "$out"
}
mark_root() { mkdir -p "$W/bin" "$W/locks" "$W/runs" && : > "$W/.loom-host-root"; }
require_root() { [ -f "$W/.loom-host-root" ] || { echo "LOOM-ERR work dir has no root marker; refusing" >&2; exit 66; }; }

do_run() {
  PARENT0=$PPID
  RUN=$3; LANES=$4; RAMMB=$5; WAIT=$6; TMO=$7; TREE=$8; PFX=$9
  shift 9
  CMD_B64=$1
  is_hex "$RUN" 32 && is_hex "$TREE" 40 && is_int "$LANES" && is_int "$RAMMB" && is_int "$WAIT" && is_int "$TMO" || { echo "LOOM-ERR bad args" >&2; exit 64; }
  mark_root || exit 65
  RUNDIR=$W/runs/$RUN
  printf 'LOOM-HOME=%s\n' "$HOME" >&2
  printf 'LOOM-HOSTNAME=%s\n' "$(hostname 2>/dev/null)" >&2
  printf 'LOOM-USER=%s\n' "$(id -un 2>/dev/null)" >&2
  deadline=$(( $(date +%s) + WAIT ))
  while :; do
    i=1
    while [ "$i" -le "$LANES" ]; do
      exec 9>"$W/locks/lane-$i.lock"
      if flock -n 9; then break 2; fi
      i=$((i+1))
    done
    if [ "$(date +%s)" -ge "$deadline" ]; then echo "LOOM-BUSY lane" >&2; exit 75; fi
    sleep 2
  done
  while [ "$(free_mb)" -lt "$RAMMB" ]; do
    if [ "$(date +%s)" -ge "$deadline" ]; then printf 'LOOM-BUSY ram free=%s\n' "$(free_mb)" >&2; exit 75; fi
    sleep 5
  done
  mkdir -p "$RUNDIR/src" "$RUNDIR/home" || exit 65
  printf '%s\n' "$RUN" > "$RUNDIR/run-id"
  if ! tar -x -f - -C "$RUNDIR/src"; then echo "LOOM-ERR extract failed" >&2; exit 70; fi
  printf '%s' "$CMD_B64" | decode > "$RUNDIR/cmd.sh" || { echo "LOOM-ERR bad command blob" >&2; exit 64; }
  # The decode fallback (base64 -D) can read the already-consumed stdin and succeed with an EMPTY file: never run an empty command.
  [ -s "$RUNDIR/cmd.sh" ] || { echo "LOOM-ERR bad command blob" >&2; exit 64; }
  cat > "$RUNDIR/wrap.sh" <<'LOOM_WRAP'
cd "$LOOM_SRC" || exit 98
sh "$LOOM_RUNDIR/cmd.sh"
st=$?
printf '%s %s %s\n' "$LOOM_HOST_RUN_ID" "$LOOM_TREE" "$st" > "$LOOM_RUNDIR/exit.tmp" && mv "$LOOM_RUNDIR/exit.tmp" "$LOOM_RUNDIR/exit"
exit $st
LOOM_WRAP
  NEWPATH=$(path_with_prefix "$PFX") || exit 64
  : > "$RUNDIR/log"
  # A no-pty ssh exec session gets NO SIGHUP from sshd when the link drops, and this shell never writes stdout itself (only the
  # head child does), so a trap alone never fires. The loop below therefore (1) writes a control line to stderr on every pass, so
  # a dead session pipe raises SIGPIPE in THIS shell, and (2) notices its own re-parenting when the session process is gone.
  PID=""; HUPPED=""
  on_hup() {
    # A signal that lands between the background launch and the PID assignment has no group to kill yet: remember it and act the moment PID is known, instead of exiting with the child orphaned.
    if [ -z "$PID" ]; then HUPPED=1; return 0; fi
    kill_group TERM "$PID"; sleep 2; kill_group KILL "$PID"
    exit 129
  }
  trap on_hup HUP INT TERM PIPE
  # Close fd 9 (the lane lock) for the child: an escaped, double-forked process must not hold the flock lane after this runner exits.
  env -i PATH="$NEWPATH" HOME="$RUNDIR/home" CI=1 TERM=dumb LANG=C.UTF-8 \
    LOOM_HOST_RUN_ID="$RUN" LOOM_TREE="$TREE" LOOM_SRC="$RUNDIR/src" LOOM_RUNDIR="$RUNDIR" \
    setsid sh "$RUNDIR/wrap.sh" < /dev/null > "$RUNDIR/log" 2>&1 9>&- &
  PID=$!
  if [ -n "$HUPPED" ]; then on_hup; fi
  printf '%s\n' "$PID" > "$RUNDIR/pid"
  printf 'LOOM-STARTED pid=%s\n' "$PID" >&2
  start=$(date +%s); off=0
  while :; do
    printf 'LOOM-HB\n' >&2
    cur=$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')
    if [ -n "$cur" ] && [ "$cur" != "$PARENT0" ]; then on_hup; fi
    sz=$(wc -c < "$RUNDIR/log" | tr -d ' ')
    if [ "$sz" -gt "$off" ]; then tail -c +$((off+1)) "$RUNDIR/log" | head -c $((sz-off)); off=$sz; fi
    alive "$PID" || break
    if [ $(( $(date +%s) - start )) -ge "$TMO" ]; then
      echo "LOOM-TIMEOUT" >&2
      kill_group TERM "$PID"; sleep 3; kill_group KILL "$PID"
      break
    fi
    sleep 1
  done
  sz=$(wc -c < "$RUNDIR/log" | tr -d ' ')
  if [ "$sz" -gt "$off" ]; then tail -c +$((off+1)) "$RUNDIR/log" | head -c $((sz-off)); fi
  kill_group KILL "$PID"
  exit 0
}

do_cancel() {
  RUN=$3
  is_hex "$RUN" 32 || { echo "LOOM-ERR bad args" >&2; exit 64; }
  require_root
  RUNDIR=$W/runs/$RUN
  [ -f "$RUNDIR/pid" ] || { echo "LOOM-CANCEL none"; exit 0; }
  PID=$(cat "$RUNDIR/pid"); is_int "$PID" || { echo "LOOM-CANCEL none"; exit 0; }
  [ "$(cat "$RUNDIR/run-id" 2>/dev/null)" = "$RUN" ] || { echo "LOOM-CANCEL mismatch"; exit 0; }
  alive "$PID" || { echo "LOOM-CANCEL gone"; exit 0; }
  if [ -r "/proc/$PID/environ" ]; then
    tr '\0' '\n' < "/proc/$PID/environ" | grep -qx "LOOM_HOST_RUN_ID=$RUN" || { echo "LOOM-CANCEL mismatch"; exit 0; }
  else
    ps eww -p "$PID" 2>/dev/null | grep -q "LOOM_HOST_RUN_ID=$RUN" || { echo "LOOM-CANCEL mismatch"; exit 0; }
  fi
  [ "$(ps -o pgid= -p "$PID" 2>/dev/null | tr -d ' ')" = "$PID" ] || { echo "LOOM-CANCEL mismatch"; exit 0; }
  kill_group TERM "$PID"; sleep 2
  # Unconditional: the leader may have exited while members of its group (a double-fork) are still alive.
  kill_group KILL "$PID"
  echo "LOOM-CANCEL killed"
}

do_result() {
  RUN=$3
  is_hex "$RUN" 32 || { echo "LOOM-ERR bad args" >&2; exit 64; }
  RUNDIR=$W/runs/$RUN
  if [ -f "$RUNDIR/exit" ] && [ "$(cat "$RUNDIR/run-id" 2>/dev/null)" = "$RUN" ]; then cat "$RUNDIR/exit"; else echo "LOOM-NO-EXIT"; fi
}

do_cleanup() {
  RUN=$3
  is_hex "$RUN" 32 || { echo "LOOM-ERR bad args" >&2; exit 64; }
  require_root
  RUNDIR=$W/runs/$RUN
  [ -d "$RUNDIR" ] || { echo "LOOM-CLEAN none"; exit 0; }
  if [ -f "$RUNDIR/pid" ] && alive "$(cat "$RUNDIR/pid")"; then echo "LOOM-CLEAN live"; exit 0; fi
  rm -rf "$RUNDIR" && echo "LOOM-CLEAN ok"
}

do_gc() {
  TTL=$3
  is_int "$TTL" || { echo "LOOM-ERR bad args" >&2; exit 64; }
  [ -d "$W/runs" ] || { echo "LOOM-GC 0"; exit 0; }
  require_root
  n=0
  for d in $(find "$W/runs" -mindepth 1 -maxdepth 1 -type d -mmin +"$TTL" 2>/dev/null); do
    if [ -f "$d/pid" ] && alive "$(cat "$d/pid")"; then continue; fi
    rm -rf "$d" && n=$((n+1))
  done
  echo "LOOM-GC $n"
}

do_probe() {
  PFX=$3
  mark_root 2>/dev/null
  NEWPATH=$(path_with_prefix "$PFX") || exit 64
  PATH=$NEWPATH; export PATH
  echo "now=$(date +%s)"
  echo "shell=$(command -v sh >/dev/null && echo posix)"
  for t in tar git node pnpm flock setsid base64 awk ps; do
    p=$(command -v $t 2>/dev/null); if [ -n "$p" ]; then echo "has_$t=1"; else echo "has_$t=0"; fi
  done
  echo "git_version=$(git --version 2>/dev/null | cut -d' ' -f3)"
  echo "node_version=$(node --version 2>/dev/null)"
  echo "pnpm_version=$(pnpm --version 2>/dev/null)"
  echo "free_ram_mb=$(free_mb)"
  echo "free_disk_mb=$(df -Pk "$W" 2>/dev/null | awk 'NR==2 { printf "%d", $4/1024 }')"
  if [ -w "$W" ]; then echo "work_writable=1"; else echo "work_writable=0"; fi
  echo "home=$HOME"
  echo "hostname=$(hostname 2>/dev/null)"
  echo "user=$(id -un 2>/dev/null)"
}

case "$cmd" in
  run) do_run "$@";;
  cancel) do_cancel "$@";;
  result) do_result "$@";;
  cleanup) do_cleanup "$@";;
  gc) do_gc "$@";;
  probe) do_probe "$@";;
  *) echo "LOOM-ERR unknown subcommand" >&2; exit 64;;
esac
`;

/** Content-addressed upload name: a changed runner is a different file, so a stale copy is never executed. */
export const RUNNER_SHA256 = crypto.createHash("sha256").update(RUNNER_SCRIPT).digest("hex");
export const RUNNER_HASH = RUNNER_SHA256.slice(0, 16);
/** Exact byte length of the script as uploaded (UTF-8): an existing file of this name is trusted only at this size (and hash, where the host has sha256sum). */
export const RUNNER_BYTES = Buffer.byteLength(RUNNER_SCRIPT);
