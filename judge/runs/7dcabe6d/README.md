# 7dcabe6d: logs of the LOOM_HOME refusal tightening

Every top-level `.txt` log ran on judgebox (Linux); the `windows-*` folders are the hosted Windows runs below. The box logs went through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). The commit is in the file name (nine hex digits).

| Log | Commit | Result |
|---|---|---|
| `fmt-`, `control-`, `mutant-g-`, `mutant-h-`, `clippy-`, `test-`, `xtask-at-1a6f0a589.txt` | `1a6f0a589` | fmt, control, clippy, test, xtask `EXIT=0`; both mutants killed by assertion |
| `fmt-at-786c74884.txt` | `786c74884` | `EXIT=1`: rustfmt wanted one `assert_eq!` on a single line (a Windows-only test); fixed in `d44731338` |
| `fmt-`, `clippy-`, `test-`, `xtask-at-d44731338.txt` | `d44731338` | all `EXIT=0` (the tip's code; later commits add only logs) |

## Mutants (`mutant-*.patch`, applied to the uploaded tree)

| Patch | Change | Where | Killed by |
|---|---|---|---|
| `mutant-g-home-lock-forgotten` | `std::mem::forget(lock.clone())` after the claim in `boot::prepare` | judgebox | `a_normal_home_boots_and_holds_its_lock`, on `the claim is released once the boot is dropped and the store closed: Ok(Err(HomeLocked(..)))` |
| `mutant-h-source-always-the-variable` | a refusal always names the variable, never the working directory | judgebox | `a_bad_segment_is_named_after_the_spelling_that_holds_it_else_the_working_directory`, `left: LOOM_HOME, right: the working directory` |
| `mutant-d-windows-refusal-removed` | the refusal never fires | Windows (`windows-mutant-d/`) | 2 failed: `a_windows_home_or_work_root_...` at `env.rs:807` (`unwrap_err()` on an `Ok`, a panic rather than an assertion) and `a_refused_windows_home_never_creates_a_directory` at `home_normalised_once.rs:167` on the directory listing (`left: Some(3)`, `right: Some(0)`), an assertion |
| `mutant-e-work-root-checked-raw` | the work root is checked unfolded | Windows (`windows-mutant-e/`) | 1 failed: `an_explicit_work_root_whose_bad_segment_folds_away_boots_and_is_kept_as_given` at `env.rs:828`, `assert_eq!` (`left: Err(TrailingDotOrSpace { var: "LOOM_PROJECT_WORK_ROOT", segment: "x." })`) |
| `mutant-f-windows-directory-made-before-the-refusal` | `create_dir_all(home)` before the check in `Env` | Windows (`windows-mutant-f/`) | 1 failed: `a_refused_windows_home_never_creates_a_directory` at `home_normalised_once.rs:167`, `assert_eq!` on the listing (`left: Some(1)`, `right: Some(0)`) |

## Windows runs (hosted `windows-2025`, collected with `--snapshot`)

Requests: `windows-cargo-request.json` (all items), `windows-cargo-request-red.json` (items 3 and 4), `windows-cargo-request-mutant-{d,e,f}.json`. The Lead built each snapshot; the mutants were applied with `git apply -C1` onto the trial. The clean run was a trial merge (`2fe04915`) of rust-port `d2b49b961` and this branch's tip.

| Folder | Snapshot | Run | Source | Result |
|---|---|---|---|---|
| `windows-clean/` | `c5f52da6c419b4f300a31091eecc17bda55a8cd4` | 49669514740 | the trial | `EXIT=0`, 6 passed, 0 failed, every expected test present |
| `windows-red/` | `ec6a7dffe779ee69699293fca3e076f57181b352` | 49669660765 | `8b513decd` (tests only, fix not in) | `EXIT=101`, 2 failed. Item 4 (`the_refusal_names_where_the_bad_home_came_from`) fails on its assertion at `env.rs:808` (`LOOM_HOME` against `USERPROFILE`). Item 3 (`an_explicit_work_root_whose_...`) fails at `env.rs:414` on the `env().expect(..)` of that commit's test, a panic and not an assertion; the tip's test asserts by value |
| `windows-mutant-d/` | `07e73d8a4d5f37dccb67c2b0ef2ae0a40da992a2` | 49669815386 | the trial | `EXIT=101`, killed (table above) |
| `windows-mutant-e/` | `d8fcbeb2f8545c7dd99a3b9ca2790a5474a0a1b0` | 49669970821 | the trial | `EXIT=101`, killed by assertion (table above) |
| `windows-mutant-f/` | `795dd137c32c11d369eaecb6ef3c4c5af137f99e` | 49670125526 | the trial | `EXIT=101`, killed by assertion (table above) |

Mutant d is killed by an assertion (the listing) and, additionally, by a panic in the existing refusal test. The listing assertion is the one that proves item 1: it is red on a removed refusal and on a directory made before the check (mutant f).

## Not covered

- Item 4's working-directory source is tested through the pure function only: a test cannot set the cwd.
- The order in `main` (`Env::read()` before `boot::prepare`) is still pinned by no test.
