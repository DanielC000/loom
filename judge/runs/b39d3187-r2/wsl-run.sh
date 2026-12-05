#!/bin/bash
# usage: wsl-run.sh <tree-name> <tip-sha-from-windows-repo-archive-already-extracted>: installs, builds and runs the changed scenarios, then the non-batch round mutants, in ~/b39d3187-r2/<tree-name>
set -e; cd ~/b39d3187-r2 || exit 1
d=~/b39d3187-r2/$1; cd "$d" || exit 1
echo "tree=$1 tip $2 tree-sha $(cat ../$1.treesha) git $(git --version | cut -d' ' -f3) node $(node -v)"
echo "text files carrying CR: $(grep -rIl $'\r' . --exclude-dir=node_modules --exclude-dir=.git 2>/dev/null | head -20 | tr '\n' ' ')"
pnpm install --frozen-lockfile > ../$1.install.log 2>&1
pnpm build > ../$1.build.log 2>&1
set +e
node judge/run.mjs --filter "$(paste -sd, judge/runs/b39d3187-r2/changed-scen-ids.txt)" --jobs 1 --skip-notes-check
echo RUN-EXIT=$?
