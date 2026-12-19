# Card 1fb8c521: loom-store question audit, inbox and attachment-record reads

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <40-hex commit> <leg>`; logs are scrubbed. Linux only (judgebox). Production code commit `ad4f40d43` plus the rustfmt commit `389887763`; every later commit touches only `judge/`, `docs/` and this folder, so `git rev-parse <tip>:crates` is the same tree hash (`24c37077f9aeead7a1ec172d3446556865347391`) before and after every mutant run. A mutant is applied to the box copy only and the folder is removed; nothing was ever restored because nothing in the worktree was changed.

| File | What it shows |
| --- | --- |
| `box-check.txt` | `cargo check --locked --workspace` at `ad4f40d43`: EXIT 0. |
| `box-fmt.txt` | RED: nine rustfmt diffs at `ad4f40d43`. Fixed in `389887763`. |
| `box-fmt-2.txt`, `box-clippy.txt`, `box-test.txt` | `389887763`: fmt, clippy `-D warnings` and `cargo test --workspace` with `LOOM_TEST_NO_SKIP=1` (new tests listed in the log), all EXIT 0. |
| `box-xtask-ci.txt`, `box-slice.txt` | `cargo xtask ci` and the slice-compare at `2797c80a9`: EXIT 0. |
| `box-mutant-<name>-red.txt`, `mutants/<name>.patch` | One production mutant each. Every patch passes `git apply --check` alone against the production tree, every log is RED with the killing test(s) named, and the box copy is discarded after the run. |

## Mutants: prediction before the run, result

| Mutant | Predicted killer | Killed by |
| --- | --- | --- |
| `split-closure` (the real `question_attachment_mark_opened` rewritten as a load job and a store job) | `racing_opens_of_one_attachment_...`, `racing_opens_of_two_attachments_...` | exactly those two |
| `first-open-guard` (drop the already-stamped return) | `the_first_open_stamps_and_a_later_open_keeps_...` and the two races | exactly those three |
| `opened-at-truthiness` (`Some("")` counts as opened) | `an_empty_opened_at_counts_as_never_opened_...` | exactly that one |
| `attachment-id-match` (any entry with an `id` matches) | the reads of id `1`, the absent-id cases | five tests, the three predicted plus `every_shape_of_no_record_stamps_nothing_...` and the split control (it reads through `record`). The two-attachment race did NOT fail: its racers all stamp the first entry consistently, so it cannot see this mutant. |
| `fail-closed-stamp` (write the column even when the matched entry does not deserialize) | `every_shape_of_no_record_stamps_nothing_and_writes_nothing` | exactly that one |
| `key-order-sorted` (rewrite the column with sorted keys, as a build without `preserve_order` would) | `a_stamp_rewrites_the_column_keeping_every_entrys_key_order_and_unknown_fields` | that test and three that compare the whole column text |
| `audit-empty-string` (`Some("")` is a filter) | `an_empty_filter_string_is_no_filter` | exactly that one |
| `audit-state-wins` (apply `exclude_consumed` beside an explicit state) | `an_explicit_state_wins_over_excluding_consumed` | exactly that one |
| `audit-exclude-dismissed` (a dismissed notice stays in the default audit) | `excluding_consumed_drops_...` | that test and `an_empty_filter_string_is_no_filter` (it excludes consumed too) |
| `audit-stale-pending-only` (stale for any state) | `an_unfiltered_audit_lists_...` | exactly that one |
| `inbox-filer-join` (name from the routed seat, not the filer) | `an_inbox_item_carries_the_filers_name_...` | exactly that one |
| `inbox-orphaned-missing` (a hard-deleted seat is not orphaned) | `an_inbox_item_carries_the_filers_name_...` | exactly that one |
| `inbox-dismissed-notice` (the default inbox keeps dismissed notices) | `the_default_inbox_is_what_a_human_can_act_on_newest_first` | that test and `requests_filed_in_the_same_millisecond_all_list` |
| `insert-attachments-dropped` (the insert writes NULL) | `attachments_are_stored_as_the_column_text_...` | exactly that one |

No mutant survived.

## Not covered by a mutant or a test

- `is_live` accepting only `live` (dropping `starting`): not mutated; `qd` in the inbox and audit tests is a starting seat, so it would be caught, but it was not run.
- `a_duplicate_id_resolves_to_the_first_entry` would survive a mutant that picks the last match only if no other test saw the duplicate; not run.
- The ORDER BY itself: tests assert it with distinct `created_at` values, and a tie asserts the set only.
- Windows: not run. Nothing here is path, OS or cfg sensitive, so no `windows-cargo-request.json` was written.
