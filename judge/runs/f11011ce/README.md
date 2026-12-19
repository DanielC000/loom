# f11011ce (P8-5 3c-4b-2a): the claude start context, the run files and the hook consumer

Scope and verdicts: `docs/decisions/f11011ce-start-context-and-run-files.md`; cutover notes: `docs/cutover-notes.md`, "the claude start context and run files". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed and are the full logs. This Windows host ran only RAM-gated `cargo check -j 2 --workspace --all-targets --locked` (EXIT=0, scratch output, not committed). The Windows leg is the Lead's: three requests are in this folder (`request-cargo-1.json` to `-3.json`), each validated with `judge/ci/request.mjs`'s `validateRequest` (no errors), every filter and every `expectTests` name present in the passing Linux log `test-2.txt`.

The crates are identical from `9b53c7541` on (later commits are logs, the mutant spec, the requests and docs only).

## Legs

| Log | At | Result |
|---|---|---|
| `fmt-1.txt` | `cd97b5cc1` | EXIT=1: 19 rustfmt hunks in the new files (applied by hand in `05d13bba3`); kept as the first red |
| `fmt-2.txt` | `05d13bba3` | EXIT=0, before two later test edits |
| `fmt-3.txt` | `4b95948a6` | EXIT=0, the final crates |
| `clippy-1.txt` | `05d13bba3` | EXIT=101: a `{outcome:?}` on a `Result` whose `Started` has no `Debug` in the new `start_with` test (fixed in `586ad9454`); kept as the first red |
| `clippy-2.txt` | `586ad9454` | EXIT=0, taken before the test edits of `9b53c7541` |
| `clippy-3.txt` | `4b95948a6` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings`, the final crates |
| `test-1.txt` | `586ad9454` | **ABORTED, never cited as a pass.** `start::tests::a_spawn_world_that_cannot_be_read...` hung (it closed the one `Store` while the start context held a clone, so `close` waited for the clones). I stopped that one test binary by its pid (SIGTERM, then SIGKILL; the log's last lines say so); the rest of the leg went on. The log also shows `spawn::prepare::tests::a_command_line_over_the_windows_limit...` FAILED before the kill: its fixture was a string server with 40 000 characters, which the new fail-closed collector reads as a secret (so the config went to a file and the command line was short). The fixture became a server with a long `url`, which carries no secret; the assertion is unchanged |
| `test-2.txt` | `9b53c7541` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3506 passed, 0 failed |
| `xtask-1.txt` | `4b95948a6` | EXIT=0, `cargo --locked xtask ci` |
| `slice-1.txt` | `4b95948a6` | EXIT=0: the Rust binary against the TS reference over the slice fixture, `105 equal, 0 differ` |
| `slice-control-1.txt` | `4b95948a6` | EXIT=0 with `CONTROL RED AS REQUIRED`: the MCP liveness switched from `AlwaysReachable` to "no session is reachable" (what O29's switch to the registry would do to the slice's seeded sessions) makes the same comparison `75 equal, 30 differ`, exit 1 |
| `mutants-1.txt` | `f7e7a27d9` | m6537, m6538, m6539, m6540, m6541, m6542, m6544 KILLED, each with a control of the unmutated tree; m6543 BAD-SPEC (`old occurs 0 times`: the box archive has CRLF line endings, so a two-line `old` needs `\r\n`; the spec was fixed in `153732500`, and the BAD-SPEC row is not a kill) |
| `mutants-2.txt` | `153732500` | m6543 KILLED |

The EOL guard (`node packages/daemon/test/working-tree-eol-guard.mjs`, output kept in the session scratch, not committed) failed on 24 new files written with LF, `--fix` rewrote them, and the re-run printed `ALL PASS`.

## Mutants (m6537-m6544, `mutants.json`; `cc7649ae/mutate.mjs`)

| Id | Mutant | Killing test |
|---|---|---|
| m6537 | an `own` that arrives after the exit removes nothing | `spawn::runs::tests::an_own_that_comes_after_the_exit_removes_the_files_and_the_token_at_once` |
| m6538 | an exit removes any hook token of the id, not only its own run's | `spawn::runs::tests::the_exit_of_a_run_never_removes_a_token_offered_for_the_next_start` |
| m6539 | the recorder no longer ends the run before the exit write | `start::tests::a_started_session_owns_its_files_and_token_until_its_exit_row_is_written` |
| m6540 | a spawn world read error is swallowed (the default world is used) | `start::tests::a_spawn_world_that_cannot_be_read_refuses_the_spawn_before_anything_is_written` |
| m6541 | a truthy non-object block is no secret | `settings::tests::a_truthy_value_where_an_object_is_expected_fails_closed_as_a_secret` |
| m6542 | redaction in list order, not longest first | `spawn::spawn_log::tests::a_secret_that_contains_another_is_redacted_whole_whatever_the_list_order` |
| m6543 | a `SKILL.md` is opened without the regular-file stat | `spawn::skill_scan::tests::a_fifo_named_skill_md_is_incomplete_and_never_blocks_the_scan` (the kill is the test's 10 second timeout: the open waits on the pipe) |
| m6544 | `own` does not replay a ready or `SessionStart` seen before it | `spawn::runs::tests::a_ready_and_a_session_start_seen_before_own_are_applied_when_it_comes` |

Every other new test (the errno and mtime shapes, the dedupe baselines, the escape of a skill directory name, the panicking facts closure, the world guard's `cfg(test)` default, the vector table) has no mutant id; each was written beside the code it covers and ran green in `test-2.txt`. The panicking-facts test was not shown red on a known-bad version (no id was left for it).

## Fix round (after the Code Reviewer 8d3662b7 and the Rust Port Reviewer d2d48cb5, both NOT READY at `0c1fb9f87`)

Crates under test: `367a4efcc` (fmt, clippy, test) and, with only logs, specs and requests added since, the tips the mutant, slice and hooks legs name. Linux only (judgebox); the Windows requests are `request-cargo-4.json` (the targeted tests, windows + linux) and `request-cargo-5.json` (the whole workspace, windows), both accepted by `validateRequest`, every `expectTests` name present in `test-3.txt`; neither has run.

| Log | Result |
|---|---|
| `check-4.txt` | EXIT=0 (`cargo check --workspace --all-targets --locked`, after the first edits) |
| `fmt-4.txt` | EXIT=1, three rustfmt hunks (applied by hand in `367a4efcc`); kept as the first red. `fmt-5.txt`: EXIT=0 |
| `clippy-4.txt` | EXIT=0, `-D warnings`, at `367a4efcc` |
| `test-3.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, 3518 passed, 0 failed |
| `xtask-2.txt` | EXIT=0 |
| `slice-2.txt` / `slice-control-2.txt` | `105 equal, 0 differ`; the control is `75 equal, 30 differ`, `CONTROL RED AS REQUIRED` |
| `hooks-1.txt`, `hooks-2.txt` | **NOT EVIDENCE.** `b1-rest-r1-hooks` against the Rust binary: both scenarios FAIL at `Ctx._startOnce` with `session start failed 404`: the scenarios start their sessions through a REST start route the Rust daemon does not have yet (`5e4b0230`, and a worker spawn, P8-7), and the hook route is never reached. `hooks-1.txt` is the first attempt (no node tools installed, no scenario ran). The hook-ingress evidence stays the unit test through `SessionHooks` (`start::tests::a_session_start_hook_makes_the_session_ready_and_removes_both_files`) |

