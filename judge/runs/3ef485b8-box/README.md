# Card 3ef485b8: merged stamp source on the Rust task row

Box legs on judgebox (Linux, rustc 1.99.0), one leg per ssh call, `nice`, `-j 4`, MemAvailable >= 6815744 kB checked in the same command. Logs are scrubbed of the box home, user and address. Platform: Linux only for the Rust legs; the Windows side ran a RAM-gated `cargo check --workspace --all-targets -j 2` (clean), no tests.

Two rounds. Round 1 files carry no name prefix; round 2 files are named `round2-*`. An existing log is never edited.

## Round 1: committed tip `9ad48f3ae89755b9efb659f3f71c9dba0270d951`

The sha is stated here, not recorded in the round 1 logs: the archive was made with `git archive` of that sha, and no log echoes it. Round 2 records its source identity in a log (below).

| Leg | Log | Result |
| --- | --- | --- |
| `cargo fmt --check` | `fmt.txt` | EXIT=0 |
| `cargo clippy --workspace --all-targets -j 4 -- -D warnings` | `clippy.txt` | EXIT=0 |
| `cargo test --workspace -j 4` | `test.txt` | EXIT=0, every `test result` line has 0 failed |
| `cargo xtask check` | `xtask.txt` | `xtask check: ok` (run in a `git init` + `git add -A` of the archive, since the check lists files with git) |

Narrative, with no log: the first fmt run, on the earlier commit `943602c97`, was red on one test line; commit `9ad48f3ae` is the formatting fix and corroborates it.

## Mutants (each applied by `sed` to the box copy, restored after; `mutant-run.sh` is the script)

| Mutant | Log | Result |
| --- | --- | --- |
| a: the store mapper reads `None` | `mutant-a-mapper.txt` | `the_stamp_source_marker_reads_back_as_stored_and_null_when_unset` RED |
| a2: the contract field is not serialised | `mutant-a2-contract-serialisation.txt` | `a_board_row_carries_the_stamp_source_right_after_the_verification` RED |
| b: the MCP row keeps the field | `mutant-b-mcp-strip.txt` | `the_stamp_source_never_reaches_a_task_tool_row` RED |
| c: the migration entry is deleted | `mutant-c-migration-column-store.txt`, `mutant-c-migration-column.txt` | the upgraded-db migration test, 10 store task tests and 5 gateway tests (including the board key-position test) RED |
| d: the at-merge gating is dropped | `mutant-d-at-merge-gating.txt` | `a_tier_a_scan_cached_is_never_reported_as_recorded_at_merge` RED |

The mutant logs of round 1 are filtered by `grep -E "^test .*FAILED|^test result|error(\[|:)|EXIT"`. That keeps the failing test lines, the `test result` lines, any line containing `error[` or `error:` (this also keeps unrelated passing `test error::tests::... ok` lines of the crate under test) and `EXIT` lines. It drops the panic message and its site, so those logs show which test failed, not where.

## Round 2: committed tip `c74183aa047037da48b1d88d8dafa523dfbf632f`

Changes: an empty-string marker keeps the at-merge tier (the reference's `source ? null : v` truthiness), with a test; a comment on the gateway unit fixture saying why it is not migrated.

| Leg | Log | Result |
| --- | --- | --- |
| source identity + `cargo fmt --check` | `round2-source-identity-fmt.txt` | the archive extracted on the box, indexed with `git add -Af` and `git write-tree`, gives tree `57525575c6279e17e91688b708e1059ac3bed381`, equal to the expected tree of the tip printed above it; EXIT=0. (Without `-f` the tree differs: six `packages/daemon/test/census/raw/*.log` files are gitignored and so skipped by a plain `git add -A`.) |
| clippy, workspace, `-D warnings` | `round2-clippy.txt` | EXIT=0 |
| `cargo test --workspace -j 4` | `round2-test.txt` | EXIT=0, no `test result` line with a failure; includes `an_empty_marker_is_no_marker_as_in_the_reference_truthiness_check` |
| `cargo xtask check` | `round2-xtask.txt` | `xtask check: ok` |
| mutant e: the old `!source.is_null()` check restored | `round2-mutant-empty-marker.txt` | the empty-marker test RED (`left: Null`, `right: "content"`, panic site shown); the other two MCP task tests stay green |

## What is not covered (named gaps)

- **No judge scenario ran.** The goldens that pin the field (`contract-responses-tasks-board.*`, `contract-rest-project-reads.{board,task,tasks}`, `contract-responses-platform.task-{create,get}`) belong to scenarios that `judge/port-steps.json` assigns to P8-7 or to no step, because they call routes and tools the Rust daemon does not serve yet. The one served projection, `GET /api/projects/{id}/board`, is covered by the gateway test `a_board_row_of_the_upgraded_fixture_carries_the_stamp_source_right_after_the_verification` and the contract test on `board_rows`, not by a golden.
- **No stamp writer exists in Rust.** `updateTask`, `setTaskMergedInfoNoTouch` and the REST backfill come with the P8-3 write path (card fdda7d4c); `docs/port-order.md` names record 494332aa for them.
- **The marker is only ever set by a hand-seeded row today:** the Rust daemon refuses a card with a merged ship state.
- The slice fixture `judge/fixtures/slice/loom.db` was written before the column existed and is left as it is: the gateway integration tests boot it (`Store::boot`, which migrates), which is also the upgraded-database check through the real boot path. The gateway's in-crate unit fixture still uses the read-only `Store::open`, so a test there that reads task rows would fail until it is migrated too. The store tests run the migration over `judge/fixtures/slice/schema.sql`, the reference daemon's older shape.
