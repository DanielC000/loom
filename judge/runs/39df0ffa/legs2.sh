#!/usr/bin/env bash
# The box legs of card 39df0ffa, fix round, every cargo step through judge/ci/box-cargo-leg.sh (a fresh `tar -x -m` extraction per leg, so cargo never reuses a
# build of another leg's source). Runs on the Linux box beside the uploaded archive.
#
#   legs2.sh <40-hex sha> <leg> [arg ...]   legs: df, fmt, clippy, tests <package> <filter...>, mutant <patch-file> <package> <filter...>, cleanup-target
#
# The directory of this script holds `src.tar` (`git archive <sha>`), `box-cargo-leg.sh` and any uploaded patch. Every leg prints the archive's own commit id
# and exits 9 when it is not the sha passed in. A mutant leg applies its patch to the fresh tree with `git apply` and runs in the mutant-only target; the tree
# is never reused, so there is nothing to restore. Each leg ends with `EXIT-<leg>=<rc>` (the helper's own) and then `EXIT=<rc>`.
set -u
SHA=${1:?sha}; LEG=${2:?leg}; shift 2
D=$(cd "$(dirname "$0")" && pwd)
export TMPDIR=$D/t
mkdir -p "$TMPDIR"
TARGET=$HOME/loom-judge/r-39df0ffa-target
MUTANT_TARGET=$HOME/loom-judge/r-39df0ffa-mutant-target
say() { printf '%s\n' "$*"; }
real=$(git get-tar-commit-id < "$D/src.tar" 2>/dev/null || true)
say "# source sha (git get-tar-commit-id of the uploaded archive): $real"
[ "$LEG" = df ] || [ "$LEG" = cleanup-target ] || [ "$real" = "$SHA" ] || { say "SOURCE-SHA-MISMATCH passed=$SHA"; exit 9; }
say "# leg: $LEG  args: $*"
export LOOM_TEST_NO_SKIP=1
leg() { name=$1; tree=$2; target=$3; shift 3; bash "$D/box-cargo-leg.sh" "$name" "$D/src.tar" "$D/$tree" "$target" -- "$@"; rc=$?; say "EXIT=$rc"; }
case $LEG in
  df) say "# $(df -h "$HOME" | tail -1)"; say "# MemAvailable=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)kB"; say "EXIT=0" ;;
  cleanup-target) rm -rf "$TARGET" "$MUTANT_TARGET"; say "EXIT=$?" ;;
  fmt) leg fmt tree-fmt "$TARGET" cargo fmt --all --check ;;
  clippy) leg clippy tree-clippy "$TARGET" cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings ;;
  tests) PKG=${1:?package}; shift; leg tests tree-tests "$TARGET" cargo test -j 4 --locked -p "$PKG" --no-fail-fast -- --test-threads=4 "$@" ;;
  mutant) PATCH=${1:?patch file name}; PKG=${2:?package}; shift 2
          leg "mutant-$PATCH" tree-mutant "$MUTANT_TARGET" bash -c 'p=$1; shift; git apply -C1 --ignore-whitespace --check "$p" && git apply -C1 --ignore-whitespace --stat "$p" && git apply -C1 --ignore-whitespace "$p" || { echo PATCH-FAILED; exit 6; }; cargo test -j 4 --locked -p "$@"' mutant "$D/$PATCH" "$PKG" --no-fail-fast -- --test-threads=4 "$@" ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
