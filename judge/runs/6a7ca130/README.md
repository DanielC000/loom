# 6a7ca130: logs of the verbatim-fold card

Production change: `46afb1f2b` (`probe.rs` `reachable`), unchanged since. Round 2 changed tests only (`3d6ba0850`, `ae30911bf`). Every `judgebox` log ran through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`); the commit is in the file name.

## Round 1 (code `23f33444e` on the box, `b6508d054` on Windows)

| Evidence | Result |
|---|---|
| `fmt-at-1622e8394.txt` | RED (kept): three test lines not rustfmt-shaped, fixed in `23f33444e` |
| `fmt-`, `clippy-`, `test-`, `xtask-at-23f33444e.txt` | `EXIT=0` each; `cargo test --workspace`: 5122 passed, 0 failed |
| `mutant-m3-at-23f33444e.txt` | KILLED BY ASSERTION on the box: `a_dot_dot_after_a_symlink_follows_the_link_off_windows` at probe/tests.rs:215 |
| `mutant-m1-…`, `-m2-…`, `-m4-…-at-23f33444e.txt` | patch applies, mutant SURVIVES on the box (`WINDOWS` is false on Linux); the kills are Windows-only |
| `win-r1-clean/` (snapshot `45c7debac`, run 49721114281, sourceTip `b6508d054`) | GREEN, `EXIT=0`, 16 passed; both `a_verbatim_*` tests `ok`, no `6a7ca130-unreachable-skip` line, so the UNC rows ran |
| `win-r1-m1/` (snapshot `4438c3bac`) | KILLED BY ASSERTION, `EXIT=101`: both `a_verbatim_*` tests panicked at probe/tests.rs:249, `verbatim "x.\\..\\repo": is_dir` and `verbatim UNC "x.\\..\\repo": is_dir` |
| `win-r1-m4/` (snapshot `e91ffddc2`) | KILLED BY ASSERTION, `EXIT=101`: `realpath_resolves_what_exists_and_has_no_verbatim_prefix` panicked at tests.rs:89, "an empty path is not the working directory, as in Node" |
| M2 round 1 (snapshot `1cf749383`) | NO LOG. The job failed, but CI's seal step refused `windows-cargo.txt` ("carries a SCRUB-REFUSED line"), so nothing was uploaded. Cause: the realpath `assert_eq!` printed `left`/`right`, and `want` is the runner's temp path under its profile, which the scrubber withholds. M1 and M4 died before such a print. No claim rests on M2 r1 |

## Round 2 (test-only: the verbatim tests and the `realpath`/`git_toplevel`/`trusted_toplevel` assertions of the other probe tests no longer print a temp path)

The realpath `assert_eq!` (folded and aliased rows), the `realpath` None assertions, the `git_toplevel` and canonicalize comparisons and the trusted-toplevel comparisons became `assert!(…, "<message with kind and tail only>")`.

| Evidence | Result |
|---|---|
| `r2-fmt-at-3d6ba0850.txt` | RED (kept): one assertion line not rustfmt-shaped; `r2-clippy-at-3d6ba0850.txt` is `EXIT=0` at that tip |
| `r2-fmt-`, `r2-clippy-`, `r2-testp-at-ae30911bf.txt` | `EXIT=0` each; `cargo test --locked -p loom-setup-host`: 85 passed, 0 failed. The workspace and xtask legs were NOT re-run: round 2 changed only `probe/tests.rs`, the request tags and the leg script, and the round 1 workspace and xtask runs hold for the production code |
| `win-r2-clean/` (snapshot `34ecb41d6`, run 49724863065, sourceTip `0fe333047`) | GREEN, `EXIT=0`, 16 passed; all 6 expectTests `ok`, both `a_verbatim_*` `ok`, zero `6a7ca130-unreachable-skip` lines (the UNC rows ran). Certified the code of round 2; round 3 changed `probe.rs`, so this is history now |
| `win-r2-m1/` (snapshot `154f5c5b5`, run 49724861466) | KILLED BY ASSERTION, `EXIT=101`: both `a_verbatim_*` at probe/tests.rs:252, `verbatim "x.\\..\\repo": is_dir` and the UNC twin |
| `win-r2-m2/` (snapshot `196e13426`, run 49724861303) | KILLED BY ASSERTION, `EXIT=101`: both `a_verbatim_*` at probe/tests.rs:255, `verbatim "x.\\..\\repo": realpath names the same directory` and the UNC twin. The log uploads now (round 1's was refused) |
| `win-r2-m4/` (snapshot `1dc2deb06`) | KILLED BY ASSERTION, `EXIT=101`: `realpath_resolves_what_exists_and_has_no_verbatim_prefix` at tests.rs:92, "an empty path is not the working directory, as in Node" |

Windows requests used: `windows-cargo-request.json` (tag `verbatim-fold-r2-6a7ca130`), `-m1`, `-m2`, `-m4`. Each mutant run's `failedTests` lists exactly the named tests. M3 is the box mutant (round 1, above).

## Round 3 (production change: `reachable` folds a VERBATIM path only; code `3611475f0`)

The RPR's Minor 1: resolving every Windows path sent a plain path through `loom_fspath::resolve`'s `PathBuf::push` quirk (`C:\x\D:\repo` becomes the drive-relative `D:repo`), so is_dir / realpath could answer for a directory Node never finds. `reachable` now folds only `Prefix::Verbatim | VerbatimDisk | VerbatimUNC`. The round 2 Windows runs above certify the code BEFORE this change and are history; the round 3 Windows runs certify.

| Evidence | Result |
|---|---|
| `r3-fmt-`, `r3-clippy-at-3611475f0.txt` | `EXIT=0` |
| `r3-test-at-3611475f0.txt` | RED, kept: `cargo test --workspace` 5120 passed, 2 failed, both in the `loom` crate (`real_home::…::a_symlink_dotdot_spelling_contends_with_the_plain_home_it_names_lexically`, `boot_order::a_boot_dropped_while_its_marker_job_runs_keeps_the_home_claimed_until_the_job_returns`), under a 3-minute full-workspace load. Neither touches `loom-setup-host` |
| `r3-rerun-loom-at-3611475f0.txt` | those two tests alone at the same commit: both `ok` |
| `r3-test-run2-at-3611475f0.txt` | the whole workspace again at the same commit: `EXIT=0`, 5122 passed, 0 failed. So the two reds were load-dependent flakes; I did NOT show them red at the parent commit, so I do not call them pre-existing |
| `r3-xtask-at-3611475f0.txt` | `EXIT=0` |
| `r3-mutant-m3-at-3611475f0.txt` | KILLED BY ASSERTION on the box: `a_dot_dot_after_a_symlink_follows_the_link_off_windows` at probe/tests.rs:218 (M3 is now `verbatim \|\| true`: resolve every path) |
| `r3-mutant-m1-…`, `-m2-…`, `-m5-…-at-3611475f0.txt` | patch applies, SURVIVES on the box (a verbatim path is never parsed off Windows); Windows-only kills |
| `win-r3-clean/` (snapshot `f75f28189`, run 49738421948) | GREEN, `EXIT=0`, 17 passed, 0 failed; all 7 expectTests `ok` (the new mid-path-drive test, both `a_verbatim_*` incl. the UNC test), zero `6a7ca130-unreachable-skip` lines. THE CERTIFYING RUN. It ran on a merge object of `rust-port` `d7a55580e` and tip `5f91e5ba5` (hence 17 tests, not 7, in the totals); rounds 1 and 2 are history |
| `win-r3-m1/` (snapshot `4877cc3fe`) | KILLED BY ASSERTION, `EXIT=101`: both `a_verbatim_*` at probe/tests.rs:252, `…"x.\\..\\repo": is_dir` |
| `win-r3-m2/` (snapshot `f2b628395`) | KILLED BY ASSERTION, `EXIT=101`: both `a_verbatim_*` at :255, "realpath names the same directory" |
| `win-r3-m5/` (snapshot `ff6a9e993`) | KILLED BY ASSERTION, `EXIT=101`: `a_plain_path_with_a_drive_in_a_middle_segment_is_missing_not_the_drive_relative_directory` at :300, "is_dir answers for the raw spelling, not the drive-relative one". It also shows the RPR's mid-drive quirk on a real runner |

New test: `a_plain_path_with_a_drive_in_a_middle_segment_is_missing_not_the_drive_relative_directory` (Windows). Premises first, by `std::fs`: the drive-relative directory (`<cwd drive>:<name>`, a directory made in the working directory) exists and `std::fs::metadata` of the raw `<scratch>\x\<drive>:<name>` errs; a control (`is_dir` of the scratch directory) precedes them; then `is_dir` and `realpath` of the raw spelling are false/None. M5 (`verbatim || cfg!(windows)`: resolve every Windows path) must be killed by it. M4 (the empty-path guard) is retired: the guard no longer exists, because an empty path has no prefix and goes raw; the `realpath("")` assertion stays.

Expected FAILED test per mutant (each applied to the clean tip):

- M1 `mutant-m1-existing-dir-stats-the-raw-path.patch`: both `a_verbatim_*` tests, at the `is_dir` assertion for `x.\..\repo`.
- M2 `mutant-m2-realpath-canonicalizes-the-raw-path.patch`: both `a_verbatim_*` tests, at the `realpath names the same directory` assertion.
- M5 `mutant-m5-reachable-resolves-every-windows-path.patch`: the new `a_plain_path_with_a_drive_in_a_middle_segment_…` test, at "is_dir answers for the raw spelling, not the drive-relative one".
- M3 (box, above).

The UNC test must be `ok` in the clean log with no `6a7ca130-unreachable-skip` line.

M4 was retired in round 3 (the empty-path guard it mutated is gone) and M5 is new; M4's round 1 and round 2 kills (`win-r1-m4/`, `win-r2-m4/`) used the files kept here as `mutant-m4-reachable-resolves-an-empty-path-superseded.diff.txt` and `windows-cargo-request-m4-superseded.json` (the original patch and request, restored from `0fe333047` after commit `3611475f0` deleted and renamed them).

## Named residuals (none has a test)

- `\\?\C:\x\D:\repo` (verbatim with a drive in a middle segment) still resolves to `D:repo` until card `d19b16a8` fixes `loom_fspath::resolve`; `walk_up_to_git` (`trusted_toplevel`) resolves every path, so a PLAIN mid-path drive has the same quirk there, from before this card.
- Node lets `..` climb past a `\\?\UNC\server\share` root (`\\?\UNC\localhost\C$\..\C$\<dir>\repo` exists, measured); `resolve` never pops past a root. Accepted difference, in cutover-notes.
- A forward-slash verbatim spelling (`\\?\C:\x./../repo`, `…\repo/.`, `repo/./`) is found by Node for both verbatim kinds (measured). Rust was NOT measured (no local rustc, and the output of a passing test is not in the Windows log). By reading: `resolve` treats only `\` as a separator under a verbatim prefix, so the fold does not happen and `repo/.` would also trip `aliases_on_windows`; expected to DIFFER. Not papered over and no test added; recorded in cutover-notes.

## Measurement

`verbatim-measurement.txt` with `measure-node-verbatim.mjs` and `measure-rust-verbatim.rs` (labels only, no paths).

## Not covered

- The git child's cwd is not changed (measured fine on all 12 rows); the positive `is_git_repo` / `git_toplevel` rows go through it. A mutant there would survive by measurement.
- Plain, UNC and device folding rows are not new tests here; the 647839e6 tests keep them.
- The older 647839e6 Windows tests in `probe/tests.rs` still format `{real}`-based alias strings into their failure messages, so if one of them failed on a runner the seal could refuse that log too. None failed in round 1 and none was changed.
