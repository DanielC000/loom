#!/usr/bin/env bash
# One box leg of card d73f0bd5 from this host: uploads `git archive <sha>` and legs.sh to ~/loom-judge/r-d73f0bd5-<round> on judgebox (once per round),
# then runs the leg through gated-run, scrubbed, into <log>.
#
#   KH=<known_hosts file under your own scratch dir> box.sh <40-hex sha> <round> <leg> <log>
#   KH=... box.sh <sha> <round> cleanup      removes the round's directory on the box
set -u
SHA=${1:?sha}; ROUND=${2:?round}; LEG=${3:?leg}; shift 3
: "${KH:?set KH to a known_hosts path under your own scratch dir}"
RUN=loom-judge/r-d73f0bd5-$ROUND
SSH=(ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox)
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT" || exit 2
if [ "$LEG" = cleanup ]; then "${SSH[@]}" "rm -rf \$HOME/$RUN"; exit $?; fi
LOG=${1:?log}
if ! "${SSH[@]}" "test -f \$HOME/$RUN/src.tar"; then
  git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p \$HOME/$RUN && cat > \$HOME/$RUN/src.tar" || exit 2
  "${SSH[@]}" "cat > \$HOME/$RUN/legs.sh" < judge/runs/d73f0bd5/legs.sh || exit 2
fi
exec node judge/tools/gated-run.mjs --remote judgebox "$LOG" -- ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox "nice -n 10 bash \$HOME/$RUN/legs.sh $SHA $LEG"
