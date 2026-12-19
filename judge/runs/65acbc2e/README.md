# Evidence index, card 65acbc2e (user-root walks and fingerprints, the store-side diff read, the junction-child readopt)

Code under test: `loom-skills` `fs_guard::scan_files`/`walk_files`/`read_text_unlinked`, `inject::fingerprint::fingerprint_skill_dir`, `inject::released::diff_sides`. Every leg ran on judgebox through `box.sh` and `legs.sh` (the source is `git archive` of the named sha; each log prints the archive's own commit id).

Rounds: `r1`/`r2` are the FIRST design (the rule taken from the root, a WOF fixture) and are SUPERSEDED: a Windows run showed the WOF fixture carries no reparse attribute, and the reference skips every reparse entry. They are kept as evidence. `r3` to `r5` are the fix round: `r3/fmt.txt` is a failed fmt (first `EXIT=1`, one assert to reformat), `r4` ran on `82b6a6e4d` (first `EXIT=0` for fmt and clippy; `r4/test.txt` first `EXIT=101`: one test fixture marked both files the walk needs, fixed), and `r5` is the final tip `fcdaf9ad364ce6184226984c7a4744b4119b9e10`.

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` | `r5/fmt.txt` | EXIT=0 |
| clippy `--workspace --all-targets -D warnings` | `r5/clippy.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `r5/test.txt` | EXIT=0, 2088 passed, 0 failed |
| `cargo xtask ci` | `r5/xtask.txt` | EXIT=0 |
| mutants `m5586` to `m5593` (`mutants-r3.json`) | `r5/mutants.txt` | controls green; all 8 KILLED; tree hashes equal before and after |
| forward-merge of `rust-port` (merge commit `38b1065acf3d7f2d79c000770c8b1aba8f5e0df6`; `git diff 2a4217801 HEAD -- crates Cargo.lock` is empty): fmt, clippy `-D warnings`, `cargo test --workspace --locked` | `r8/fmt.txt`, `r8/clippy.txt`, `r8/test.txt` | all first `EXIT=0`; 2141 passed, 0 failed |
| (socket-fixture rounds, tip `ae983c48d`) | `r6/`, `r7/` | fmt, clippy, test EXIT=0, 2088 passed |

Platform: Linux on judgebox. **Windows was not run by me.** On Linux the non-surrogate reparse classification is the test seam (`fs_guard::fake_reparse`); on Windows `reparse_file` binds a real AF_UNIX socket through one bounded `pwsh` child, and the same tests then run against it (a skip fails under `LOOM_TEST_NO_SKIP=1`). Whether that fixture works on windows-2025 is the Windows run's answer.

## Mutants

| Id | Mutation | Killing test |
| --- | --- | --- |
| `m5586` | the walk lists a non-surrogate reparse entry | `fs_guard::tests::the_walk_skips_a_non_surrogate_reparse_file_and_never_descends_into_a_reparse_directory` |
| `m5587` | the fingerprint reads such an entry instead of giving `None` | `inject::fingerprint::tests::a_non_surrogate_reparse_file_or_directory_in_a_copy_gives_no_fingerprint` |
| `m5588` | the readopt gate lets a copy with no fingerprint through | `inject::released::tests::a_copy_holding_a_non_surrogate_reparse_entry_has_no_fingerprint_and_refuses_a_readopt_until_it_is_gone` |
| `m5589` | the store side of a diff read uses a user directory's rule | `inject::released::tests::each_side_of_a_diff_read_follows_the_rule_of_its_own_root` |
| `m5590` | the copy side uses the store's rule | the same |
| `m5591` | `read_text_unlinked` ignores its root's rule | `fs_guard::tests::a_read_below_a_base_refuses_a_link_under_the_rule_of_the_base_root` |
| `m5592` | a skill directory that is a non-surrogate reparse point is refused | `inject::fingerprint::tests::a_copy_directory_that_is_itself_a_non_surrogate_reparse_point_is_opened_through` |
| `m5593` | an unreadable subdirectory is an empty one to the fingerprint | `inject::fingerprint::tests::a_subdirectory_that_cannot_be_read_is_no_fingerprint_never_an_empty_one` (and `a_changed_added_or_renamed_file_...`) |

The success direction (an unchanged copy with no reparse entry is readopted) is in `a_copy_holding_a_non_surrogate_reparse_entry_...`, after `entry.remove()`. `m5580`/`m5581` of `r2` are not re-run; `m5582` to `m5585` (`mutants-windows.json`) are SUPERSEDED, their design is gone.

## What is not covered

- A real OneDrive placeholder, and a real non-surrogate reparse DIRECTORY: neither can be made here; the directory cases go through the seam on every platform.
- rust-src is not installed on judgebox, so what `std` reports for a non-surrogate reparse entry is not read from source; the Windows run of the socket tests is the evidence.
- The check-then-read window of `read_text_unlinked`.
- The skill directory itself being a symlink or junction is still refused by the fingerprint (`None`); only a non-surrogate reparse skill directory is opened through.
