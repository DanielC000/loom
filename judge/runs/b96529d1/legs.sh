#!/usr/bin/env bash
# The box legs of card b96529d1, one script, no host paths. Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg> [arg ...]    legs: df, fmt, clippy, tests <package> <filter...>, mutant <patch-file> <package> <filter...>
#
# The directory of this script holds `src.tar` (`git archive <sha>`, uploaded) and receives `tree/` (the extracted archive, `git init && git add -A`).
# Every leg prints `# source sha` (git get-tar-commit-id of the archive) and exits 9 when it is not the sha passed in. `mutant` applies a patch that was
# uploaded beside this script, runs the named tests, then restores the tree with `git checkout` and prints TREE BEFORE / TREE AFTER, which must match.
# MemAvailable must be at least 6815744 kB. A mutant leg touches the files it mutates and the files it restores, so cargo (mtime-based) never reuses another mutant's build.
set -u
SHA=${1:?sha}; LEG=${2:?leg}; shift 2
D=$(cd "$(dirname "$0")" && pwd)
T=$D/tree
export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo
export PATH=$CARGO_HOME/bin:$PATH TMPDIR=$D/t
export CARGO_TARGET_DIR=$HOME/loom-judge/r-b96529d1-target
# A mutant leg builds mutated crates: it gets its own target so no normal leg can reuse them.
[ "$LEG" = mutant ] && export CARGO_TARGET_DIR=$HOME/loom-judge/r-b96529d1-mutant-target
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

case $LEG in
  df) say "# $(df -h "$HOME" | tail -1)"; say "# MemAvailable=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)kB"; say "EXIT=0" ;;
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  tests) ram; prep; PKG=${1:?package}; shift
        (cd "$T" && LOOM_TEST_NO_SKIP=1 run nice -n 10 cargo test -j 4 --locked -p "$PKG" --no-fail-fast -- --test-threads=4 "$@"); say "EXIT=$?" ;;
  mutant) ram; prep; PATCH=${1:?patch file name}; PKG=${2:?package}; shift 2
        say "TREE BEFORE"; tree_hashes
        (cd "$T" && run git apply -C1 --ignore-whitespace --check "$D/$PATCH" && run git apply -C1 --ignore-whitespace "$D/$PATCH" && git --no-pager diff --stat | tail -5 && git diff --name-only | xargs touch) || { say "PATCH-FAILED"; exit 6; }
        (cd "$T" && LOOM_TEST_NO_SKIP=1 run nice -n 10 cargo test -j 4 --locked -p "$PKG" --no-fail-fast -- --test-threads=4 "$@"); say "EXIT=$?"
        (cd "$T" && files=$(git diff --name-only) && run git checkout -- . && echo "$files" | xargs touch)
        say "TREE AFTER"; tree_hashes; (cd "$T" && say "GIT-DIFF-LINES=$(git diff | wc -l)") ;;
  cleanup-target) rm -rf "$HOME/loom-judge/r-b96529d1-target" "$HOME/loom-judge/r-b96529d1-mutant-target"; say "EXIT=$?" ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
