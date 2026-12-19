# Card 58cf9cb0 (P8-5 3c-3b-1): the pure pieces of the spawn prepare step

Scope and verdicts: `docs/decisions/58cf9cb0-spawn-prepare-pure-pieces.md`; cutover notes: `docs/cutover-notes.md`, "the pure pieces of the spawn prepare step". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed. This Windows host ran no cargo; the Windows leg is the Lead's (`request-cargo-1.json`, `request-cargo-2.json`).

Code commits: the pieces and the registry method (`e35e2bf83`), then rustfmt of two test hunks (`f9aca93c6`). Commits after `f9aca93c6` add the mutant spec, the legs, the records and this evidence only; no file under `crates/` changed after it.

## Legs

| Log | Tip | Result |
| --- | --- | --- |
| `fmt-1.txt` | `e35e2bf83` | RED, 2 rustfmt hunks in the new tests (`attribution.rs`, `session_files.rs`), applied by hand from the log |
| `clippy-1.txt` | `f9aca93c6` | `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` EXIT=0 |
| `test-1.txt` | `f9aca93c6` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast` EXIT=0, 3353 `ok`, 0 failed, 0 ignored |
| `mutants-1.txt` | `b061d6dc7` | m6469-m6480: every control green, 12 of 12 KILLED, each by a failing test (below) |
| `fmt-2.txt`, `xtask-1.txt` | `d19a72050` (no `crates/` change since `f9aca93c6`; later commits are evidence only) | `cargo fmt --all -- --check` EXIT=0 and `cargo --locked xtask ci` EXIT=0 |
| `request-cargo-1.json`, `request-cargo-2.json` | | Windows + Linux requests: `loom-session` + `loom-gateway`, and `loom`; the Lead runs them |

The new tests in `test-1.txt`: `tests::an_id_mid_spawn_is_live_or_starting_and_a_failed_spawn_is_not`, `tests_exit_write::an_exited_session_is_live_while_its_exit_row_is_pending`, `tests_exit_write::a_session_whose_exit_row_has_been_written_is_not_live`, and 21 under `spawn::` in the `loom` crate. The EOL guard (`node packages/daemon/test/working-tree-eol-guard.mjs`, output to a scratch path) failed on every new file written by the editing tool (bare LF), was fixed with `--fix` and re-run to ALL PASS.

## Mutants (ids m6469-m6480 used, 12; the first id NOT used is m6481; m6481-m6493 are held for card `62ab2499`)

| Id | Mutant | Killed by (a failing assertion, per the log) |
| --- | --- | --- |
| m6469 | a `Starting` id is not live or starting | `an_id_mid_spawn_is_live_or_starting_and_a_failed_spawn_is_not` |
| m6470 | an exited session with its exit row pending is not live | `an_exited_session_is_live_while_its_exit_row_is_pending` |
| m6471 | the trust-retry pause never reaches 400 | `the_pause_reaches_both_bounds_and_never_leaves_them`, `every_pause_in_the_range_is_reachable` |
| m6472 | the matcher omits the first watched tool | `the_matcher_is_the_one_the_reference_builds_from_its_own_table`, `the_matcher_is_byte_equal_to_the_literal_read_off_the_reference` |
| m6473 | ready removes the settings file without a `SessionStart` | `ready_without_session_start_removes_the_mcp_config_and_keeps_the_settings_file` |
| m6474 | exit leaves the mcp-config file | `exit_removes_both_whether_or_not_the_session_ever_got_ready`, `only_the_named_sessions_files_are_touched_and_a_repeat_or_unknown_id_is_harmless` |
| m6475 | an `.mcp-config.json` name is read only as a dotted settings id (the shorter reading first) | `a_name_reads_as_the_session_ids_it_could_belong_to`, `the_mcp_config_of_a_live_session_is_not_read_as_the_settings_of_a_dead_one`, `an_orphaned_file_of_either_kind_is_reaped_and_a_live_sessions_file_is_not` |
| m6476 | the sweep reaps a live session's file | `a_dotted_session_id_keeps_its_settings_file_whichever_way_the_name_reads`, `the_mcp_config_of_a_live_session_is_not_read_as_the_settings_of_a_dead_one`, `an_orphaned_file_of_either_kind_is_reaped_and_a_live_sessions_file_is_not` |
| m6477 | the sweep ignores atomic-write temp files | `a_name_reads_as_the_session_ids_it_could_belong_to`, `stale_atomic_write_temps_of_both_kinds_are_reaped_unless_their_session_is_live` |
| m6478 | an `.mcp-config.json` name is read only by the longer suffix (the reference's reading, the dotted-id hazard) | `a_dotted_session_id_keeps_its_settings_file_whichever_way_the_name_reads`, `a_name_reads_as_the_session_ids_it_could_belong_to` |
| m6479 | the lock break does not re-run the abandonment verdict on the moved-aside file (`removal.rs:65`) | `trust_lock::tests::race::x1_the_reused_inode_really_matches_so_only_the_abandonment_reverdict_protects_the_new_lock` (race.rs:110: the newer lock lost its inode). No code change was needed, as the card required. |
| m6480 | a `SessionStart` after ready does not remove the settings file | `a_session_start_after_ready_removes_the_settings_file_that_ready_kept` |

## Fix round 1 (r2): exit retries a removal that failed early

Code commit `333164e49` (`SessionFiles` keeps both paths until `on_exit`; the new test `a_removal_that_failed_early_is_tried_again_at_exit`, unix-only, makes the ready-time removal fail with a read-only directory and asserts exit removes both; the warn text of `remove_file_quietly` is neutral; empty-id rows in the classifier table). Commits after it are records and evidence only. The r1 logs above are unchanged.

| Log | Tip | Result |
| --- | --- | --- |
| `r2-fmt.txt`, `r2-clippy.txt` | `333164e49` | `cargo fmt --all -- --check` and clippy `-D warnings` EXIT=0 |
| `r2-test.txt` | `333164e49` | `LOOM_TEST_NO_SKIP=1` workspace test EXIT=0, 3354 `ok`, 0 failed; the new test prints `ok` (line 294) |
| `r2-xtask.txt` | `333164e49` | `cargo --locked xtask ci` EXIT=0 |
| `r2-mutants.txt` | `333164e49` | `mutants-r2.json`: m6481 (new), and m6473 and m6474 re-specified (their r1 `old` text was removed by the redesign; same ids, same behaviour): every control green, 3 of 3 KILLED |

| Id | Mutant | Killed by |
| --- | --- | --- |
| m6481 | ready forgets the entry, so exit never retries a failed removal | `a_removal_that_failed_early_is_tried_again_at_exit` |
| m6473 (re-spec) | ready removes the settings file without a `SessionStart` | `ready_without_session_start_removes_the_mcp_config_and_keeps_the_settings_file` |
| m6474 (re-spec) | exit leaves the mcp-config file | `a_removal_that_failed_early_is_tried_again_at_exit`, `exit_removes_both_whether_or_not_the_session_ever_got_ready`, `only_the_named_sessions_files_are_touched_and_a_repeat_or_unknown_id_is_harmless` |

First id NOT used: m6482. The r1 table's m6473/m6474 rows describe the pre-redesign code (their `mutants.json` specs are now BAD-SPEC by design). m6480 was not re-run: its text and the code under it are unchanged. The new test fails, never skips, when directory permissions do not bind (root).

## Windows leg W2 (the Lead's, on the tip `f88a2c8fe`, tree `8bcb85ced9a90a278589b98468605956b428aa58`)

W1 (runs 48069236657 and 48069327991, tip `5d6a44c57`) was GREEN but superseded by the fix round and was not collected. W2 was collected with `judge/ci/collect.mjs <download> win-w2-<n> --tree 8bcb85ced...`; collect refused nothing, and its summary says `completeness=UNCHECKED` (a `--tree` run has no request to plan from), so the per-OS name check below was done separately. Each EXIT is the job's own. Every collected log blob is byte-identical to its download (`git hash-object --path=<file> <download-file>` equals `git hash-object <committed file>`, 8 of 8; `SUMMARY.txt` is written by collect and has no download counterpart).

| Run | Request | Windows | Linux | `expectTests` `... ok` (Windows, Linux) |
| --- | --- | --- | --- | --- |
| 48077283230 (`win-w2-1`) | `request-cargo-1.json` | EXIT=0, 4 passed | EXIT=0, 4 passed | 4/4, 4/4 |
| 48077391703 (`win-w2-2`) | `request-cargo-2.json` | EXIT=0, 21 passed | EXIT=0, 22 passed | 14/15, 15/15 |

Request 2 on Windows: the one name not present is `spawn::session_files::tests::a_removal_that_failed_early_is_tried_again_at_exit`, which is `#[cfg(unix)]` on the whole function (a read-only directory is the only way to make the removal fail here) and so does not exist in a Windows build; Windows runs one test fewer than Linux (21 against 22) for that reason alone. The names were checked by `grep -F "test <name> ... ok"` in each OS's `<os>-cargo.txt`. Every other name prints `... ok` on both. Nothing in this section edits a log; no file under `crates/`, `docs/`, `Cargo.toml` or `Cargo.lock` changed after `f88a2c8fe`.

## What the checks do not cover

- Nothing ran on Windows from this branch.
- `m6479` is killed through the one test whose fake filesystem reuses an inode; the real ext4 reuse the gen 538 note describes is not reproduced here.
- The file-removal tests use a real temp directory on Linux; a file held open on Windows is not tested.
- Nothing is wired: no test proves a spawn, a ready event or the boot calls any of these pieces (3c-3b-2, 3c-4b and the boot wiring own that).
- The matcher test reads the reference copy of `tool-attribution.ts` from the checkout; it fails without it.
