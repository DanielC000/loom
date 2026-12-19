# 2bac6209: logs of the LOOM_HOME fold

Every log ran on judgebox (Linux) through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). The commit is in the file name (nine hex digits).

| Log | Commit | What |
|---|---|---|
| `prefix-red-deny-at-5bb36c86a.txt` | `5bb36c86a` (tests only, the fix not yet in) | the pre-fix run of the Edit-deny test: `EXIT=101`, the deny rules name `target/.loom/loom.db`, the directory the data is NOT in, and none names the lexical `.loom` |
| `control-at-9b96bd503.txt`, `mutant-*-at-9b96bd503.txt` | `9b96bd503` | first round. Control red: my sibling-dir test compared the raw `x/../h-worktrees` string where the fold-equivalent directory was meant (fixed in `dcc1f0329`). Both mutant logs: the box patch step failed on CRLF (`Hunk #1 FAILED`), so nothing ran and `EXIT=1`; `leg.sh` now brings the files and the patch to LF |
| `control-at-dcc1f0329.txt`, `mutant-a-at-dcc1f0329.txt`, `mutant-b-at-dcc1f0329.txt` | `dcc1f0329` | control `EXIT=0`; mutant A killed by 6 tests, mutant B killed by 1 |
| `check-`, `fmt-`, `clippy-`, `test-`, `xtask-`, `slice-at-dcc1f0329.txt` | `dcc1f0329` | clippy and xtask red on `expect()` in my test helper (fixed in `fde4dcc1c`); `test` red on one timing test (below); `slice` `EXIT=0`, perturbed control `exit=1` |
| `control-`, `mutant-a-`, `mutant-b-`, `check-`, `fmt-`, `clippy-`, `xtask-at-fde4dcc1c.txt` | `fde4dcc1c` | control, check, fmt, clippy, xtask `EXIT=0`; both mutants killed |
| `test-at-fde4dcc1c.txt` | `fde4dcc1c` | `cargo test --workspace`: 1 failure, `a_boot_finish_started_before_the_recovery_pass_resumed_the_predecessor_files_no_died_alert` ("timed out waiting for the finishers to end"), a different test from the `dcc1f0329` run's |
| `flaky-alone-at-fde4dcc1c.txt` | `fde4dcc1c` | both timing tests that failed (one per full run) run alone: `EXIT=0` |
| `test-run2-at-fde4dcc1c.txt` | `fde4dcc1c` | `cargo test --workspace` again: `EXIT=0` |

## Mutants (`mutant-*.patch`, applied by `leg.sh mutant` to the uploaded tree)

| Patch | Change | Killed by (at `fde4dcc1c`) | Survivors that must survive |
|---|---|---|---|
| `mutant-a-derived-home-is-raw` | `home = home_raw.clone()` | `the_edit_deny_names_the_directory...`, `the_daemon_home_a_child_is_stamped...`, `a_home_spelled_with_dotdot...`, `a_relative_home...`, `the_worktrees_and_project_dirs...`, `a_boot_on_a_dotdot_home...` | all `real_home::tests` (18ee9e32), `an_explicit_project_work_root...`, `the_refusal_reads...` |
| `mutant-b-refusal-reads-folded` | `refusal` reads `env.home` | `the_refusal_reads_and_names_the_raw_spelling` only | all of 18ee9e32's `real_home::tests`: the comparison already folds, so only the echoed text differs |

Predicted before the first run: A killed by the home, relative, sibling, boot, deny and stamp tests and not by the explicit-root, refusal or `real_home` tests; B killed by the raw-spelling message test alone. Both held.

## Review fix round (tip logs at `2a0577492`)

| Log or folder | What |
|---|---|
| `windows-r1/` | Windows round 1 (hosted `windows-2025`, run 49547639295, snapshot `f48ff3487b1f42d5d47ba08a510d18cfc2292c28`, a trial merge of the base and `d26053ea7`): `EXIT=0`, 27 passed, the 9 expected tests present |
| `control-`, `mutant-a-`, `mutant-b-`, `check-`, `fmt-`, `clippy-`, `test-`, `xtask-at-2a0577492.txt` | judgebox, all `EXIT=0` (both mutants killed again, the control and the workspace `cargo test` green, the control now also runs the `fspath` tests) |
| `mutant-c-windows-whole-path-absolute.patch`, `windows-cargo-request-2.json`, `windows-cargo-request-2-mutant-c.json` | the Windows fold fix (review finding F1): the OS is asked only for the head of a path; the patch restores `std::path::absolute` on the whole path, and its request runs the two new Windows tests, which must go red. Both requests were run as Windows round 2 (below) |

