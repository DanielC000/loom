#!/usr/bin/env bash
# One judgebox leg of card 8e8e92ce: a fresh `git archive` of <commit> is streamed to ~/loom-judge/8e8e92ce-src-<sha> on the box (never a push, never this .git),
# then <remote command> runs there under nice, with TMPDIR and CARGO_TARGET_DIR inside ~/loom-judge (the target dir is kept between legs, which only saves rebuilds).
# Run it through the gate:
#   JUDGE_WSL_EXE=none JUDGE_SCRUB_EXTRA_HOMES=<box home> node judge/tools/gated-run.mjs --remote judgebox --min-kb 524288 --wait-s 570 --run-s 5400 <log> -- \
#     bash judge/runs/8e8e92ce/box-leg.sh <leg> <commit> <remote command...>
# BOX_PRE is a command prefix run in the extracted tree first; `cargo xtask ci` reads `git ls-files`, so its leg sets BOX_PRE='git init -q . && git add -A &&'.
set -u
leg=$1
commit=$2
shift 2
host=judgebox
box_ssh() {
  ssh -o LogLevel=ERROR -o UserKnownHostsFile="$LOOM_SCRATCH_DIR/known_hosts" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new -o BatchMode=yes -- "$host" "$@"
}
dir="\$HOME/loom-judge/8e8e92ce-src-${commit:0:12}"
git archive --format=tar "$commit" | box_ssh "rm -rf $dir && mkdir -p $dir && tar -x -C $dir" || { echo "EXIT-$leg=upload-failed"; exit 2; }
box_ssh "cd $dir && ${BOX_PRE:-} export TMPDIR=\$HOME/loom-judge/8e8e92ce-tmp CARGO_TARGET_DIR=\$HOME/loom-judge/8e8e92ce-target && mkdir -p \$TMPDIR \
  && echo 'judgebox run, commit $commit, leg $leg, fresh git archive, nice 10' && grep MemAvailable /proc/meminfo && nice -n 10 $*; rc=\$?; echo EXIT-$leg=\$rc; exit \$rc"
