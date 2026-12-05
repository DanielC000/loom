#!/bin/bash
# Inside WSL: judge.sh <tree-name> <cmd> [args...]; runs the command from the tree root.
set -e
cd "$HOME/0676103d-r11/$1" || exit 1
shift
"$@"
