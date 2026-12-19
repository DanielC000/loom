#!/usr/bin/env bash
# The box legs of card f948b2f7, one script, no host paths. Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg> [arg ...]    legs: hash, fmt, clippy, test, xtask, slice, attr <filter>, mutants <ids>
#
# The directory of this script holds `src.tar` (`git archive <sha>`, uploaded) and receives `tree/` (the extracted archive, `git init && git add -A`).
# Every leg prints `# source sha` (git get-tar-commit-id of the archive) and exits 9 when it is not the sha passed in. `attr` waits for a 1-minute load
# average below 6 and prints it before and after. `mutants` prints TREE BEFORE / TREE AFTER, which must match. MemAvailable must be at least 6815744 kB.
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
load1() { cut -d' ' -f1 /proc/loadavg; }
wait_load() {
  local i l
  for i in $(seq 1 60); do
    l=$(load1)
    if awk -v l="$l" 'BEGIN{exit !(l < 6)}'; then say "# load1=$l (< 6) after $i check(s)"; return 0; fi
    sleep 10
  done
  say "LOAD-GATE-REFUSED load1=$(load1)"; exit 4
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
slice() {
  (cd "$T" && run pnpm install --frozen-lockfile && run pnpm build && run nice -n 10 cargo build -j 4 --locked -p loom) || { say "BUILD-FAILED"; exit 5; }
  (cd "$T" && run nice -n 10 node judge/tools/slice-compare.mjs --candidate "$T/target/debug/loom"); say "SLICE-EXIT=$?"
}

case $LEG in
  hash) prep; tree_hashes ;;
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  fmtfix) ram; prep; (cd "$T" && run cargo fmt --all && git --no-pager diff --no-color > "$D/fmt.patch"); say "FMT-PATCH-BYTES=$(wc -c < "$D/fmt.patch")"; cat "$D/fmt.patch" ;;
  targeted) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked -p loom-store -p loom --lib --no-fail-fast -- schedules:: scheduler:: resume::tests::scheduled start_prompt:: wake:: questions::); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  test) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked --workspace --no-fail-fast -- --test-threads=4); say "EXIT=$?" ;;
  testall) ram; prep; say "# load1 before=$(load1)"
        (cd "$T" && LOOM_TEST_NO_SKIP=1 run nice -n 10 cargo test -j 4 --locked --workspace --no-fail-fast -- --test-threads=4); say "EXIT=$?"; say "# load1 after=$(load1)" ;;
  xtask) ram; prep; (cd "$T" && run nice -n 10 cargo xtask ci); say "EXIT=$?" ;;
  slice) ram; prep; slice ;;
  merged) ram; prep; say "# load1 start=$(load1)"
        (cd "$T" && run nice -n 10 cargo check --locked --workspace); say "CHECK-EXIT=$?"
        (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "CLIPPY-EXIT=$?"
        say "# load1 before test=$(load1)"
        (cd "$T" && LOOM_TEST_NO_SKIP=1 run nice -n 10 cargo test -j 4 --locked -p loom-store -p loom --no-fail-fast -- --test-threads=4); say "TEST-EXIT=$?"
        say "# load1 after=$(load1)" ;;
  attr) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked -p loom --lib --no-run) >/dev/null 2>&1
        wait_load; say "# load1 before=$(load1)"
        (cd "$T" && run nice -n 10 cargo test -j 4 --locked -p loom --lib -- "$@"); say "EXIT=$?"; say "# load1 after=$(load1)" ;;
  mutants) ram; prep; say "TREE BEFORE"; tree_hashes
        (cd "$T" && run node judge/tools/scheduler-mutate.mjs "$@"); say "EXIT=$?"
        say "TREE AFTER"; tree_hashes; (cd "$T" && git --no-pager diff --stat | tail -3; say "GIT-DIFF-LINES=$(git diff | wc -l)") ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
