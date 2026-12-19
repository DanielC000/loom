# 126a7013: logs of the per-project work-dir fold

Every top-level `.txt` log ran on judgebox (Linux) through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). The commit is in the file name. `node-path-join.mjs` and `.txt` are the Node v22.16.0 measurement the Rust tables copy.

| Log | Commit | Result |
|---|---|---|
| `fmt-red-at-82fe752b4.txt` | `82fe752b4` | `EXIT=1`: rustfmt wanted one `format!` split over lines (a test); fixed in `82f367b01` |
| `fmt-`, `clippy-`, `test-`, `xtask-at-82f367b01.txt` | `82f367b01` | all `EXIT=0` (`test`: 64 test binaries `ok`, 0 `FAILED`; the tip's code, later commits add only logs and patches) |

## Mutants (`mutant-*.patch`, applied to the uploaded tree, patch read after it was made)

| Patch | Change | Killed by (assertion, on the box) |
|---|---|---|
| `mutant-m1-plain-join` | `project_work_dir` returns `root.join(id)` | `project_work_dir/tests.rs:50` (`a_posix_root_folds_like_path_posix_join`, `/w/a/../b/id` against `/w/b/id`), `:60` (`a_relative_root_comes_back_absolute_against_the_daemons_cwd`, `is_absolute`), `spawn/prepare/tests/env.rs:98` (the env var, `.../gone/../folded/proj-1` against `.../folded/proj-1`), `resume/tests/kickoff.rs:155` (the manager prompt line) |
| `mutant-m2-gateway-raw-join` | the gateway's `ProjectDirs::work_dir` and `remove_with` use a raw `root.join(id)` | `project_dirs/tests.rs:193`, `:208`, `:227`; `project_routes/tests.rs:216`, `:223` (bytes 0 against 5), `:248`; `setup_mount/tests.rs:323` (bytes 0 against 7). 7 failed |
| `mutant-m3-prompt-raw-join` | `prompt_work_dir` joins raw and has no refusal | `resume/tests/kickoff.rs:162` (`a_project_id_that_is_not_a_plain_token_names_no_work_dir_so_the_prompt_leaves_the_line_out`, `/w/` against empty) |

## Round 2 box legs

`r2-fmt-clippy-test-at-88673e0eb.txt` holds EXCERPTS of the round-2 fmt, clippy and workspace test logs at `88673e0eb` (all `EXIT=0`, 64 `test result: ok`, 0 `FAILED`); the full logs were not copied into the tree. The Linux-compiled code is unchanged since the round-1 full logs: round 2 changed only a doc comment, the Windows-only test and the docs. The Lead self-reviewed round 2.

## Windows runs (hosted `windows-2025`, collected with `--snapshot`)

| Folder | Request | Snapshot | Run | Result |
|---|---|---|---|---|
| `windows-r1/` | `windows-cargo-request.json` | `96ed421f8d902d4e5b6d6bc49ec78b854346caac` | 49701731541 | `EXIT=0`, 13 passed (every one of the 12 expected tests present), 0 failed |
| `windows-r2/` | `windows-cargo-request-r2.json` | `69ce44b1fb4acab037286897c7a054bd946b8d94` | 49706576314 | `EXIT=0`, 14 passed (all 13 expected present, including `a_root_without_a_drive_or_a_drive_relative_one_is_anchored`, the not-fully-qualified row), source tip `5b9c2e6a8`, 0 failed |

## Not covered

- A Windows host folds `..` itself, so the M2 mutant can only be killed on POSIX (the `gone` segment does not exist there). No Windows mutant was run.
- The `#[cfg(unix)]` symlink tests do not run on Windows; the `#[cfg(windows)]` table does not run on the box.
- `fresh_prompt` is tested through the manager prompt of a real start and through `prompt_work_dir`; the recycle successor's prompt (`startup_prompt_for`) shares the same line but has no test of its own.
