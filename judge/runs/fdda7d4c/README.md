# Card fdda7d4c: loom-store tasks write path, relation edges and deferral edges (aggregate 16, P8-1 split)

Scope: `crates/loom-store` (`task_write`, `task_edges`, `tasks::task` made crate-visible, `testing::{seed_card, card_column}`) and `crates/loom-contract` (`edge_state`, `task_write`, `EdgeKind::{as_str, parse}`, `RelationRow`, `Maybe::apply`). TS reference: this worktree's `packages/daemon/src/db.ts` 9975 to 10407 and `tasks/edge-state.ts`. Behaviour differences, named gaps, the "P8-3 owes" list and decision verdicts: `docs/cutover-notes.md`, section "loom-store: tasks write path, relation edges and deferral edges (aggregate 16, card `fdda7d4c`)". Approved plan: Lead gen 539 (store only, getWorkerBranchTaskMap deferred, stamp writer blind, `EdgePatch` in loom-contract; plus the Lead's later request for the `apply_blocks_patch` race test).

Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10). Linux only on the box. **No cargo ran on this Windows host except RAM-gated `cargo check -j 2 -p loom-contract -p loom-store --tests`** (green before every commit). The Windows leg is the Lead's: `request-cargo-1.json` (16 expected tests as full `module::tests::name` paths, 3 testFilter substrings) and `request-cargo-2.json` (the 4 held-queue tests); each path contains a filter and prints `ok` in `r5-test.txt`.

