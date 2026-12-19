#!/usr/bin/env bash
# One box leg of card b96529d1 through the shared runner judge/ci/box-cargo-leg.sh (a fresh `tar -x -m` extraction, the 40 GB and RAM floors, nice 10).
#   KH=<known_hosts under your scratch dir> [PATCH=<local patch>] box2.sh <40-hex sha> <round> <leg> <log> [leg args...]      legs: fmt clippy tests mutant
#   box2.sh <sha> <round> cleanup      removes the round's directory and both targets on the box
set -u
SHA=${1:?sha}; ROUND=${2:?round}; LEG=${3:?leg}; shift 3
: "${KH:?set KH}"
RUN=loom-judge/r-b96529d1-$ROUND
SSH=(ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox)
cd "$(git rev-parse --show-toplevel)" || exit 2
if [ "$LEG" = cleanup ]; then "${SSH[@]}" "rm -rf \$HOME/$RUN \$HOME/loom-judge/r-b96529d1-target \$HOME/loom-judge/r-b96529d1-mutant-target"; exit $?; fi
LOG=${1:?log}; shift
if ! "${SSH[@]}" "test -f \$HOME/$RUN/src.tar"; then
  git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p \$HOME/$RUN && cat > \$HOME/$RUN/src.tar" || exit 2
fi
for f in judge/ci/box-cargo-leg.sh judge/runs/b96529d1/legs2.sh; do git -c core.autocrlf=false -c core.eol=lf show "$SHA:$f" | "${SSH[@]}" "cat > \$HOME/$RUN/$(basename "$f")" || exit 2; done
if [ -n "${PATCH:-}" ]; then "${SSH[@]}" "cat > \$HOME/$RUN/$(basename "$PATCH")" < "$PATCH" || exit 2; fi
TARGET='$HOME/loom-judge/r-b96529d1-target'; [ "$LEG" = mutant ] && TARGET='$HOME/loom-judge/r-b96529d1-mutant-target'
export MSYS2_ENV_CONV_EXCL=JUDGE_SCRUB_EXTRA_HOMES JUDGE_WSL_EXE=none JUDGE_SCRUB_EXTRA_HOMES="$("${SSH[@]}" 'echo $HOME')"
exec node judge/tools/gated-run.mjs --remote judgebox --min-kb 524288 --run-s 5400 "$LOG" -- "${SSH[@]}" "bash \$HOME/$RUN/box-cargo-leg.sh $LEG \$HOME/$RUN/src.tar \$HOME/$RUN/tree $TARGET -- bash \$HOME/$RUN/legs2.sh $LEG $*"
