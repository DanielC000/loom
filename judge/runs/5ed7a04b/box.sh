#!/usr/bin/env bash
# KH=<known_hosts under your scratch> box.sh <40-hex sha> <log>   uploads git archive <sha> + the frozen test tree to judgebox and runs legs.sh check through gated-run
set -u
SHA=${1:?sha}; LOG=${2:?log}; : "${KH:?}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "box.sh: sha must be 40 lowercase hex" >&2; exit 2; }
RUN=loom-judge/r-5ed7a04b-${SHA:0:8}
SSH=(ssh -o LogLevel=ERROR -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new judgebox)
cd "$(git rev-parse --show-toplevel)" || exit 2
git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p \$HOME/$RUN && cat > \$HOME/$RUN/src.tar" || exit 2
git -c core.autocrlf=false -c core.eol=lf archive --format=tar v0.32.0 packages/daemon/test | "${SSH[@]}" "cat > \$HOME/$RUN/frozen.tar" || exit 2
git -c core.autocrlf=false -c core.eol=lf show "$SHA:judge/runs/5ed7a04b/legs.sh" | "${SSH[@]}" "cat > \$HOME/$RUN/legs.sh" || exit 2
node judge/tools/gated-run.mjs --remote judgebox "$LOG" -- "${SSH[@]}" "bash \$HOME/$RUN/legs.sh $SHA check"
rc=$?; "${SSH[@]}" "rm -rf \$HOME/$RUN"; exit $rc
