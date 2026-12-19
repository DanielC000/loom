#!/usr/bin/env bash
# The box legs of card 18f51de0, one script, no host paths. Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg> [mutant id ...]
#   legs: defs, defs-check, defs-mutants, mcp, fmt, fmtpatch, clippy, test, xtask, mutants
#
# The directory of this script holds `src.tar` (`git -c core.autocrlf=false -c core.eol=lf archive --format=tar <sha>`, made and uploaded by box.sh, so the tree has LF
# endings whatever the uploading host's autocrlf is) and receives `tree/` (the extracted archive, `git init && git add -A`)
# and `out/` (the tool definitions `defs` generates). Every leg first prints `# source sha`, the REAL commit id read from the archive itself
# (`git get-tar-commit-id`), and exits 9 when it is not the sha passed in. Every command is echoed as `+ <cmd>` before it runs.
# MemAvailable must be at least 6815744 kB (exit 3 otherwise); everything runs under nice 10. The mutant runner is card cc7649ae's, unchanged.
set -u
SHA=${1:?sha}; LEG=${2:?leg}; shift 2
D=$(cd "$(dirname "$0")" && pwd)
T=$D/tree
export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo
export PATH=$CARGO_HOME/bin:$PATH TMPDIR=$D/t
mkdir -p "$TMPDIR"
MIN_KB=6815744

say() { printf '%s\n' "$*"; }
run() { say "+ $*"; "$@"; }
ram() {
  local kb; kb=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  say "# MemAvailable=${kb}kB min=${MIN_KB}kB"
  [ "$kb" -ge "$MIN_KB" ] || { say "RAM-GATE-REFUSED"; exit 3; }
}
tree_hashes() {
  say "tree-hash-1 (sha1 of git ls-files -s): $(cd "$T" && git ls-files -s | sha1sum | cut -d' ' -f1)"
  say "tree-hash-2 (sha256 of sorted per-file sha256 of crates/**/*.rs): $(cd "$T" && find crates -name '*.rs' -print0 | sort -z | xargs -0 sha256sum | cut -d' ' -f1 | sort | sha256sum | cut -d' ' -f1)"
}

prep() {
  if [ ! -d "$T" ]; then
    mkdir "$T" && tar -x -f "$D/src.tar" -C "$T" && (cd "$T" && git init -q && git add -A 2>/dev/null) || { say "PREP-FAILED"; exit 9; }
  fi
  local real; real=$(git get-tar-commit-id < "$D/src.tar")
  say "# source sha (git get-tar-commit-id of the uploaded archive): $real"
  [ "$real" = "$SHA" ] || { say "SOURCE-SHA-MISMATCH passed=$SHA"; exit 9; }
  say "# leg: $LEG  args: $*"
  say "# $(rustc --version 2>&1 | head -1)"
}

build_reference() {
  [ -f "$T/packages/daemon/dist/index.js" ] && return 0
  (cd "$T" && run nice -n 10 pnpm install --frozen-lockfile && run nice -n 10 pnpm build) || { say "BUILD-FAILED"; exit 5; }
}

case $LEG in
  defs) ram; prep; build_reference; (cd "$T" && run nice -n 10 node judge/tools/mcp-tool-defs.mjs --out-dir "$D/out"); say "EXIT=$?"; (cd "$D/out" && sha256sum ./*.json) ;;
  defs-check) ram; prep; build_reference; (cd "$T" && run nice -n 10 node judge/tools/mcp-tool-defs.mjs --check); say "EXIT=$?" ;;
  defs-mutants)
    # Asset mutants: one byte of a committed asset changes, and `--check` must report DRIFT (exit 1); the asset is restored and checked clean after.
    ram; prep; build_reference
    A=$T/crates/loom-mcp/assets
    for spec in 'tools-setup.json|Soft-archive a project by id|Soft-archive a project by ID|dm01' 'tools-orchestration-manager.json|READ `hostOutcome` BEFORE|READ `hostOutcome` AFTER|dm02' 'tools-orchestration-worker.json|"name": "park_me"|"name": "park_me2"|dm03'; do
      IFS='|' read -r file old new id <<< "$spec"
      cp "$A/$file" "$D/$file.orig"
      OLD=$old NEW=$new FILE=$A/$file node -e 'const fs=require("fs");const t=fs.readFileSync(process.env.FILE,"utf8");const n=t.split(process.env.OLD).length-1;if(n!==1){console.log("BAD-SPEC occurrences="+n);process.exit(3)}fs.writeFileSync(process.env.FILE,t.replace(process.env.OLD,()=>process.env.NEW))' || { say "$id BAD-SPEC"; continue; }
      (cd "$T" && node judge/tools/mcp-tool-defs.mjs --check > "$D/$id.out" 2>&1); code=$?
      grep -h "DRIFT\|SAME" "$D/$id.out"
      say "$id: $file '$old' -> '$new' check-exit=$code $([ $code = 1 ] && echo KILLED || echo SURVIVED)"
      cp "$D/$file.orig" "$A/$file"
    done
    (cd "$T" && node judge/tools/mcp-tool-defs.mjs --check); say "RESTORED-CHECK-EXIT=$?" ;;
  mcp)
    ram; prep
    (cd "$T" && run cargo fmt --all --check); say "FMT-EXIT=$?"
    (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked -p loom-mcp -p loom-store --all-targets -- -D warnings); say "CLIPPY-EXIT=$?"
    (cd "$T" && run nice -n 10 cargo test -j 4 --locked -p loom-mcp -p loom-store -- --test-threads=4); say "TEST-EXIT=$?" ;;
  fmtpatch)
    ram; prep; mkdir -p "$D/out"
    (cd "$T" && run cargo fmt --all && git diff > "$D/out/fmt.patch"); say "EXIT=$?"; wc -l "$D/out/fmt.patch" ;;
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  test) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked --workspace -- --test-threads=4); say "EXIT=$?" ;;
  xtask) ram; prep; (cd "$T" && run nice -n 10 cargo xtask ci); say "EXIT=$?" ;;
  mutants)
    ram; prep
    say "TREE BEFORE"; tree_hashes
    (cd "$T" && node judge/runs/cc7649ae/mutate.mjs judge/runs/18f51de0/mutants.json "$@")
    say "TREE AFTER"; tree_hashes ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