**Windows runs of the PRE-FIX tree (superseded by this fix round, kept):** `win-w1-1` to `win-w1-4` hold the Lead's runs of `0c1fb9f87` (sourceTree `97226a13cd67`, collected with `--tree`): runs 48137952111 (`request-cargo-1`, windows 49 and linux 53 passed), 48138049436 (`-2`, 7 and 7), 48138156838 (`-3`, 6 and 6) and 48138270193 (windows-only whole workspace, 3478 passed), all EXIT=0, 0 failed. They say nothing about the fix round's code; its own Windows runs are `request-cargo-4.json` and `-5.json`, not yet run.

### Mutants (m6557-m6566, `mutants-fix.json`, one log each: `mutants-3.txt` to `mutants-12.txt`, each with a control of the unmutated tree)

| Id | Log | Finding | Mutant | Killing test | Result |
|---|---|---|---|---|---|
| m6557 | 4 | CR MAJOR-1 | an exit does not remove an offer no run has bound | `spawn::runs::tests::an_exit_before_own_removes_the_offered_files_and_token_and_the_own_after_it_only_drops_state` | KILLED |
| m6558 | 5 | CR MAJOR-1 | an `own` after the exit still binds the dead run | the same test (its `runs` map must stay empty) | KILLED |
| m6559 | 6 | CR MAJOR-1 / RPR MAJOR 1 | a late `own` removes the files of the next run (the old bug's shape) | `spawn::runs::tests::a_late_own_of_run_one_leaves_the_files_and_the_token_of_run_two` | KILLED |
| m6560 | 7 | CR MAJOR-2 | the actor is spawned before the live slot is inserted (the old order) | `start::tests::a_child_that_exited_before_the_launch_leaves_no_file_and_no_token` | **SURVIVED** (see below) |
| m6561 | 8 | CR MAJOR-3 / RPR MAJOR 2 | the start runs on the caller's own future (no task) | `start::tests::a_caller_that_stops_waiting_mid_start_still_has_its_started_session_owned` and `..._before_the_spawn_fails_still_withdraws_its_offer` | KILLED (2 of 2 fail) |
| m6562 | 3 | RPR MAJOR 3 | the mtime is `as_secs_f64() * 1000.0` | `spawn::skill_scan::tests::the_mtime_in_milliseconds_is_nodes_msfromtimespec_not_a_seconds_float_times_a_thousand` (Node-computed values) | KILLED |
| m6563 | 9 | RPR MINOR 1 | an errno reads as the wrong code | `spawn::node_code::tests::a_unix_errno_is_its_libc_symbolic_name` | KILLED (unix only) |
| m6564 | 10 | RPR MINOR 2 | the scan runs on a prepare that never reached it | `start::tests::a_prepare_that_failed_before_the_skill_delivery_never_scans_the_working_directory` | KILLED |
| m6565 | 11 | CR MINOR-4 | the skill-file open waits for a writer (no `O_NONBLOCK`) | `spawn::skill_scan::tests::a_fifo_that_appears_after_the_stat_is_incomplete_and_never_blocks_the_open` | KILLED |
| m6566 | 12 | the panicking-facts test | a panicking facts closure is swallowed (`catch_unwind(..).ok().flatten()`) | `loom-session` `tests/start_with.rs` `a_panicking_facts_closure_frees_the_id_and_the_prepare_step_never_runs` | KILLED |

**m6560 survived, and the test for MAJOR-2 is not shown red.** The bug needs the launching thread to be descheduled between `tokio::spawn(actor)` and the slot insert (about a microsecond of code), while another worker wakes and runs the actor's exit write; 40 repeated rounds on a two-thread runtime never lose that race against the old order. A deterministic test needs a seam inside `launch` (a pause between the two steps), which was not added. The fix itself is structural (the insert precedes the spawn) and was read, not raced. Fix-round tests that have no mutant id: the union-of-spans redaction (`spawn_log::tests::two_secrets_that_overlap_leave_no_tail_whatever_the_list_order`, which the old sequential replace fails by construction: `abcd` then `cdef` on `xabcdefx` leaves `ef`), the directory `EISDIR` assertion, and the boot-built `start::build` test (`start::tests::the_boot_built_context_starts_a_session_over_the_environments_directories`); none was run against a pre-fix tree.

## Fix round 2 (after the fix-range reviews CR 23d09782 and RPR 4481bca3)

Windows runs of the code BEFORE fix round 2 (tree `38aa8d69`, the first fix round's code): `win-w2-4` (run 48150570901, `request-cargo-4`: windows 59 and linux 64 passed) and `win-w2-5` (run 48150678109, whole workspace on Windows: 3489 passed), both EXIT=0. They predate this round's code.

| Finding | Change | Test | Evidence |
|---|---|---|---|
| RPR CRITICAL: `read_dir` of a file is Win32 267 on Windows, `ENOTDIR` in Node | `node_scandir_error_code` maps 267 at the `read_dir` call site (the general table keeps libuv's 267 = `ENOENT`, which is right for `CreateFileW`) | `node_code::tests::a_read_dir_of_a_regular_file_is_enotdir_on_both_oses`, `skill_scan::tests::a_directory_that_cannot_be_listed_is_incomplete_not_clean` (now both OSes, asserts `ENOTDIR`) | Linux green (`test-5.txt`); the Windows half is `request-cargo-6.json`. m6579 (267 -> 0) is **KILLED on Windows** (`win-m6579/`, run 48161189560, mutant commit `3dd65fd28`: `a_read_dir_of_a_regular_file_is_enotdir_on_both_oses` panicked at `node_code/tests.rs:23`, EXIT=101; the unmutated tip `win-w3-6/` is its control). On Linux it survives by construction, the block being `cfg(windows)` (`mutants-15.txt`: that survival is not a result) |
| Unix table: libuv's `UV_ERRNO_MAP` only | `ESTALE` dropped; `EFBIG EILSEQ ENODATA EMLINK ENOSYS ENOTCONN ENOTTY ESPIPE ESRCH ERANGE EPROTO` added; each name checked in `uv.h` v1.48.0 | `node_code::tests::an_errno_libuv_does_not_list_reads_as_nodes_unknown_system_error`, `the_errno_names_libuv_lists_keep_their_names` | m6581 (`ESTALE` named) KILLED (`mutants-14.txt`) |
| Windows table: the whole non-Winsock switch | transliterated in `node_code.rs` over `node_code/win32.rs`. **`windows-sys` is NOT added to `loom`**: `xtask`'s layer rule allows it only to `loom-pty` and `loom-git` (the first attempt failed `xtask-3.txt` with that message, kept). The constants are declared locally with the values read from `windows-sys` 0.61.2's source, so `Cargo.lock` is unchanged | `node_code::tests::a_file_another_handle_holds_with_no_sharing_is_ebusy` (Windows) | m6582 (`ERROR_SHARING_VIOLATION` dropped from the `EBUSY` row) is **KILLED on Windows** (`win-m6582/`, run 48161294137, mutant commit `6f8430a3c`: `a_file_another_handle_holds_with_no_sharing_is_ebusy` panicked at `tests.rs:45`, EXIT=101; control `win-w3-6/`). The first compile of the `cfg(windows)` table is `win-w3-ws/` below |
| Missing is `ENOENT` exactly | `is_enoent` at the three sites (`read_dir`, the stat, the open) | `skill_scan::tests::a_skill_md_that_is_a_symlink_loop_is_incomplete_with_eloop_and_not_missing` (unix), `node_code::tests::a_missing_path_is_enoent_and_is_what_counts_as_missing` | m6580 (any code is missing) KILLED (`mutants-13.txt`) |
| CR 1: `O_NOCTTY` | added to the unix open's flags | none: a controlling-terminal effect needs a session leader; not tested | not covered |
| NITs | D8 cite (host.ts:9649, 9621), the pre-epoch Windows note, "on the fix-round code", the module doc | n/a | n/a |

The real-error tests replace the tautological table tests: the codes were recorded from Node 22 on a Windows host (`readdirSync` of a file `ENOTDIR`, `openSync` of a missing path `ENOENT`, `openSync` of a file held with no sharing `EBUSY`), the unix `EISDIR` read of a directory handle from the same API. Legs on judgebox at `f9595119a` (the last crates edit): `fmt-9.txt`, `clippy-7.txt`, `xtask-4.txt` EXIT 0; `test-5.txt` EXIT 0, 3522 passed, 0 failed. Earlier same-round runs kept as the reds they were: `fmt-6.txt` (a rustfmt hunk), `clippy-5.txt` (`err().expect()`), `xtask-3.txt` (the `windows-sys` layer rule). The mutant logs ran at `eead8b4d3`; the later commits touch only `cfg(windows)` code, Cargo-neutral. Windows: `request-cargo-6.json` (windows only, the real-error tests, `node_code`, `skill_scan`, `runs`, `start`); validated, every expectTest but the Windows-only EBUSY one is in `test-5.txt`. **Windows runs of the fix-round-2 tip `be5768324` (tree `5cb739b7895d`), collected with `--tree`:** `win-w3-6/` (run 48160950875, `request-cargo-6`: EXIT=0, 50 passed, all 10 expectTests ok) and `win-w3-ws/` (run 48161073995, whole workspace: EXIT=0, 3491 passed, 0 failed; the first compile of the `cfg(windows)` errno table, which compiles and passes). The two Windows mutants above are `win-m6579/` (tree `54b192c73e92`) and `win-m6582/` (tree `20c13b161ca3`). The spec of this round's mutants is `mutants-fix2.json`.

## Not covered

- Windows: the pre-fix tree (`win-w1-*`), the first fix round's code (`win-w2-*`) and the fix-round-2 tip (`win-w3-*`) all ran green there, and both Windows mutants were killed (`win-m6579`, `win-m6582`). What Windows did not cover: the table rows beyond the three real-error tests, and the unix-only tests. The FIFO test and the unreadable-directory test are unix-only; on Windows the regular-file check is covered only by the directory-named-`SKILL.md` case.
- The exit-before-`own` order is tested on `SessionRuns` directly, and through a start whose child exited at once, which does not lose the launch race (m6560 above).
- Windows (superseded by fix round 2, see below): the errno table of fix round 1 used Win32 numbers from memory; round 2 replaced it with `windows-sys` constants over the whole non-Winsock libuv switch.
- The `SessionStart` consumer ports readiness and file removal only (record D5); no test starts a real `claude`.
- `spawn_log`'s old `redact_secrets` was `pub`; it is private now, and the 6f09b933 request `request-cargo-3.json` still names the renamed test `settings::tests::the_secrets_to_redact_are_every_non_empty_string_in_each_servers_env_then_headers`, which no longer exists. That earlier request was a cited, passed run of its own commit and is left as it was.
- The judge scenarios `seq-finding-resume-ignores-the-task-holder` and `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor` are not claimed and were not run: no route and no `worker_spawn` exist.
- Privacy grep over this folder for the box home, the Windows profile path, an email-provider word and the owner's profile name: no hit in this folder or the record (the box paths in the logs read `<home>/loom-judge/...`).
