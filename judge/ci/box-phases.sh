#!/usr/bin/env bash
# Usage: box-phases.sh <lock-dir> <free-kb> <box-run args...>     (cwd: the unpacked tree; runs under box-lane.sh's lane)
# The two phases of a box run, each re-checking the box's free RAM: the install+build, one lane at a time (its memory peak, one lane's need), then the judge (the need of the tree copies box-run plans, reserved for other admissions). The plan is read first, so an unplannable shape fails before any install or build.
set -u
locks=$1 need=$2
shift 2
lane=$(dirname "$0")/box-lane.sh
plan=$(node judge/ci/box-run.mjs "$@" --max-lanes "${BOX_MAX_LANES:-1}" --print-plan --out out) || exit $?
read -r lanes need_run reserve <<<"$plan"
# The archived tree has no .git, and the daemon reads "no .git" as a packaged install and omits what a checkout reports (gate_status's emittedBuild).
if [ ! -e .git ]; then
  git init -q && git add -A && git -c user.name=judge -c user.email=judge@localhost -c commit.gpgsign=false commit -q -m "box run snapshot" || exit $?
fi
bash "$lane" --exclusive "$locks" "$need" -- sh -c 'pnpm install --frozen-lockfile && pnpm build' || exit $?
BOX_RUN_RESERVE_KB=$reserve bash "$lane" --shared "$locks" "$need_run" -- node judge/ci/box-run.mjs "$@" --lanes "$lanes" --out out
