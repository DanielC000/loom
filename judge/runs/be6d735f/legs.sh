#!/usr/bin/env bash
# The box legs of card be6d735f, one script, no host paths. Runs on the Linux box beside the uploaded archive.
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
MUT=judge/runs/be6d735f/mutants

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

verdict_of() { # <log> -> sets RAN FAILED
  RAN=0; FAILED=0
  while read -r p f; do RAN=$((RAN + p + f)); FAILED=$((FAILED + f)); done < <(sed -n 's/^test result: [a-zA-Z]*\. \([0-9]*\) passed; \([0-9]*\) failed.*/\1 \2/p' "$1")
}

filter_of() { head -1 "$1" | sed 's/^# test: //' | tr -d '\r'; }

control() { # <filter>: the unmutated run must run tests and fail none
  local f=$1 log=$D/control.log
  say "== control (unmutated): $f"
  say "+ cargo test -j 4 --locked $f -- --test-threads=4"
  (cd "$T" && nice -n 10 cargo test -j 4 --locked $f -- --test-threads=4) > "$log" 2>&1
  verdict_of "$log"
  say "control ran=$RAN failed=$FAILED"
  [ "$RAN" -gt 0 ] && [ "$FAILED" -eq 0 ] || { tail -20 "$log"; say "CONTROL-FAILED"; exit 4; }
}

mutants() {
  local ids=("$@") f
  [ ${#ids[@]} -gt 0 ] || { say "no mutant ids given"; exit 2; }
  say "TREE BEFORE"; tree_hashes
  local filters=() id
  for id in "${ids[@]}"; do filters+=("$(filter_of "$(ls "$T/$MUT/$id"-*.diff | head -1)")"); done
  while IFS= read -r f; do control "$f"; done < <(printf '%s
' "${filters[@]}" | sort -u)
  for id in "${ids[@]}"; do
    local diff file filter before after log=$D/mutant.log
    diff=$(ls "$T/$MUT/$id"-*.diff | head -1)
    filter=$(filter_of "$diff")
    file=$(grep -m1 '^+++ ' "$diff" | sed 's#^+++ b/b/##' | tr -d '\r\n')
    cp "$T/$file" "$D/orig.rs"; before=$(sha256sum < "$T/$file")
    say "== $id  file=$file  filter=$filter"
    say "+ patch -p2 --binary < $(basename "$diff")"
    if ! (cd "$T" && patch -p2 --binary -s < "$diff"); then say "$id PATCH-FAILED"; cp "$D/orig.rs" "$T/$file"; continue; fi
    say "+ cargo test -j 4 --locked $filter -- --test-threads=4"
    (cd "$T" && nice -n 10 cargo test -j 4 --locked $filter -- --test-threads=4) > "$log" 2>&1
    verdict_of "$log"
    cp "$D/orig.rs" "$T/$file"; after=$(sha256sum < "$T/$file")
    [ "$before" = "$after" ] || say "RESTORE-MISMATCH $file"
    if grep -q 'could not compile\|^error\[' "$log"; then say "$id MISBUILT"
    elif [ "$RAN" -eq 0 ]; then say "$id NO-TESTS-RAN"
    elif [ "$FAILED" -gt 0 ]; then
      say "$id KILLED ran=$RAN failed=$FAILED"
      grep '^test .* FAILED' "$log" | head -4
      grep -m4 "panicked at\|^  left:\|^ right:" "$log"
    else say "$id SURVIVED ran=$RAN"; fi
  done
  say "TREE AFTER"; tree_hashes
}

slice() {
  (cd "$T" && run pnpm install --frozen-lockfile && run pnpm build && run nice -n 10 cargo build -j 4 --locked -p loom) || { say "BUILD-FAILED"; exit 5; }
  local bin=$T/target/debug/loom
  say "== slice compare"
  (cd "$T" && run nice -n 10 node judge/runs/be6d735f/slice-compare-projects.mjs --candidate "$bin"); say "SLICE-EXIT=$?"
  say "== slice control: one candidate row's body perturbed, must exit 1"
  (cd "$T" && run nice -n 10 node judge/runs/be6d735f/slice-compare-projects.mjs --candidate "$bin" --perturb-body > "$D/control-slice.log" 2>&1); say "CONTROL-EXIT=$?"; tail -5 "$D/control-slice.log"
}

case $LEG in
  hash) prep; tree_hashes ;;
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  test) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked -p loom-gateway -p loom-store -- --test-threads=4); say "EXIT=$?" ;;
  mutants) ram; prep; mutants "$@" ;;
  slice) ram; prep; slice ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
