#!/usr/bin/env bash
# Usage (inside WSL, WSL_UTF8=1): wsl-run.sh setup <tar> <tipsha> <treesha> | scen | mut <ids>
# Everything lives under ~/58719103-r14/t-1; the tree is a NEW extraction of a git archive (autocrlf=false, eol=lf).
set -e
cd "$HOME/58719103-r14" || exit 1
export WSL_UTF8=1
ROOT="$HOME/58719103-r14"
D="$ROOT/t-1"
step="$1"; shift
case "$step" in
  setup)
    tar_file="$1"; tip="$2"; tree="$3"
    rm -rf "$D"; mkdir -p "$D"; cd "$D" || exit 1
    tar -x -f "$tar_file"
    {
      echo "tip=$tip tree=$tree"
      echo "node=$(node --version) git=$(git --version) pnpm=$(pnpm --version)"
      echo "text-file CR count: $(grep -rIlP '\r' --exclude-dir=node_modules . | wc -l)"
      free -m | head -2
    } > "$ROOT/header.txt"
    pnpm install --frozen-lockfile > "$ROOT/install.log" 2>&1
    pnpm build > "$ROOT/build.log" 2>&1
    echo "SETUP-DONE" >> "$ROOT/header.txt"
    ;;
  scen)
    cd "$D" || exit 1
    node judge/run.mjs --filter mcp-the-lead-list-all-tasks-records,mcp-a-solo-merge-confirm-refuses-a-card-title,mcp-a-card-retitled,mcp-a-worker-that-committed-to-a-branch-of-its-own --skip-notes-check > "$ROOT/scenarios.txt" 2>&1 || true
    echo "EXIT-DONE" >> "$ROOT/scenarios.txt"
    ;;
  mut)
    ids="$1"; name="$2"
    cd "$D" || exit 1
    node judge/mutants/run-mutants.mjs --only "$ids" --log-dir "$ROOT/mut-$name" > "$ROOT/mut-$name.txt" 2>&1 || true
    echo "EXIT-DONE" >> "$ROOT/mut-$name.txt"
    ;;
esac
