#!/bin/bash
# Inside WSL, tar on stdin: untar.sh <tree-name>. Creates a NEW tree under ~/0676103d-r11 (refuses an existing one) and records its git tree sha, CR count and tool versions.
set -e
D="$HOME/0676103d-r11/$1"
test ! -e "$D" || { echo "tree exists"; exit 1; }
mkdir -p "$D"
cd "$D" || exit 1
tar -x
git init -q
git -c core.autocrlf=false add -A
echo "tree=$(git write-tree)"
echo "CR=$(find . -type f -not -path './.git/*' -print0 | xargs -0 cat | tr -dc '\r' | wc -c)"
git --version
node --version
