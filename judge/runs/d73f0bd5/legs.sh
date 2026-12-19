#!/usr/bin/env bash
# The box legs of card d73f0bd5, one script, no host paths. Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg>
#   legs: fmt, clippy, test, xtask, slice, slice-intree, unit-red, lock-guard-red, stale, stale-unlocked, stale-unlocked-2
#
# The directory of this script holds `src.tar` (`git -c core.autocrlf=false -c core.eol=lf archive --format=tar <sha>`, uploaded by box.sh). Every leg extracts the
# archive into its own `tree-<leg>/` (a variant leg first patches that copy, never the uploaded sha), then `git init && git add -A && git commit`, the same
# snapshot method as judge/ci/box-phases.sh, so HEAD is the tree as shipped, patch included. Every leg first prints `# source sha`, the REAL commit id read from the archive
# (`git get-tar-commit-id`), and exits 9 when it is not the sha passed in. Every command is echoed as `+ <cmd>` before it runs. MemAvailable must be at least 6815744 kB (exit 3).
#
# stale:          the copy's loom-gateway/Cargo.toml names `itoa = "1"` (already in Cargo.lock, so no network) and Cargo.lock is left as shipped, i.e. stale. `cargo xtask ci` must go RED.
# stale-unlocked: the same stale copy, and `--locked` is dropped, in the COPY ONLY, from the cargo alias, `cargo metadata` and the workspace check. The unlocked step rewrites the lock,
#                 the isolated locked checks pass on the repaired lock, and the end-of-run lock guard must be what goes RED.
set -u
SHA=${1:?sha}; LEG=${2:?leg}
D=$(cd "$(dirname "$0")" && pwd)
export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo
export PATH=$CARGO_HOME/bin:$PATH TMPDIR=$D/t CARGO_TARGET_DIR=$D/target
mkdir -p "$TMPDIR"
T=$D/tree-$LEG
MIN_KB=6815744

say() { printf '%s\n' "$*"; }
run() { say "+ $*"; "$@"; }
ram() {
  local kb; kb=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  say "# MemAvailable=${kb}kB min=${MIN_KB}kB"
  [ "$kb" -ge "$MIN_KB" ] || { say "RAM-GATE-REFUSED"; exit 3; }
}
replace() { # file old new: exactly one occurrence, else BAD-PATCH
  FILE=$1 OLD=$2 NEW=$3 node -e 'const fs=require("fs");const t=fs.readFileSync(process.env.FILE,"utf8");const n=t.split(process.env.OLD).length-1;if(n!==1){console.log("BAD-PATCH occurrences="+n+" file="+process.env.FILE);process.exit(3)}fs.writeFileSync(process.env.FILE,t.replace(process.env.OLD,()=>process.env.NEW))'|| exit 3
}
prep() {
  local real; real=$(git get-tar-commit-id < "$D/src.tar")
  say "# source sha (git get-tar-commit-id of the uploaded archive): $real"
  [ "$real" = "$SHA" ] || { say "SOURCE-SHA-MISMATCH passed=$SHA"; exit 9; }
  say "# leg: $LEG"
  say "# $(rustc --version 2>&1 | head -1)"
  rm -rf "$T"; mkdir "$T" && tar -x -f "$D/src.tar" -C "$T" || { say "PREP-FAILED"; exit 9; }
  case $LEG in
    stale-unlocked-2)
      # the lock guard snapshots Cargo.lock after the alias and `cargo metadata` have run, so a rewrite by those is out of its sight (they carry --locked for that). To see the guard itself
      # catch a step: patch the workspace check unlocked in the COPY, build xtask on the FRESH lock, only then make the lock stale, and run the built binary directly (no alias)
      replace "$T/xtask/src/cargo_runs.rs" '"check", "--locked", "--workspace"' '"check", "--workspace"'
      (cd "$T" && run nice -n 10 cargo build --locked -j 4 -p xtask) || { say "XTASK-BUILD-FAILED"; exit 5; }
      say "# patched copy: --locked dropped from the workspace check only; xtask built on the fresh lock" ;;
  esac
  case $LEG in
    stale|stale-unlocked|stale-unlocked-2)
      replace "$T/crates/loom-gateway/Cargo.toml" 'httpdate = "1"' 'httpdate = "1"