`LEGS` = `6c7969a48` (the final code commit of the second fix round: the merge of rust-port `35b94cc4a` plus the held-queue tests; the first fix round's code commit was `e6fa7c476`, the first done report `460aa7456`). The `r5-*` legs all ran at `LEGS`. Later commits are evidence and doc only: `git diff LEGS TIP -- crates Cargo.toml Cargo.lock xtask packages` is empty.

A solo landing squashes this branch's history, so no `<commit>:<path>` is a durable citation. Every file a fix range overwrote is kept byte-exact as a file: `r1-first-round/` holds the first done report's versions (`git show 460aa7456:<path>`, `cmp`-equal), and nothing under `r4-*` or `r5-*` is ever rewritten. The top-level `fmt.txt`, `clippy.txt`, `test.txt`, `xtask.txt`, `mutants.*` and `slice-compare.txt` are the first fix round's versions (header commit `70d19a32a`), superseded by `r5-*`.

| File | Commit | What it shows |
| --- | --- | --- |
| `fmt-red-1.txt`, `fmt-red-2.txt`, `fmt-red-3.txt` | various | `cargo fmt --check` RED on successive cuts (layout applied by hand from the logs) |
| `r1-fmt.txt`, `r1-clippy.txt`, `r1-xtask.txt` | `b1adc5989` | first-round fmt, clippy, xtask: all EXIT 0 |
| `r1-test-red-fk.txt` | `b1adc5989` | RED: 4 new tests failed on a FOREIGN KEY error in my fixtures; fixed in `9cd97aacf` |
| `r1-first-round/{fmt,clippy,test,xtask,mutants,slice-compare}.txt`, `mutants.json`, `README.md`, `request-cargo.json`, `privacy-grep.txt` | `9cd97aacf` | the first done report's legs (all green) and records, byte-exact from `460aa7456`; superseded |
| `fmt.txt`, `clippy.txt`, `test.txt`, `xtask.txt`, `mutants.*`, `slice-compare.txt` | `70d19a32a` | the first fix round's legs (these files overwrote the first-round ones, whose copies are above); superseded by `r5-*` |
| `store-red-no-transaction.txt` | `de06e3c2a` | first-round seeded bug (relocate and blocks patch without a transaction): 2 FAIL. Superseded by `r4-store-red-no-transaction.txt` |
| `r2-fmt.txt`, `r2-clippy.txt`, `r2-xtask.txt`, `r2-test-red-signal.txt` | fix-round cuts | intermediate fix-round legs; `r2-test-red-signal.txt` is a RED where a test expected an inbox signal no request justified (fixed in `c9e19cffd`) |
| `r3/*` | `c9e19cffd` | fix-round legs at an intermediate commit; superseded by `r4-*` and the `70d19a32a` legs. Its mutants run listed two mutant specs that did not kill as written (fixed in `70d19a32a`) |
| `r4-fmt.txt`, `r4-clippy.txt`, `r4-test.txt` | `e6fa7c476` | the first fix round's fmt, clippy and workspace test: all EXIT 0 |
| `r5-fmt-1.txt`, `r5-clippy.txt` (`-D warnings`), `r5-test.txt` (`LOOM_TEST_NO_SKIP=1`, workspace, 3200 ok), `r5-xtask.txt` (`cargo xtask ci`), `r5-slice-compare.txt` | `6c7969a48` (`LEGS`) | all EXIT 0 |
| `r5-store-green.txt` | `6c7969a48` | `loom-store --lib`: 884 passed, 0 failed, including the 4 held-queue tests |
| `r5-mutants-m6366.txt` | `6c7969a48` | control (46 tests, 0 failed) green; m6366 (the Store scan method rewritten as a read job plus a blind write job) KILLED, 3 failed: `a_scan_queued_before_a_landing_runs_first_and_the_landing_is_the_last_word` (left `(Some("s"), Some("backfill"))`, right `(Some("real"), None)`), `scans_racing_a_landing_never_clobber_it` and `the_store_methods_reach_the_free_functions` |
| `mutants.json` | `6c7969a48` | the 22-entry spec; the other 21 mutants were last run at `70d19a32a` (`mutants.txt`: 22 of 22 KILLED) and no code under them changed since |
| `r4-store-red-no-transaction.txt` | `f4de57d96` | seeded bug: the Store wrappers `task_relocate`, `task_delete` and `task_blocks_apply` drop `in_tx`. `loom-store --lib`: 877 pass, exactly 3 FAIL: `a_relocation_that_fails_at_its_last_step_leaves_nothing_moved`, `a_deletion_that_fails_at_the_row_delete_leaves_children_and_edges_alone`, `a_patch_whose_diff_fails_part_way_leaves_every_edge_as_it_was`. Restored by `3fed33f1e` (`git diff 4d3bc8f7e 3fed33f1e -- crates` is empty) |
| `request-cargo-1.json`, `request-cargo-2.json` | tip | Windows leg requests (16 and 4 full-path expected tests), each verified `ok` in `r5-test.txt` |
| `win-r2/` | tree `feff93232f4a` | history: an earlier GitHub runner run (run 48042755991), Windows and Linux EXIT 0, 71 passed, 0 failed |
| `win-r3-1/`, `win-r3-2/` | branch tip `d9a7ec7c0` (tree `511e89e37fe7`) | runs 48047566503 (`request-cargo-1`) and 48047649820 (`request-cargo-2`): Windows and Linux EXIT 0; 75 passed and 46 passed, 0 failed |
| `win-r4-1/`, `win-r4-2/` | trial merge with rust-port `7c571d63d` (tree `71cf48d473c3`) | runs 48048394494 (75 passed) and 48048473985 (46 passed): Windows and Linux EXIT 0, 0 failed. r4 is the combined tree that will land; its crates match `6c7969a48` plus rust-port. The request each used is `request-used-by-lead.json` in the Lead's download dir (tags renamed), not copied here |
| `eol-guard.txt`, `privacy-grep.txt` | tip | EOL guard and the NUL-stripped privacy grep (categories only) |

Fix-round tests added: guarded stamp scan and blocker fill (`scans_racing_a_landing_never_clobber_it`, `a_scan_that_decides_on_one_read_and_writes_in_another_clobbers_a_landing_in_between`, `racing_blocker_fills_stamp_a_card_once_and_exactly_one_racer_wrote_it`, `a_blocker_fill_split_into_a_read_then_a_write_lets_every_racer_believe_it_may_stamp`, `a_scan_never_overwrites_a_real_landing_with_a_different_sha`, `a_blocker_fill_stamps_only_a_card_with_no_sha_and_says_whether_it_did`); the signals (`a_delete_says_whether_a_request_names_the_card`, `a_relocation_with_no_request_to_move_says_so`, `the_update_signals_the_inbox_only_when_the_title_or_column_changed_and_a_request_names_the_card`); and the relocate and delete fault tests, now run through the Store methods and RED-proven by the seeded no-transaction commit above (this closes the first round's named gap that the delete fault test was never shown RED).

Held-queue tests (`queued_behind_a_held_thread` in `task_write/tests.rs`): the DB thread is one FIFO queue, so a test parks it on a job that waits on a std channel, queues the opening job of the scan (or blocker fill), then of the landing, and releases. Correct code runs [scan, landing] and the landing is the last word (`a_scan_queued_before_a_landing_runs_first_and_the_landing_is_the_last_word`, `a_blocker_fill_queued_before_a_landing_runs_first_and_the_landing_is_the_last_word`). The split twins (`a_scan_split_into_a_read_job_and_a_write_job_clobbers_a_landing_queued_between_them` and the fill equivalent) run the same scenario with a read job and a blind write job and assert the clobber, so they pin the RED shape. The order is deterministic on the current-thread runtime: a spawned task runs to its first await, past its queue send, at the yield. Earlier README text that said the race test could not order a landing between a scan's read and write was wrong for this queue; the bare race test `scans_racing_a_landing_never_clobber_it` is only probabilistic, and m6366 fails it too, but the deterministic kill is the held-queue test above. The blocker fill is one UPDATE statement, so a split rewrite of its Store method has no registered mutant; its split twin stands as the shape that would go RED.

## Atomicity (gap inventory 3.1)

All with 8 racers released together by a barrier (`testing::released_together`), no racer errors allowed, and a split-closure variant asserting the RED shape.

| Method | Race test (one closure) | Split variant (RED shape) | Mutant |
| --- | --- | --- | --- |
| `update_task_checked` | `racing_checked_updates_of_one_base_apply_exactly_one_and_the_rest_see_the_winner`: 1 Applied, 7 Stale at version 2, stored version 2 | `the_checked_update_split_into_a_read_then_a_write_lets_every_racer_overwrite_the_others`: all 8 read version 1 and 8 writes land (version 9) | m6349 rewrites the `Store` method as read job plus write job: the race test fails with `(8, 0)` where `(1, 7)` is expected |
| `insert_relation` | `racing_inserts_of_one_relation_write_it_once_and_exactly_one_racer_wrote_it` | `the_relation_claim_split_into_a_read_then_an_insert_lets_every_racer_believe_it_wrote_it` (only the unique key `(from_task_id, to_task_id, type)` keeps one row; pinned by `the_relation_key_is_the_pair_and_the_type`) | none (single `INSERT OR IGNORE`) |
| `delete_relation` | `racing_removals_of_one_relation_remove_it_once` | none: one statement, nothing to split | none |
| `append_deferred_item` | `racing_appends_to_one_card_all_land` | `an_append_split_into_a_read_then_a_write_loses_every_item_but_the_last` | m6354 splits the method; the race test fails with one item left of eight |
| `set_deferred_item_status` | `racing_status_changes_on_different_items_all_survive` | `a_status_change_split_into_a_read_then_a_write_keeps_only_the_last_flip` | none |
| `apply_blocks_patch` (Lead's request) | `racing_patches_on_one_card_end_in_one_serial_result_never_a_mix`: 8 patches each replacing the card's declared in-set and out-set; the final edge set must equal one patch applied alone | `a_patch_split_into_a_read_then_a_diff_write_mixes_every_racer_s_edges`: every racer reads the empty edge set, computes its diff with `edges_after_patch` and writes only the diff; the result is the 16-edge union, no serial result. Deterministic: the barrier sits between the read and the write | none; see the note |

`apply_blocks_patch` is not a winner claim, but a read-modify-write; one DB job serialises it today and the race test is what keeps it so. There was no spare mutant id for a split rewrite of its `Store` method; the split variant stands as the shape that would go RED. Its failure atomicity (a diff that fails part way rolls back the earlier delete) is separate and shown RED by the seeded no-transaction commit above.

`relocate_task` and `delete_task` are single-transaction writes, not claims: their guarantee is that a failing step leaves nothing moved. `a_relocation_that_fails_at_its_last_step_leaves_nothing_moved` injects the fault with a `BEFORE UPDATE ON questions` trigger (the last statement), and `a_deletion_that_fails_at_the_row_delete_leaves_children_and_edges_alone` with a `BEFORE DELETE ON tasks` trigger. Both are shown RED by the seeded no-transaction commit (`r4-store-red-no-transaction.txt`).

## Stamp writers (record 494332aa)

`update_task` clears `merged_stamp_source` exactly when the patch names `merged_sha` (a value or `null`) and carries it forward otherwise (m6347, m6348 and three tests). `rewrite_merged_stamp_blind` takes a `StampRewrite`: only `Backfilled` can write a stamp and it always carries its source; `Dropped` and `TierDropped` are the only marker-free writes. It is blind like TS (`setTaskMergedInfoNoTouch`) and crate-internal. The route's guard (server.ts 5217 to 5261) now lives in the store: `Store::task_stamp_scan` re-reads and writes in one job, never overwriting a real landing, and `Store::task_blocker_stamp_fill` is one guarded UPDATE. What P8-3 still owes (the route's own pre-filter, `try/catch` and `resolved.repoKey`) is in the cutover notes.

## What these checks do not cover

- No REST route or MCP tool reads these writers, so `slice-compare` only proves nothing already ported regressed; behaviour is pinned by unit tests derived from reading db.ts, not by a differential against the TS daemon.
- The box legs are Linux only. Windows ran through the GitHub runner legs in the table above (`win-*`): the held-queue tests, whose ordering relies on the current-thread runtime, are green on both OSes in `win-r3-2` and `win-r4-2`. Those collects are `--tree` runs, so `SUMMARY.txt` says completeness is unchecked; the 16 of 16 and 4 of 4 expected-test results are the Lead's reading of the runs, not a check this record repeats.
- `apply_blocks_patch`'s race has no registered mutant (its failure atomicity is shown RED by the seeded commit).
- `recordTitlePolicyMatches` and the question-inbox notifications are not ported (named gaps in the cutover notes).
- A second process on the same database file is not exercised.

## Process notes

- An empty bash heredoc was attempted once as a Python probe and denied by the classifier; nothing ran.
- Host RAM was 1.4 to 2.4 GB, so no cargo ran here and a background chain was memory-reaped once; the killed partial xtask run is ABORTED and was rerun on the box. The fix round's rustfmt layout was applied by hand from the box's fmt logs.
- `node packages/daemon/test/working-tree-eol-guard.mjs --fix` (the guard's own repair) rewrote the new source files and evidence logs to CRLF in the working tree; the committed blobs are LF.
