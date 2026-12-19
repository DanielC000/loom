# 8515e576: the fleet hub session delta

Scope and verdicts: `docs/cutover-notes.md`, "`/ws/fleet`: the session delta". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout). Logs are verbatim apart from the EOL guard's `--fix` rewrite of line endings (stat-only, no text change). Round 1 (everything down to "What the checks do not cover") is SUPERSEDED for the crates by round 2 at the end; its logs are kept. The crates were identical from `6c2a61540` to the end of round 1.

| Log | Tip | Result |
|---|---|---|
| `fmt-1.txt` | `c028bf9e5` | EXIT=1, `pub use` order in `loom-gateway/src/lib.rs` (kept; fixed in `6c2a61540`) |
| `fmt-2.txt` | `4dd833716` | EXIT=0 |
| `clippy-1.txt` | `6c2a61540` | EXIT=0, `--workspace --all-targets -D warnings` |
| `test-1.txt` | `4dd833716` | EXIT=0, `LOOM_TEST_NO_SKIP=1`, 3584 passed, 0 failed (summed from every `test result:` line); the 12 new tests each print `... ok` |
| `xtask-1.txt` | `3c6106022` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-m6631.txt` to `mutants-m6638.txt` | `3c6106022` | one id per call, each KILLED (`ran=1 failed=1`) after its own control (`ran=1 failed=0`) |

## Mutants (`mutants.json`)

| Id | Change | Killed by |
|---|---|---|
| m6631 | a repeated dirty id is queued again | `a_burst_on_two_ids_is_one_store_job_and_one_frame_each_in_first_marked_order` |
| m6632 | a missing row sends no frame | `a_missing_row_is_a_remove_frame_carrying_the_id` |
| m6633 | an archived session is read as live (store) | `sessions::tests::items::a_live_row_is_found_with_its_names_and_a_missing_or_archived_one_is_none_in_the_order_asked` |
| m6634 | a mark with no socket still queues and arms | `with_no_socket_connected_a_mark_accumulates_nothing_arms_no_timer_and_reads_nothing` |
| m6635 | one faulty id ends the flush for the rest | `an_id_whose_read_fails_is_skipped_and_the_others_in_the_batch_still_flush` (the kill is the 30 s frame-wait bound at `next`: the good id's frame never arrives. It is a bound failure, not a content assertion) |
| m6636 | the flushed batch is not cleared | `a_burst_on_two_ids_is_one_store_job_and_one_frame_each_in_first_marked_order` |
| m6637 | the remove frame drops the id | `a_missing_row_is_a_remove_frame_carrying_the_id` |
| m6638 | the upsert drops the `drainBlock` key | `a_live_row_is_an_upsert_with_the_judge_key_set_the_rest_row_and_the_three_null_projections` |

## What the checks do not cover

- No Windows run yet: `request-cargo-1.json` is the Windows (and Linux) request; 12 expectTests, 3 filters, full module paths.
- A whole-job store failure (the DB thread gone) is not tested; it cannot be seeded through a live handle.
- No judge scenario ran: none reads `session:remove` or the coalescing, and `ws-fleet-deltas` needs a started session (P8-7).
- Timer arming is shown through `queued()` and the frames, not by counting spawned tasks: a mutant that arms a timer per mark is observably equivalent (the extra timers flush an empty batch) and was not tried. (Round 2 supersedes this bullet: flushes are now serialized and the arming is observed through `pending_jobs`.)

## Round 2: the fix round (RPR 798ef3e8)

Changes: flushes are serialized (the armed flag stays set until the flush has broadcast; a mark made during the read waits in the batch and a re-arm flushes it), tests for both, a key-order test against `toSession`, `Connection.id` back to `pub(crate)`, records fixed (`docs/cutover-notes.md`). Crates tip for every round-2 log below: `05dea7fbe` (the later commits change only `judge/runs/8515e576`).

| Log | Tip | Result |
|---|---|---|
| `win-w1-1/` | merge object `2f40ba4be`, tree `6893e46fe` | **PRE-FIX, superseded, kept.** Windows and Linux cargo run 48190422805: 12/12 passed on each. It ran the round-1 crates and proves nothing about the serialized flush. |
| `clippy-2.txt` | `288623e4b` | EXIT=101, `E0505` in the new key order test (kept; fixed in `05dea7fbe`) |
| `fmt-3.txt` | `288623e4b` | EXIT=0 (before the test fix) |
| `clippy-3.txt` | `05dea7fbe` | EXIT=0, `-D warnings` |
| `fmt-4.txt` | `05dea7fbe` | EXIT=0 |
| `test-2.txt` | `05dea7fbe` | EXIT=0, `LOOM_TEST_NO_SKIP=1`, 3587 passed, 0 failed; the 3 new tests print `... ok` |
| `race-1.txt` | `05dea7fbe` | EXIT=0: the two mid-read tests ran 20 times in a loop, 20 `ok` each, 0 failed |
| `xtask-2.txt` | `05dea7fbe` | EXIT=0 |
| `mutants-m6645.txt` | `05dea7fbe` | KILLED after a control (`ran=1 failed=0`): the re-arm is dropped, so the mark made during the read has no frame. **The kill is the 30 s frame-wait bound at `next` (tests.rs:68), not a content assertion.** |
| `mutants-m6646.txt` | `05dea7fbe` | KILLED after a control: flushes are not serialized; the assertion `pending_jobs() == 2` fails (tests.rs:208), a content assertion. |

`request-cargo-2.json` is the Windows and Linux request for round 2 (15 expectTests, 3 filters, full paths). Its FINAL verdicts are the two runs below, on merge object `f0e38d151` (rust-port `c7565b8ac` plus `dd236c41e`), tree `2546e3b3e`. `git diff 2546e3b3e <landing tip> -- crates Cargo.toml Cargo.lock` is empty, so the landed crates are the tested ones. `win-w1-1` above stays PRE-FIX and superseded.

| Log | Tree | Result |
|---|---|---|
| `win-w2-1/` | `2546e3b3e` | FINAL for `request-cargo-2.json`, run 48195281469: windows EXIT=0 and linux EXIT=0, 15 passed, 0 failed on each (all 15 expectTests ok) |
| `win-w2-ws/` | `2546e3b3e` | FINAL, whole workspace on Windows, run 48195361597: EXIT=0, 3588 passed, 0 failed (the 3 new tests ok) |

The earlier "no Windows run of the fixed crates" gap is closed by these two runs.

What round 2 does not cover: the race test uses the DB thread's FIFO order to show that no second read is issued while the first is in flight. It cannot observe an inversion of two broadcasts directly, since the reply order of one DB thread is the read order. The 20-run loop shows no timing-dependent pass on Linux only. Of the 8 round-1 mutants only m6636 was re-run on the round-2 crates (`mutants-m6636-r2.txt`, KILLED after a control), because it mutates the one line the flush rewrite touched; the other seven mutate lines round 2 did not change.
