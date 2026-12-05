#!/bin/bash
# Inside WSL: build.sh <tree-name>
set -e
cd "$HOME/0676103d-r11/$1" || exit 1
pnpm install --frozen-lockfile
pnpm build
