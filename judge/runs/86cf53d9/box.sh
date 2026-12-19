#!/usr/bin/env bash
# One box leg of card 86cf53d9 from this host: uploads `git archive <sha>` (without judge/runs), legs.sh and judge/ci/box-cargo-leg.sh to ~/loom-judge/86cf53d9-<round>
# on judgebox (once per round), then runs the leg through gated-run, scrubbed, into <log>.
#
#   KH=<known_hosts file under your own scratch dir> [PATCH=<local mutant patch>] box.sh <40-hex sha> <round> <leg> <log> [arg ...]
#   box.sh <sha> <round> cleanup      removes the round's directory on the box
set -u
SHA=${1:?sha}; ROUND=${2:?round}; LEG=${3:?leg}; shift 3
: "${KH:?set KH to a known_hosts path under your own scratch dir}"
RUN=loom-judge/86cf53d9-$ROUND
SSH=(ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox)
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT" || exit 2
if [ "$LEG" = cleanup ]; then "${SSH[@]}" "rm -rf \$HOME/$RUN"; exit $?; fi
LOG=${1:?log}; shift
if ! "${SSH[@]}" "test -f \$HOME/$RUN/src.tar"; then
  git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$SHA" -- . ':(exclude)judge/runs' | gzip -1 | "${SSH[@]}" "mkdir -p \$HOME/$RUN && gunzip > \$HOME/$RUN/src.tar" || exit 2
fi
for f in judge/runs/86cf53d9/legs.sh judge/ci/box-cargo-leg.sh; do
  git -c core.autocrlf=false -c core.eol=lf show "$SHA:$f" | "${SSH[@]}" "cat > \$HOME/$RUN/$(basename "$f")" || exit 2
done
if [ -n "${PATCH:-}" ]; then "${SSH[@]}" "cat > \$HOME/$RUN/$(basename "$PATCH")" < "$PATCH" || exit 2; fi
export MSYS2_ENV_CONV_EXCL=JUDGE_SCRUB_EXTRA_HOMES JUDGE_WSL_EXE=none JUDGE_SCRUB_EXTRA_HOMES="$("${SSH[@]}" 'echo $HOME')"
exec node judge/tools/gated-run.mjs --remote judgebox --min-kb 524288 --run-s 5400 "$LOG" -- ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox "bash \$HOME/$RUN/legs.sh $SHA $LEG $*"
