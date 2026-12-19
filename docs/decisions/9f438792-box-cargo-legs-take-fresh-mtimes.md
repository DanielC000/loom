# 9f438792: a box cargo leg extracts with fresh mtimes (`tar -x -m`), not `cargo clean -p`

## Problem

`git archive` stamps every file with the commit time. Cargo's freshness check for a workspace crate is mtime-based: a source file newer than the recorded build means rebuild. A later extract of the unmutated sha therefore looks OLDER than a target built from a mutated copy, and cargo reuses the mutated artifact. Round r5 of card 39df0ffa lost to it (its baseline ran an earlier mutant's code). Card 4deac1f1 hit the same failure in a normal leg (`judge/runs/4deac1f1/test-loom-session-r50-poisoned-target.txt`).

## Where the premise was wrong

The card named `ssh-run.mjs`. That tool serves the TS judge: a fresh `r-<tree>-<random>` dir per run and an in-tree build, so no target is reused. The cargo legs are per-card scripts (`judge/runs/<card>/leg.sh|legs.sh|box.sh`), each with its own extract and `CARGO_TARGET_DIR`. There was no shared Rust leg runner to fix.

## Decision

1. `judge/ci/box-cargo-leg.sh` is THE cargo-leg runner for new cards: it extracts with `tar -x -m` (mtime = extraction time), runs the disk (40 GB) and RAM floors, sets the cargo env and target, and prints `EXIT-<leg>=`. It also fails the leg (`STALE-MTIME`, exit 9) if any extracted file is older than five minutes, so the invariant is checked, not assumed.
2. `ssh-run.mjs` extracts with `tar -x -m` too (one flag; its trees were never reused, so this is consistency, not a repair).
3. Committed per-card scripts are left alone (history). Five of them (070dec1a, 2fe0d8a9, 300fcdd7, 86dda757, f7c02809) already touch every file before each leg.

## Why `-m` and not `cargo clean -p`

`-m` costs nothing and keeps registry dependency builds cached. `cargo clean -p <crate>` needs a list of every workspace crate (a stale list silently misses a new one) and deletes artifacts the leg could have kept. Measured cost of the touch on the full workspace (`judge/runs/9f438792/cost.txt`, box, `cargo test --no-run --workspace --locked -j 4`, nice 10): cold target 173 s (219 crates compiled), re-extract through the helper 109 s (the 15 workspace crates, 0 registry crates), untouched tree 4 s. So each leg pays about 105 s for the workspace crates; a leg that runs many mutants in one tree pays it once, not per mutant.

## Reproduction (`judge/runs/9f438792/repro-old.txt`, `repro-new.txt`)

Two-crate fixture, archive stamped 2020. Extract, build (`clean`), mutate `a`, build (`mutant`), re-extract, build:
- `tar -x`: step 3 prints `mutant` with `Fresh a` (stale artifact reused). Cross-crate variant: after the re-extract only `b` is edited, and `a` is still `Fresh`, printing `mutant`.
- `tar -x -m`: step 3 prints `clean` with `Dirty a ... has changed` and `Compiling a`; the cross-crate variant prints `clean`.

## Not covered

- A leg that restores a file by `cp -p`, a tar copy from an older tree, `rsync -t` or `touch -r` still hands back an old mtime; the helper's header names this. Restore with `git apply -R`, `git checkout --`, or a plain write.
- `ssh-run.mjs`'s own `-m` is checked by the box-side shape of the helper run and the stubbed selftest, not by a real ssh-run leg.
- Rust builds are mtime-fresh only on the platforms this runs on (Linux box); the Windows hosted legs are fresh per job.
- The audit of landed cards (`judge/runs/9f438792/AUDIT.md`) found no mutant log that reused an earlier mutant's crate; it reads only committed logs and cannot classify a `--quiet` run.