itoa = "1"'
      say "# patched copy: crates/loom-gateway/Cargo.toml gains itoa = \"1\"; Cargo.lock untouched (stale)" ;;
  esac
  case $LEG in
    lock-guard-red)
      replace "$T/xtask/src/lock_guard.rs" 'if before == after {' 'if true {'
      say "# patched copy: the lock guard's verdict always passes" ;;
  esac
  case $LEG in
    unit-red)
      replace "$T/xtask/src/cargo_runs.rs" '"clippy", "--locked", "--workspace"' '"clippy", "--workspace"'
      say "# patched copy: --locked dropped from the clippy argument builder" ;;
  esac
  case $LEG in
    stale-unlocked)
      replace "$T/.cargo/config.toml" 'run --locked --quiet' 'run --quiet'
      replace "$T/xtask/src/cargo_runs.rs" '"check", "--locked", "--workspace"' '"check", "--workspace"'
      replace "$T/xtask/src/metadata.rs" '"metadata", "--locked",' '"metadata",'
      say "# patched copy: --locked dropped from the alias, cargo metadata and the workspace check" ;;
  esac
  (cd "$T" && git init -q && git add -A 2>/dev/null && git -c user.name=judge -c user.email=judge@localhost -c commit.gpgsign=false commit -q -m "box run snapshot") || { say "SNAPSHOT-FAILED"; exit 9; }
  say "# Cargo.lock sha256 at HEAD: $(cd "$T" && git show HEAD:Cargo.lock | sha256sum | cut -d' ' -f1)"
}

case $LEG in
  fmt) ram; prep; (cd "$T" && run cargo fmt --all --check); say "EXIT=$?" ;;
  clippy) ram; prep; (cd "$T" && run nice -n 10 cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings); say "EXIT=$?" ;;
  test) ram; prep; (cd "$T" && run nice -n 10 cargo test -j 4 --locked --workspace -- --test-threads=4); say "EXIT=$?" ;;
  xtask) ram; prep; (cd "$T" && run nice -n 10 cargo xtask ci -j 4); c=$?; say "# Cargo.lock sha256 after the run: $(cd "$T" && sha256sum Cargo.lock | cut -d' ' -f1)"; say "EXIT=$c" ;;
  slice-intree)
    # the binary must sit under the tree's own target/ (discover.rs finds the umbrella package from the binary's directory)
    unset CARGO_TARGET_DIR
    ram; prep
    (cd "$T" && run nice -n 10 cargo build --locked -j 4 -p loom && run nice -n 10 pnpm install --frozen-lockfile && run nice -n 10 pnpm --filter @loom/shared build && run nice -n 10 pnpm --filter @loom/daemon build && run nice -n 10 node judge/tools/slice-compare.mjs --candidate "[\"$T/target/debug/loom\"]"); say "EXIT=$?" ;;
  unit-red)
    ram; prep
    (cd "$T" && run nice -n 10 cargo test -p xtask --locked -j 4 -- locked); say "EXIT=$?" ;;
  lock-guard-red)
    ram; prep
    (cd "$T" && run nice -n 10 cargo test -p xtask --locked -j 4 -- lock_guard); say "EXIT=$?" ;;
  stale-unlocked-2)
    ram; prep
    export CARGO_NET_OFFLINE=true
    (cd "$T" && run nice -n 10 "$CARGO_TARGET_DIR/debug/xtask" ci -j 4); c=$?
    say "# Cargo.lock sha256 after the run: $(cd "$T" && sha256sum Cargo.lock | cut -d' ' -f1)"
    say "# git status of the copy after the run:"; (cd "$T" && git status --short)
    say "EXIT=$c" ;;
  slice)
    ram; prep
    (cd "$T" && run nice -n 10 cargo build --locked -j 4 -p loom && run nice -n 10 pnpm install --frozen-lockfile && run nice -n 10 pnpm --filter @loom/shared build && run nice -n 10 pnpm --filter @loom/daemon build && run nice -n 10 node judge/tools/slice-compare.mjs --candidate "[\"$CARGO_TARGET_DIR/debug/loom\"]"); say "EXIT=$?" ;;
  stale|stale-unlocked)
    ram; prep
    export CARGO_NET_OFFLINE=true
    (cd "$T" && run nice -n 10 cargo xtask ci -j 4); c=$?
    say "# Cargo.lock sha256 after the run: $(cd "$T" && sha256sum Cargo.lock | cut -d' ' -f1)"
    say "# git status of the copy after the run:"; (cd "$T" && git status --short)
    say "EXIT=$c" ;;
  cleanup) rm -rf "$D" ;;
  *) say "UNKNOWN-LEG $LEG"; exit 2 ;;
esac
