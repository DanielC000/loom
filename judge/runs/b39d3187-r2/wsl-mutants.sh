#!/bin/bash
# usage: wsl-mutants.sh <tree-name>: installs and builds ~/b39d3187-r2/<tree-name>, then runs the round's mutants that need no batch (batch scenarios skip on git < 2.38)
set -e; cd ~/b39d3187-r2/$1 || exit 1
echo "tree=$1 tree-sha $(cat ../$1.treesha) git $(git --version | cut -d' ' -f3) node $(node -v)"
echo "text files carrying CR: $(grep -rIl $'\r' . --exclude-dir=node_modules --exclude-dir=.git | head -20 | tr '\n' ' ')"
pnpm install --frozen-lockfile > ../$1.install.log 2>&1
pnpm build > ../$1.build.log 2>&1
set +e
node judge/mutants/run-mutants.mjs --only m3706,m3707,m3712,m3713,m3714 --log-dir judge/runs/b39d3187-r2/mutants-wsl
echo RUN-EXIT=$?
