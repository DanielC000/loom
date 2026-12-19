# Card fdda7d4c: loom-store tasks write path, relation edges and deferral edges (aggregate 16, P8-1 split)

Scope: `crates/loom-store` (`task_write`, `task_edges`, `tasks::task` made crate-visible, `testing::{seed_card, card_column}`) and `crates/loom-contract` (`edge_state`, `task_write`, `EdgeKind::{as_str, parse}`, `RelationRow`, `Maybe::apply`). TS reference: this worktree's `packages/daemon/src/db.ts` 9975 to 10407 and `tasks/edge-state.ts`. Behaviour differences, named gaps, the "P8-3 owes" list and decision verdicts: `docs/cutover-notes.md`, section "loom-store: tasks write path, relation edges and deferral edges (aggregate 16, card `fdda7d4c`)". Approved plan: Lead gen 539 (store only, getWorkerBranchTaskMap deferred, stamp writer blind, `EdgePatch` in loom-contract; plus the Lead's later request for the `apply_blocks_patch` race test).

Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10). Linux only on the box. **No cargo ran on this Windows host except RAM-gated `cargo check -j 2 -p loom-contract -p loom-store --tests`** (green before every commit). The Windows leg is the Lead's: `request-cargo.json` (16 expected tests as full `module::tests::name` paths, 3 testFilter substrings; each path contains a filter, and each prints `ok` in `test.txt`).

`LEGS` = 9cd97aacf (the commit the final fmt, clippy, test, xtask, mutants and slice legs ran at). The tip differs from `LEGS` only by files under `judge/runs/fdda7d4c/` and by a seeded-bug commit and its exact `git revert`: `git diff LEGS TIP -- crates docs Cargo.toml Cargo.lock xtask packages` is empty.

| File | Commit | What it shows |
| --- | --- | --- |
| `fmt-red-1.txt` | `1a47e086a` | `cargo fmt --check` RED on the first cut: 24 rustfmt diffs (applied by hand from this log) |
| `r1-fmt.txt`, `r1-clippy.txt`, `r1-xtask.txt` | `b1adc5989` | first-round fmt, clippy, xtask: all EXIT 0 |
| `r1-test-red-fk.txt` | `b1adc5989` | `cargo test --workspace` RED: 4 new tests failed on a FOREIGN KEY error in my fixtures (relocation target project `q` and the `questions.session_id` parent were not seeded); fixed in `9cd97aacf` |
| `fmt.txt`, `clippy.txt`, `test.txt`, `xtask.txt` | `LEGS` | fmt, `clippy -D warnings`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`, `cargo xtask ci`: all EXIT 0 |
| `mutants.json`, `mutants.txt` | `LEGS` | m6345 to m6358: three green controls (31, 7, 19 tests, 0 failed) and all 14 KILLED by assertion |
| `slice-compare.txt` | `LEGS` | `slice-compare` built in the tree: EXIT 0, 105 of 105 raw-text equal |
| `store-red-no-transaction.txt` | `de06e3c2a` | seeded bug: `relocate_task` and `Store::task_blocks_apply` run without their transaction. 867 pass, 2 FAIL: `a_relocation_that_fails_at_its_last_step_leaves_nothing_moved` and `a_patch_whose_diff_fails_part_way_leaves_every_edge_as_it_was`. Reverted in `4664df55c` |
| `eol-guard.txt`, `privacy-grep.txt` | tip | EOL guard and the NUL-stripped privacy grep (categories only) |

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

`relocate_task` and `delete_task` are single-transaction writes, not claims: their guarantee is that a failing step leaves nothing moved. `a_relocation_that_fails_at_its_last_step_leaves_nothing_moved` injects the fault with a `BEFORE UPDATE ON questions` trigger (the last statement), and `a_deletion_that_fails_at_the_row_delete_leaves_children_and_edges_alone` with a `BEFORE DELETE ON tasks` trigger. The relocation test is shown RED (seeded commit). The deletion test was NOT shown RED: removing `delete_task`'s transaction needs a multi-line edit of its closure and I did not seed it; a named gap.

## Stamp writers (record 494332aa)

`write_update` clears `merged_stamp_source` exactly when the patch names `merged_sha` (a value or `null`) and carries it forward otherwise (m6347, m6348 and three tests). `rewrite_merged_stamp` takes a `StampRewrite`: only `Backfilled` can write a stamp and it always carries its source; `Dropped` and `TierDropped` are the only marker-free writes. It is blind like TS; the route's guard (server.ts 5217 to 5261) is listed under "P8-3 owes" in the cutover notes.

## What these checks do not cover

- No REST route or MCP tool reads these writers, so `slice-compare` only proves nothing already ported regressed; behaviour is pinned by unit tests derived from reading db.ts, not by a differential against the TS daemon.
- Linux only on the box; Windows is the Lead's `request-cargo.json` leg (a gap until it runs).
- `delete_task`'s fault test was not shown RED (see above); `apply_blocks_patch`'s race has no registered mutant.
- `recordTitlePolicyMatches` and the question-inbox notifications are not ported (named gaps in the cutover notes).
- A second process on the same database file is not exercised.

## Process notes

- An empty bash heredoc was attempted once as a Python probe and denied by the classifier; nothing ran.
- `node packages/daemon/test/working-tree-eol-guard.mjs --fix` (the guard's own repair) rewrote the new source files and evidence logs to CRLF in the working tree; the committed blobs are LF.