### Windows round 2 (hosted `windows-2025`, collected with `--snapshot`)

| Folder | Snapshot | Source | Run | Result |
|---|---|---|---|---|
| `windows-r2/` | `24b94b85ea358a5a54e0bb17db339f152310f9b6` | trial of the base and `853943749` | 49556173860 | `EXIT=0`, 33 passed, 0 failed; all 11 expected tests present |
| `windows-r2-mutant-c/` | `9ff4d13d0a134ef9fe7d151a81d94aeb4ed80519` | that trial with `mutant-c-windows-whole-path-absolute.patch` applied | 49556170772 | `EXIT=101`, 2 failed: `fspath::tests::a_windows_path_keeps_the_trailing_dots_and_spaces_of_its_segments_as_node_does` and `env::tests::a_windows_home_keeps_a_trailing_dot_or_space_in_its_name_and_its_sibling_dirs`, each on its assertion (`C:\data\loom` against `C:\data\loom.`): mutant C killed by assertion on Windows |

The Windows fold tests (`fspath::tests::a_windows_path_keeps_...`, `env::tests::a_windows_home_keeps_...`, `windows_spellings_of_the_home_fold_lexically`) compare strings, not `PathBuf`s. They are Windows-only, so judgebox ran none of them; the Windows round 2 runs above did. (Round 3 replaced `env::tests::a_windows_home_keeps_...`, which asserted the now-refused home; its round 2 logs stay as they were.)

## Round 3 (the dot-and-space refusal, review ce1fa08a; source `1095a822d`, logs at `86b61d5a8` and `535238d37`, docs-only after the source commit)

| Log | What |
|---|---|
| `control-`, `mutant-b-`, `check-`, `fmt-`, `clippy-`, `test-`, `xtask-at-86b61d5a8.txt` | judgebox, `EXIT=0` (the control also runs `a_normal_home_boots_and_holds_its_lock`, `a_segment_ending_in_a_dot_or_space_is_found...` and the `fspath` tests; mutant B killed again) |
| `mutant-a-at-86b61d5a8.txt` | `EXIT=1`, the patch step failed: round 3 moved the `env.rs` lines `mutant-a-derived-home-is-raw.patch` is anchored to. Not a kill, not a survivor; the log is kept |
| `mutant-a2-at-535238d37.txt` | the same mutant re-anchored (`mutant-a2-derived-home-is-raw.patch`): killed by 6 tests, as in rounds 1 and 2 |
| `mutant-d-windows-refusal-removed.patch`, `windows-cargo-request-3.json`, `windows-cargo-request-3-mutant-d.json` | the Windows refusal and the M1 prefix normalisation (`//server/share/a`, `//./C:/x`). Mutant D disables the refusal. Both requests ran as Windows round 3 (below) |
| `windows-r3/` | cargo run 49577885571, snapshot `43a6202e8fd4896000551345ef3030ed81d4f622`: `EXIT=0`, 36 passed, 0 failed, 14 of 14 expected tests present (the refusal tests, the M1 string cases and `a_normal_home_boots_and_holds_its_lock` included) |
| `windows-r3-mutant-d/` | mutant D run 49577885879, snapshot `cf30cbc7d0bf17b0c76c3566253cff5ce39fdc2a`: `EXIT=101`, 2 failed, `env::tests::a_windows_home_or_work_root_with_a_segment_ending_in_a_dot_or_space_is_refused` and `a_refused_windows_home_never_creates_a_directory`. Both were killed by their `Err` assertions (the `matches!` in the second); its empty-directory read cannot fail, because `Env` never touches the filesystem |

A refused home cannot be reached through the Linux legs because the refusal is `cfg!(windows)`; the Windows runs above are its only evidence.

## Not covered

- A `..` through a link is a POSIX case (Windows folds `..` before the filesystem sees a path); the Windows request runs the same tests as non-regression plus a verbatim and drive-relative spelling test. `windows-cargo-request.json` ran as Windows round 1 (run 49547639295, snapshot `f48ff3487b1f42d5d47ba08a510d18cfc2292c28`, `windows-r1/`).
- The two timing tests that failed in the full runs are in code this card does not touch (`resume::tests`); each passes alone and the second full run is green. This is not shown red at the parent commit, so it is named a flake, not proven pre-existing.
- `ec926dbf`'s symlink-ambiguity rule is not built; the refusal reads `home_raw` so it can be added.
