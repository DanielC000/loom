#!/bin/bash
# Run from the worktree root in Git Bash: extract.sh <tip> <tree-name>. Puts a fresh LF archive of <tip> into ~/0676103d-r11/<tree-name> inside WSL.
set -e
TIP="$1"
NAME="$2"
HERE="$(pwd)"
WSLHERE="/mnt/c${HERE#/c}"
git -c core.autocrlf=false -c core.eol=lf archive "$TIP" | MSYS_NO_PATHCONV=1 WSL_UTF8=1 wsl.exe -d Ubuntu-22.04 --cd '~' -- bash "$WSLHERE/judge/runs/0676103d-r11/wsl/untar.sh" "$NAME"
echo "tip-tree=$(git rev-parse "$TIP^{tree}")"
