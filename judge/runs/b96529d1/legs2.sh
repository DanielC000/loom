#!/usr/bin/env bash
# The command box-cargo-leg.sh runs inside the freshly extracted tree (cwd), no host paths.
#   legs2.sh <leg> <fmt | clippy | tests <package> [filter...] | mutant <patch-file> <package> [filter...]>
# A mutant leg applies the patch that was uploaded beside this script, runs the named tests, then reverses it.
set -u
LEG=${1:?leg}; shift
D=$(cd "$(dirname "$0")" && pwd)
export LOOM_TEST_NO_SKIP=1
files_hash() { find crates -name '*.rs' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1; }
case $LEG in
  fmt) echo "+ cargo fmt --all --check"; cargo fmt --all --check ;;
  clippy) echo "+ cargo clippy"; cargo clippy -j 4 --locked --workspace --all-targets -- -D warnings ;;
  tests) PKG=${1:?package}; shift; cargo test -j 4 --locked -p "$PKG" --no-fail-fast -- --test-threads=4 "$@" ;;
  mutant)
    PATCH=${1:?patch}; PKG=${2:?package}; shift 2
    echo "TREE BEFORE $(files_hash)"
    git apply -p1 --ignore-whitespace --check "$D/$PATCH" && git apply -p1 --ignore-whitespace "$D/$PATCH" || { echo "PATCH-FAILED"; exit 6; }
    cargo test -j 4 --locked -p "$PKG" --no-fail-fast -- --test-threads=4 "$@"; rc=$?
    git apply -p1 --ignore-whitespace -R "$D/$PATCH" || echo "REVERSE-FAILED"
    echo "TREE AFTER $(files_hash)"
    exit $rc ;;
  *) echo "unknown leg $LEG"; exit 2 ;;
esac
