# Evidence index, card aa6042d4 (an agent skill write fails closed when the bundled skill set cannot be read)

Code under test: `crates/loom-skills/src/agent_guard.rs` (+ `tests.rs`), `tracked.rs` (`try_bundled_names`, `bundled_from`), `seed.rs` (`retire_orphaned_bundled_skill_dirs`). Every leg ran on judgebox through `box.sh` and `legs.sh` (source is `git archive` of the named sha; every log prints the archive's own commit id). Round 2 is the final code tip `6029761636bad239b6d7a28d4e5ce26a3f7eae21`; round 1 (`dd2069f8c445863d6814e0d995c5fdc96284401c`, kept as history) differs only in the bundled refusal text, which round 2 aligns with the reference.

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` | `fmt-2.txt` | EXIT=0 (round 1 `fmtfix-1.txt`: patch of 0 bytes) |
| clippy `--workspace --all-targets -D warnings` | `clippy-2.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `test-2.txt` | EXIT=0, 2090 passed, 0 failed, no `SKIP:` line |
| `cargo xtask ci` | `xtask-2.txt` | EXIT=0 |
| crate mutants `m5568` to `m5578` (11) | `mutants-2.txt` | controls green (`agent_guard::` 8, `tracked::` 12, `seed::` 20); all 11 KILLED; tree hashes equal before and after |

Platforms: Linux on judgebox. **Windows is not run by me**: it is the Lead's run (`cargo test -p loom-skills`). `a_directory_the_process_cannot_list_refuses` is unix-only and skips elsewhere through `test_support::skip`.

## Mutants

| Id | Mutation | Killing test(s) |
| --- | --- | --- |
| `m5568` | an unreadable asset directory reads as an empty set | the missing-directory, file-as-directory, mode-000 and human-stays-open tests of `agent_guard::tests` |
| `m5569` | an entry that cannot be listed is skipped | `tracked::tests::one_entry_that_cannot_be_listed_makes_the_whole_set_unknown` |
| `m5570` | a bundled name passes the guard | `agent_guard::tests::a_bundled_name_is_refused_by_name_and_any_other_name_passes` |
| `m5571` | an unreadable set passes the guard | the same four as `m5568` |
| `m5572` | a name with a base snapshot reads as bundled | `a_store_name_with_a_base_snapshot_or_agent_stamp_is_not_bundled_unless_the_asset_set_says_so` |
| `m5573` | an empty readable set is refused | `a_readable_empty_asset_directory_means_nothing_is_bundled` and the base-snapshot test |
| `m5574` | the retire reads an unreadable set as empty | `seed::tests::an_unreadable_bundled_set_retires_nothing_while_a_readable_one_retires_the_same_pristine_copy` |
| `m5575` | the unreadable refusal text drops the remedy | `the_refusal_texts_are_pinned` |
| `m5576` | the bundled refusal text changes | `the_refusal_texts_are_pinned` |
| `m5577` | a file in the asset directory counts as bundled | `tracked::tests::the_bundled_set_is_the_asset_directories_only_and_an_unreadable_one_is_an_error_not_an_empty_set` and `tracked::tests::one_entry_that_cannot_be_listed_makes_the_whole_set_unknown` |
| `m5578` | the human write is refused while the set is unreadable | `a_refused_check_writes_nothing_and_the_human_write_stays_open_while_the_set_is_unreadable` |
| `m5579` | the setup `skill_write` skips the guard | `setup_tools::tests::skills::an_unreadable_bundled_set_refuses_every_write_with_the_new_text_and_writes_nothing` (also the bundled-name, reference-order and one-store-call tests; `mutants-3.txt`, control 16 green) |

## Round 7: final, after the forward merge of `e8099ae50` and `2740a29af`

Code tip `a2cac11cc545fdbc489998a367f20898ffde0e93` (merge of rust-port into the round-6 tip; no code change of mine). Legs: `fmt-7.txt` EXIT=0, `clippy-7.txt` EXIT=0, `test-7.txt` EXIT=0 (2258 passed, 0 failed, no `SKIP:`), `xtask-7.txt` EXIT=0, `mutants-7.txt` EXIT=0 with `m5640`, `m5641` and `m5579` KILLED (control 16 green, tree hashes equal before and after). Round 6 is superseded by this merge.

## Round 6: the fix round (review findings of the Code Reviewer and the RPR)

Code tip `c257e7c6c878392acbc33ee11199a8048178aaf0`, no forward merge. Changes: `a_directory_the_process_cannot_list_refuses` is `#[cfg(unix)]` on the whole function (the `#[cfg(not(unix))]` skip arm failed every `LOOM_TEST_NO_SKIP=1` Windows job); `try_bundled_names` and `BundledSetUnreadable` are `pub(crate)`; records and this README corrected. Legs: `fmt-6.txt` EXIT=0, `clippy-6.txt` EXIT=0, `test-6.txt` EXIT=0 (2157 passed, 0 failed, no `SKIP:`), `xtask-6.txt` EXIT=0, `mutants-6.txt` EXIT=0. The round-5 logs above are history and still say what they said.

| Id | Mutation | Killing test |
| --- | --- | --- |
| `m5640` | the guard runs before the store lock job and not inside it (a read-then-write split) | `setup_tools::tests::skills::the_bundled_check_and_the_write_are_one_store_call_so_a_seed_cannot_land_between_them` (control 16 green) |
| `m5641` | the guard and the write are two separate store jobs | `setup_tools::tests::skills::each_skill_call_takes_the_store_lock_exactly_once_and_a_refused_write_never_takes_it` (same control) |

`b658b1e6`'s split mutant `m5516` is OBSOLETE: it mutates the deleted `bundled_name_error`, so at this tree it is a compile error and not a kill. `m5640` and `m5641` replace it. `mutate.mjs` gained an optional `edits` list (several old/new pairs in one file) for them.

## Rounds 3 and 4: after `b658b1e6` and `65acbc2e` landed

The setup `skill_write` job calls `agent_write_guard` inside the same store job. Round 3 (`bb9ef622837b7c2b7778cb204223058cda19a97a`, merge of `ee8063c5a`) is history: it predates the `65acbc2e` landing (`088021973`).

**Final, round 5, code tip `d8677ea86fb6e4eec5a71832b7692f48014b676a`** (contains `38bf67c9e`): `fmt-5.txt` EXIT=0, `clippy-5.txt` EXIT=0, `test-5.txt` EXIT=0 (2157 passed, 0 failed, no `SKIP:`), `xtask-5.txt` EXIT=0 (`xtask ci: ok`), `mutants-5.txt` re-ran `m5579` (KILLED, control green, tree hashes equal). Round 4 is superseded by this merge. The `38bf67c9e` change touches neither loom-skills nor loom-mcp. Round 4 below is history.

**Round 4, code tip `6d95e0394ec0358d61fd70cdbfeda7c38659af25`** (contains `088021973`): `fmt-4.txt` EXIT=0, `clippy-4.txt` EXIT=0, `test-4.txt` EXIT=0 (2153 passed, 0 failed, no `SKIP:`), `mutants-4.txt` re-ran `m5579`, `m5568` and `m5574` (KILLED, controls green, tree hashes equal before and after). `m5569` to `m5578` other than those two were last run in round 2 on the helper's own code, which the merges did not touch.

## What is not covered

- The Platform Lead's `skill_write`/`skill_edit` (P8-7, not built; they take the same `agent_write_guard`; see `docs/cutover-notes.md`, card `aa6042d4`).
- No judge scenario was run: none boots over an unreadable asset directory (listed in the cutover notes).
