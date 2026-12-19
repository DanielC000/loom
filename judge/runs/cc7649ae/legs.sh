#!/usr/bin/env bash
# The box legs of card cc7649ae, one script, no host paths. Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg> [mutant id ...]        legs: hash, fmt, clippy, test, mutants, slice
#
# Layout: the directory of this script holds `src.tar` (`git archive --format=tar <sha>`, uploaded) and receives `tree/` (the extracted archive,
# `git init && git add -A`). Every leg first prints `# source sha`, the REAL commit id read from the archive itself (`git get-tar-commit-id`),
# and exits 9 when it is not the sha passed in. TREE BEFORE and TREE AFTER are the two hashes below; they must match around a mutant run.
#   tree hash 1: sha1 of `git ls-files -s`            (the index listing: modes, blob ids, paths)
#   tree hash 2: sha256 of the sorted per-file sha256 of crates/**/*.rs
# Every command is echoed as `+ <cmd>` before it runs. MemAvailable must be at least 6815744 kB (exit 3 otherwise); everything runs under nice 10.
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

mutants() {
  say "TREE BEFORE"; tree_hashes
  (cd "$T" && node judge/runs/cc7649ae/mutate.mjs "${SPEC:-judge/runs/cc7649ae/mutants.json}" "$@")
  say "TREE AFTER"; tree_hashes
}

slice() {
  (cd "$T" && run pnpm install --frozen-lockfile && run pnpm build && run nice -n 10 cargo build -j 4 --locked -p loom) || { say "BUILD-FAILED"; exit 5; }
  local bin=$T/target/debug/loom
  say "== slice compare"
  (cd "$T" && run nice -n 10 node judge/runs/cc7649ae/slice-compare-projects.mjs --candidate "$bin"); say "SLICE-EXIT=$?"
  say "== slice control: one candidate row's body perturbed, must exit 1"
  (cd "$T" && run nice -n 10 node judge/runs/cc7649ae/slice-compare-projects.mjs --candidate "$bin" --perturb-body > "$D/control-slice.log" 2>&1); say "CONTROL-EXIT=$?"; tail -5 "$D/control-slice.log"
}

# judge <comma-separated scenario ids>: the named scenarios against the Rust binary, `JUDGE_TARGET=rust`.
scenarios() {
  (cd "$T" && run pnpm install --frozen-lockfile && run nice -n 10 cargo build -j 4 --locked -p loom) || { say "BUILD-FAILED"; exit 5; }
  (cd "$T" && JUDGE_DAEMON_CMD="$T/target/debug/loom" JUDGE_TARGET=rust run nice -n 10 node judge/run.mjs --scenario-id "$1"); say "JUDGE-EXIT=$?"
}

case $LEG in
  judge) ram; prep; scenarios "$1" ;;
  hash) prep; tree_hashes ;;
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  test) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked --workspace -- --test-threads=4); say "EXIT=$?" ;;
  xtask) ram; prep; (cd "$T" && run nice -n 10 cargo xtask check); say "EXIT=$?" ;;
  mutants) ram; prep; mutants "$@" ;;
  mutantsscn) ram; prep; (cd "$T" && run pnpm install --frozen-lockfile >/dev/null) || exit 5; SPEC=judge/runs/cc7649ae/mutants-scenarios.json mutants "$@" ;;
  mutants5b) ram; prep; SPEC=judge/runs/cc7649ae/mutants-5bb.json mutants "$@" ;;
  mutants5c) ram; prep; SPEC=judge/runs/cc7649ae/mutants-5bc.json mutants "$@" ;;
  mutants5d) ram; prep; SPEC=judge/runs/cc7649ae/mutants-5bd.json mutants "$@" ;;
  mutantstilde) ram; prep; (cd "$T" && run pnpm install --frozen-lockfile >/dev/null) || exit 5; SPEC=judge/runs/cc7649ae/mutants-scenarios-tilde.json mutants "$@" ;;
  slice) ram; prep; slice ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
