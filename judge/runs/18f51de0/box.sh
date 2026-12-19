#!/usr/bin/env bash
# One box leg of card 18f51de0 from this host: uploads `git archive <sha>` and legs.sh to ~/loom-judge/r-18f51de0-<round> on judgebox (once per round),
# then runs the leg through gated-run, scrubbed, into <log>.
#
#   KH=<known_hosts file under your own run dir> box.sh <40-hex sha> <round> <leg> <log> [leg args ...]
#   box.sh <sha> <round> cleanup      removes the round's directory on the box
#   KH=... box.sh <sha> <round> fetch <local dir>   copies the box's out/ directory (the generated tool definitions) into <local dir>
set -u
SHA=${1:?sha}; ROUND=${2:?round}; LEG=${3:?leg}; shift 3
: "${KH:?set KH to a known_hosts path under your own scratch dir}"
RUN=loom-judge/r-18f51de0-$ROUND
SSH=(ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox)
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT" || exit 2
if [ "$LEG" = cleanup ]; then "${SSH[@]}" "rm -rf \$HOME/$RUN"; exit $?; fi
if [ "$LEG" = fetch ]; then
  DEST=${1:?local dir}
  [ -n "$DEST" ] || exit 2
  mkdir -p "$DEST" && cd "$DEST" && "${SSH[@]}" "tar -c -C \$HOME/$RUN/out ." | tar -x
  exit $?
fi
LOG=${1:?log}; shift
if ! "${SSH[@]}" "test -f \$HOME/$RUN/src.tar"; then
  git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p \$HOME/$RUN && cat > \$HOME/$RUN/src.tar" || exit 2
  git show "$SHA:judge/runs/18f51de0/legs.sh" | "${SSH[@]}" "cat > \$HOME/$RUN/legs.sh" || exit 2
fi
exec node judge/tools/gated-run.mjs --remote judgebox "$LOG" -- ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox "bash \$HOME/$RUN/legs.sh $SHA $LEG $*"
