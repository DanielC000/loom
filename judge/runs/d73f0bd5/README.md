# Evidence, card d73f0bd5 (xtask ci runs every cargo step locked and guards Cargo.lock)

Box legs on judgebox (Linux) through `box.sh` and `legs.sh` (LF `git archive`, `git init && git add -A && git commit` snapshot as `judge/ci/box-phases.sh` does, `nice 10`, MemAvailable at least 6815744 kB). Windows was not run: this card changes xtask and docs only, and the Windows leg is `judge/ci/WINDOWS-LEG.md`'s job (a named gap). Each log prints the archive's own commit id.

## Final tip legs (`92f2e1a82`, logs `*-final2.txt`, `lock-guard-red.txt`, `stale-unlocked-2.txt`)

The end guard compares Cargo.lock's bytes read before the first cargo step (after `cargo metadata`) with its bytes after the last, instead of comparing with HEAD (HEAD made an uncommitted lock update fail with a message no step earned). Everything below `## Superseded` ran against the HEAD-comparing guard; its RED logs stay as the record, and `stale-unlocked-2.txt` is the one for the final guard.

| Log | Result |
| --- | --- |
| `fmt-final2.txt`, `clippy-final2.txt` (`--locked`), `test-final2.txt` (`cargo test --workspace --locked`), `xtask-final2.txt` (`cargo xtask ci -j 4`, lock hash equal before and after) | EXIT=0 each |
| `lock-guard-red.txt` | the guard's verdict forced to always pass in the copy: `only_identical_bytes_pass` and `a_missing_lock_cannot_be_snapshotted` both FAIL, EXIT=101 |
| `stale-unlocked-2.txt` | `--locked` dropped from the workspace check only, in the copy; xtask built on the fresh lock, then the lock made stale; the built binary run directly (no alias). The unlocked workspace check rewrote the lock, the isolated locked check passed, and the end guard went RED: `a step of this run rewrote Cargo.lock: 68171 bytes before, 68180 after, first difference at byte 24190`, EXIT=1, `M Cargo.lock` |

Blind spot, by design: the guard cannot see a rewrite made BEFORE xtask reads the lock (the cargo alias's own resolve, or `cargo metadata`), which is why both carry `--locked` (`stale.txt` below shows the locked alias stopping a stale lock). The old `stale-unlocked.txt` variant (alias unlocked) would now go GREEN under the byte-snapshot guard for that reason, so it was not re-run.

## Superseded: HEAD-comparing guard (`45a4a8148`, logs `*-final.txt` and `unit-red.txt`)

| Log | Result |
| --- | --- |
| `fmt-final.txt` | EXIT=0 |
| `clippy-final.txt` (`--locked`) | EXIT=0 |
| `test-final.txt` (`cargo test --workspace --locked`) | EXIT=0, xtask's new unit tests pass |
| `xtask-final.txt` (`cargo xtask ci -j 4`) | EXIT=0, Cargo.lock hash equal before and after |
| `unit-red.txt` | RED proof of the unit tests: in the copy only, `--locked` is dropped from the clippy argument builder; `cargo test -p xtask --locked -- locked` fails both `every_cargo_call_of_ci_is_locked` and `locked_comes_before_the_clippy_separator`, EXIT=101 |
| `slice-intree.txt` (tip `a535dbcc1`, source equal to the final tip's except one test assertion) | EXIT=0, 105 of 105 raw responses equal, git-backed phase OK. The loom binary is built under the tree's own `target/` |

## Earlier legs (tip `ae53251cc`, the commit that last changed xtask source other than a test assertion)

| Log | Tree | Result |
| --- | --- | --- |
| `fmt.txt`, `clippy.txt`, `test.txt`, `xtask.txt` | tip | EXIT=0 each |
| `stale.txt` | loom-gateway names `itoa = "1"`, Cargo.lock stale | EXIT=101 at the alias itself: `cannot update the lock file ... because --locked was passed`, before any xtask code runs |
| `stale-unlocked.txt` | the same stale copy; `--locked` dropped in the COPY from the alias, `cargo metadata` and the workspace check | EXIT=1: the unlocked step rewrote the lock, every locked check passed, the end guard went RED (`Cargo.lock differs from HEAD at the end of xtask ci`), `M Cargo.lock` |
| `stale-at-parent.txt` | parent `c46e1efe5` (before this card), same stale copy | EXIT=0: GREEN with a rewritten lock, the 54c1676e reproduction |
| `slice.txt` | `a75025ed6` | EXIT=1, 104 of 105 equal: `GET /api/version` differs (`0.32.0` vs `0.0.0`). This is the leg's own setup, not a product difference: that leg ran the binary from a `CARGO_TARGET_DIR` outside the tree, and `crates/loom/src/discover.rs` finds the umbrella package from the binary's directory, so it fell back to `0.0.0`. Kept as the record of that mistake; `slice-intree.txt` is the valid run |

The first `unit-red` run (not committed) used a `locked_comes_before_the_clippy_separator` assertion that also passed when `--locked` was absent (`None < Some`), so only one test failed; the assertion was fixed (`locked.is_some() && ...`) and `unit-red.txt` is the re-run where both fail.

Not covered: a stale lock that only the guard (not a locked step) could see on a tree with no `.git` (xtask refuses that earlier), and the fixture crate `xtask/fixtures/mint-absent`'s own lock.
