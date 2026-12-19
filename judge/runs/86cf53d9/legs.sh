#!/usr/bin/env bash
# The box legs of card 86cf53d9, every cargo step through judge/ci/box-cargo-leg.sh (a fresh `tar -x -m` extraction per leg). Runs on the Linux box beside the uploaded archive.
#
#   legs.sh <40-hex sha> <leg> [arg ...]   legs: df, fmt, clippy, tests-contract, tests-gateway, mutant-contract <patch-file>, tests-engine, tests-loom, env-manifest, xtask, mutant-engine <patch-file>, mutant-loom <patch-file>, clean-round
#
# The directory of this script holds `src.tar` (`git archive <sha>` without judge/runs, which is 3 GB of logs no cargo leg reads), `box-cargo-leg.sh` and any uploaded
# patch. A leg prints the archive's own commit id and exits 9 when it is not the sha passed in. A mutant leg applies its patch to the fresh tree and runs in the
# mutant-only target; the tree is never reused, so there is nothing to restore. Each leg ends with `EXIT-<leg>=<rc>` (the helper's own) and then `EXIT=<rc>`.
set -u
SHA=${1:?sha}; LEG=${2:?leg}; shift 2
D=$(cd "$(dirname "$0")" && pwd)
export TMPDIR=$D/t
mkdir -p "$TMPDIR"
TARGET=$HOME/loom-judge/86cf53d9-target
MUTANT_TARGET=$HOME/loom-judge/86cf53d9-mutant-target
say() { printf '%s\n' "$*"; }
real=$(git get-tar-commit-id < "$D/src.tar" 2>/dev/null || true)
say "# source sha (git get-tar-commit-id of the uploaded archive): $real"
[ "$LEG" = df ] || [ "$LEG" = clean-round ] || [ "$real" = "$SHA" ] || { say "SOURCE-SHA-MISMATCH passed=$SHA"; exit 9; }
say "# leg: $LEG  args: $*"
export LOOM_TEST_NO_SKIP=1
leg() { name=$1; tree=$2; target=$3; shift 3; bash "$D/box-cargo-leg.sh" "$name" "$D/src.tar" "$D/$tree" "$target" -- "$@"; rc=$?; say "EXIT=$rc"; }
case $LEG in
  df) say "# $(df -h "$HOME" | tail -1)"; say "# MemAvailable=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)kB"; say "EXIT=0" ;;
  clean-round) rm -rf "$D" "$MUTANT_TARGET"; say "EXIT=$?" ;;
  fmt) leg fmt tree-fmt "$TARGET" cargo fmt --all --check ;;
  clippy) leg clippy tree-clippy "$TARGET" cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings ;;
  tests-loom) leg tests-loom tree-tests-loom "$TARGET" cargo test -j 4 --locked -p loom --no-fail-fast -- --test-threads=16 "$@" ;;
  tests-engine) leg tests-engine tree-tests-engine "$TARGET" cargo test -j 4 --locked -p loom-engine --no-fail-fast -- --test-threads=4 "$@" ;;
  tests-contract) leg tests-contract tree-tests-contract "$TARGET" cargo test -j 4 --locked -p loom-contract --no-fail-fast -- --test-threads=4 "$@" ;;
  tests-gateway) leg tests-gateway tree-tests-gateway "$TARGET" cargo test -j 4 --locked -p loom-gateway --lib --no-fail-fast -- --test-threads=4 "$@" ;;
  mutant-contract) PATCH=${1:?patch file name}; shift
          leg "mutant-contract-$PATCH" tree-mutant "$MUTANT_TARGET" bash -c 'p=$1; shift; git apply -C1 --ignore-whitespace --check "$p" && git apply -C1 --ignore-whitespace "$p" || { echo PATCH-FAILED; exit 6; }; cargo test -j 4 --locked -p loom-contract --test config_tiers --no-fail-fast -- --test-threads=4 "$@"' mutant "$D/$PATCH" "$@" ;;
  env-manifest) leg env-manifest tree-env-manifest "$TARGET" cargo test -j 4 --locked -p loom --test env_manifest -- --test-threads=4 ;;
  xtask) leg xtask tree-xtask "$TARGET" bash -c 'git init -q . && git add -A && cargo --locked xtask check' ;;
  mutant-engine) PATCH=${1:?patch file name}; shift
          leg "mutant-$PATCH" tree-mutant "$MUTANT_TARGET" bash -c 'p=$1; shift; git apply -C1 --ignore-whitespace --check "$p" && git apply -C1 --ignore-whitespace "$p" || { echo PATCH-FAILED; exit 6; }; cargo test -j 4 --locked -p loom-engine --lib --no-fail-fast -- --test-threads=4 "$@"' mutant "$D/$PATCH" "$@" ;;
  mutant-loom) PATCH=${1:?patch file name}; shift
          leg "mutant-loom-$PATCH" tree-mutant "$MUTANT_TARGET" bash -c 'p=$1; shift; git apply -C1 --ignore-whitespace --check "$p" && git apply -C1 --ignore-whitespace "$p" || { echo PATCH-FAILED; exit 6; }; cargo test -j 4 --locked -p loom --lib --no-fail-fast -- --test-threads=4 "$@"' mutant "$D/$PATCH" "$@" ;;
  *) say "unknown leg $LEG"; exit 2 ;;
esac
