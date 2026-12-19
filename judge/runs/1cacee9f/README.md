# Card 1cacee9f: the loom-store worktree-wedge, merge-reconcile-wedge, stale-generation and watermark-skip records

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. The Linux legs are run here; the Windows runs are the Lead's (`windows-cargo-request.json`, folders `w-control`, `m10-mcase`, `m11-mprefix`). Round 1 production code: `9da1879c4`. Round 2 (review fixes: two clear race tests, trimmed module headers, a doc fix) production code: `cdac864db` (`crates` tree `56195334d`); the restore commit `cc773b9cc` has the same `crates` tree hash, and `git diff cdac864db cc773b9cc -- crates` is empty. Logs named `*-r2` belong to round 2 and ran on `cc773b9cc`; the round 1 logs ran on the commits named in their rows.

| Log | Commit | What it shows |
| --- | --- | --- |
| `check-1.txt` | `0286a1bac` | `cargo check --locked --workspace`: EXIT=0 (run first). |
| `fmt-1-red.txt` | `0286a1bac` | RED: seven spots not rustfmt-formatted. Fixed in `33bee22b7`. |
| `fmt-2.txt` | `33bee22b7` | `cargo fmt --all -- --check`: EXIT=0. |
| `clippy-1.txt` | `33bee22b7` | `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0. |
| `unit-1.txt` | `33bee22b7` | `loom-contract` (8 passed) and `loom-store` (54 passed) filtered to the new modules, `LOOM_TEST_NO_SKIP=1`. |
| `mutants-red-1.txt` | `9d69fe169` | The mutant tree (below): 12 tests FAILED, 42 passed, EXIT=101. |
| `check-final.txt`, `fmt-final.txt`, `clippy-final.txt` | `76eb416ee` | check, fmt, clippy `-D warnings`: EXIT=0. |
| `test-1-red.txt` | `76eb416ee` | `cargo test --workspace` (`LOOM_TEST_NO_SKIP=1`): ONE failure, `loom spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` ("the fixture never wrote its pid", `crates/loom/src/spawn/testing.rs:84`), EXIT=101. No `loom-contract` or `loom-store` test failed. |
| `test-2.txt` | `76eb416ee` | The same leg re-run on the same commit: 4665 passed, 0 failed, EXIT=0. |
| `xtask-final.txt` | `76eb416ee` | `cargo --locked xtask ci`: `xtask ci: ok`, EXIT=0. |
| `slice-1.txt` | `76eb416ee` | `judge/tools/slice-compare.mjs`: 105 raw responses equal, 0 differ; the git-backed phase OK. EXIT=0. The slice touches none of the new methods (nothing calls them yet), so this shows no regression, not coverage of them. |

## Windows runs (the Lead's, hosted `windows-2025`; collected with `--snapshot`)

| Folder | Snapshot | What it shows |
| --- | --- | --- |
| `w-control/` | `6d670db66` (the request `windows-cargo-request.json` at `2f85ff12f`) | Control. Windows: 60 passed, 0 failed, EXIT=0, all 14 expected tests ok (the 4 Windows-only ones among them). Linux: 62 passed, 0 failed; its 4 "missing" expected tests are the Windows-only ones. |
| `m10-mcase/` | `b4e10a158` | Windows-only mutant `mcase.patch` (`to_lowercase` replaced by `to_owned` in `norm_for_compare`), request `request-mutant.json`. KILLED: EXIT=101, 4 FAILED: `a_drive_root_loses_its_separator`, `case_and_separator_variants_of_one_directory_share_a_key`, `an_extended_length_form_and_its_plain_twin_share_a_key` and the store test `a_directory_that_differs_only_in_case_or_separator_is_the_same_one_on_windows`. |
| `m11-mprefix/` | `4f080ca9e` | Windows-only mutant `mprefix.patch` (no `fold_extended_prefix`). KILLED: EXIT=101, 2 FAILED: `an_extended_length_form_and_its_plain_twin_share_a_key` and the same store test. |

The Windows-only tests are therefore proven by a green control plus two Windows mutants, each killed by a named assertion (a failed assertion, not a build error). The staged downloads held the extra files `*.patch` and `request-mutant.json`, which `collect` refuses, so each mutant's two log files were put in a scratch folder first and collected from there; the patch and request files were copied by hand and compare equal to the staged ones. Not covered: no mutant on the trailing-separator strip, `/` to `\` folding, or the UNC branch of the prefix fold; a drive other than the working one is untested.

**The one red in `test-1-red.txt` is NOT shown to be pre-existing.** It is a test of the `loom` crate's claude-version probe (a fixture script that did not write its pid in time), in code this card does not touch, and it passed on an identical re-run of the same commit. I did not run it at the parent commit `d655c1ed6`, so it is an unexplained flake, not a proven pre-existing failure; the Reviewer should treat it as such.

## The production guard wins: nine split-closure mutants (DoD)

Each race test was shown RED against a mutant of the PRODUCTION `Store` method it covers, not against a hand-rolled write in the test. Each mutant rewrites one method so its read and its write are two `Store::call` jobs (`let rows = self.call(meta_blob::load::<T>).await?; ...; self.call(move |c| meta_blob::store(c, &next)).await?`), which is the lost-update shape. The nine patches are `mutants/m1` to `m9`; each is a diff of one method, and `git apply --cached --check` of each against `9da1879c4` alone passes. They were applied together in commit `9d69fe169`, run once (`mutants-red-1.txt`), and restored in `bf5b513e7`.

| Patch | Method broken | Test that failed under it |
| --- | --- | --- |
| `m1` | `worktree_wedge_record_attempt` | `racing_attempts_on_one_directory_are_all_counted`, `racing_attempts_on_distinct_directories_are_all_kept` |
| `m2` | `worktree_wedge_mark_needs_human` | `racing_parkings_have_exactly_one_flipper` |
| `m3` | `merge_reconcile_wedge_record_attempt` | `racing_attempts_on_one_session_are_all_counted`, `racing_attempts_on_distinct_sessions_are_all_kept` |
| `m4` | `merge_reconcile_wedge_mark_escalated` | `racing_escalations_have_exactly_one_flipper` |
| `m5` | `stale_generation_record_unresolved` | `racing_content_sightings_are_all_counted`, and `racing_sightings_of_distinct_sessions_are_all_kept` (its even sessions) |
| `m6` | `stale_generation_record_watermark_unresolved` | `racing_watermark_sightings_are_all_counted`, and the same distinct-sessions test (its odd sessions) |
| `m7` | `stale_generation_mark_escalated` | `racing_content_escalations_have_exactly_one_flipper` |
| `m8` | `stale_generation_mark_watermark_escalated` | `racing_watermark_escalations_have_exactly_one_flipper` |
| `m9` | `watermark_skip_record` | `racing_records_have_exactly_one_new` |

Why one combined run is per-method evidence: each race test calls only its own method for the race. A setup call it makes through another mutated method (a single, unraced call) cannot lose an update, so a failure is the raced method's. The twelve failures are exactly the twelve tests above and no other.

Round 2 adds the two blob clears (a split clear can lose another identity's concurrent record). Tests: N=16 mixed calls, 8 clears of one directory or session racing 8 attempts on distinct others; every other must be kept and the cleared one gone. Mutants `m12` and `m13` split the PRODUCTION clears into a load job and a store job; each applies alone to `cdac864db` (`git apply --cached --check`). Applied in `f56bffdaa`, run on the box: `mutants-red-1.txt` is round 1's; `mutants-red-2.txt` shows exactly two FAILED, EXIT=101, restored in `cc773b9cc`.

| Patch | Method broken | Test that failed under it |
| --- | --- | --- |
| `m12` | `worktree_wedge_clear` | `racing_clears_never_lose_another_directorys_attempt` |
| `m13` | `merge_reconcile_wedge_clear` | `racing_clears_never_lose_another_sessions_attempt` |

Round 2 legs on `cc773b9cc`: `fmt-r2.txt`, `clippy-r2.txt` (`-D warnings`), `xtask-r2.txt` all EXIT=0; `test-r2.txt` is `cargo test --workspace` (`LOOM_TEST_NO_SKIP=1`): 4667 passed, 0 failed, EXIT=0. No new Windows run: the round changed no Windows-specific code.

Forward merge of `rust-port` (`23465e1fa`) into this branch, merge commit `d93bfbdd0` (conflicts only in `crates/loom-store/src/lib.rs` and `docs/cutover-notes.md`, both kept whole; no code change): `check-fwd.txt`, `fmt-fwd.txt`, `clippy-fwd.txt` (`-D warnings`) and `xtask-fwd.txt` EXIT=0; `test-fwd.txt` is `cargo test --workspace` (`LOOM_TEST_NO_SKIP=1`): 4800 passed, 0 failed, EXIT=0.

## What this does not cover

- `watermark_skip_clear` has no race test and no mutant: it is a single `DELETE` of one row, with nothing to lose.
- The Windows-only tests ran (see the Windows table above): a green control and two Windows mutants. The POSIX-gated tests (`worktree_identity::tests::posix::*`, the case-kept test) ran on Linux only.
- No mutant on the trailing-separator strip, the `/` to `\` folding or the UNC branch of the prefix fold. A path on a drive other than the working one, a drive-relative `C:foo`, and trailing dots or spaces of a component (Win32 strips them, `path.win32.resolve` does not; `cutover-notes.md`) are untested.
- The shape filters (`parse`) are pinned by tests but no mutant was run against them; the identity key's case fold and prefix fold have the Windows mutants only.
- This host ran only a RAM-gated `cargo check -j 2` (free memory 6.3 GB, 6.2 GB, 5.6 GB read in the same command, floor 2.5 GB), on `loom-contract` and `loom-store`.
