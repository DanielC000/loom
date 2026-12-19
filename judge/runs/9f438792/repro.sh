#!/usr/bin/env bash
# Runs on the judge box (ssh judgebox 'bash -s -- <old|new>' < repro.sh), under ~/loom-judge only. Card 9f438792.
# Two crates, no network: a (lib, v() = "clean") and b (bin, prints a::v() and its own word). The fixture archive carries 2020 mtimes, like `git archive` of an old commit.
# Variant 1 (same crate): extract, build -> mutate a, build -> RE-EXTRACT, build. Variant 2 (cross crate): same, but after the re-extract only b is edited.
# `old` re-extracts with `tar -x`, `new` with `tar -x -m` (what box-cargo-leg.sh does). Each step prints what the built binary prints: `clean` or `mutant`.
set -u
mode=${1:?old|new}
case "$mode" in old) flags=-x ;; new) flags="-x -m" ;; *) echo "mode old|new"; exit 2 ;; esac
root=$HOME/loom-judge
lock=$root/9f438792-repro.lock
mkdir -p "$root" && mkdir "$lock" 2>/dev/null || { echo "LOCKED: another repro is running"; exit 3; }
base=$root/9f438792-repro-$mode
cleanup() { rm -rf -- "$base" "$lock"; }
trap cleanup EXIT
rm -rf -- "$base"; mkdir -p "$base/fx/a/src" "$base/fx/b/src" "$base/tree"
free_kb=$(df -k "$HOME" | awk 'NR==2 { print $4 }'); echo "DISK-FREE-KB $free_kb"
[ "$free_kb" -ge 41943040 ] || { echo "DISK floor (40 GB) not met"; echo "EXIT=99"; exit 99; }
mem_kb=$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo); echo "MEM MemAvailable: $mem_kb kB"
[ "$mem_kb" -ge 6815744 ] || { echo "RAM floor not met"; echo "EXIT=98"; exit 98; }
export RUSTUP_HOME=$root/tools/rustup CARGO_HOME=$root/tools/cargo PATH=$root/tools/cargo/bin:$PATH CARGO_TARGET_DIR=$base/target
cd "$base/fx" || exit 2
printf '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n' > Cargo.toml
printf '[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\n' > a/Cargo.toml
printf 'pub fn v() -> &'"'"'static str {\n    "clean"\n}\n' > a/src/lib.rs
printf '[package]\nname = "b"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\na = { path = "../a" }\n' > b/Cargo.toml
printf 'fn main() {\n    println!("{} b-word=b-orig", a::v());\n}\n' > b/src/main.rs
cargo generate-lockfile --offline >/dev/null 2>&1 || { echo "LOCKFILE-FAILED"; echo "EXIT=9"; exit 9; }
find . -exec touch -d 2020-01-01T00:00:00 {} +
tar -c -f "$base/A.tar" . || exit 9
cd "$base/tree" || exit 2
extract() { tar $flags -f "$base/A.tar" -C "$base/tree"; }
build() { cargo build --offline --locked -v 2>&1 | grep -E '^ *(Fresh|Dirty|Compiling) (a|b) ' | sed 's/^ */    cargo: /'; }
show() { echo "$1 -> $("$CARGO_TARGET_DIR/debug/b")"; }
tar -x -f "$base/A.tar" -C "$base/tree"
echo "== mode $mode ($flags on the re-extract)"
echo "-- variant 1: same crate"
build; show "step1 extract A, build"
sed -i 's/"clean"/"mutant"/' a/src/lib.rs
build; show "step2 mutate a, build"
extract
build; show "step3 re-extract A, build"
echo "-- variant 2: cross crate (after the re-extract only b is edited)"
sed -i 's/"clean"/"mutant"/' a/src/lib.rs
build; show "step4 mutate a, build"
extract
sed -i 's/b-orig/b-edit/' b/src/main.rs
build; show "step5 re-extract A, edit only b, build"
echo "EXIT=0"
