# Card 75b05567: loom-session holds across boot, one queue source, exit-first select (P8-5 stop-and-review fixes)

Fixes A1-A4 and B7-B8 of the stop-and-review (card `fcd8119d`, Code Reviewer 8a552acf at `e2f0527e7`). Scope: `crates/loom-session` and the `docs/cutover-notes.md` lines for these fixes. Legs ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only on the box; the Windows run is the Lead's (`request-cargo.json`). On this Windows host only a RAM-gated `cargo check -j 2 -p loom-session --tests` ran.

## What changed

| Finding | Change |
| --- | --- |
| A1 | `Holds` live on the `Actor` (`Actor.holds`), not inside `Phase`; `Phase::gates(&Holds)`, `drain_block(.., &Holds, ..)` and `idle_eligible(.., &Holds, ..)` take them; `MarkReady` leaves them alone; `apply_hold` works in every phase. A booting session's gates are `alive`, not `ready`, with the holds applied. |
| A2 | `Vec<Slot>`: a slot owns the `Queued` message and its `Entry`. The planners are generic over `QueueSlot` (`Entry` and `Slot` implement it), so they read the actor's own queue with no copy. `give_up_gen` and `give_up_held_until_ms` left `Queued` (Lead's ruling): they arrive through `Slot::new(message, GiveUp, seq)` and live on the entry only; `Slot::written_text` reads the give-up frame from the entry. `Queued::text_with_delivery_tail` memoises in a `OnceCell`, so it takes `&self` and the drain's length closure can read the queue while the planner holds it. |
| A3 | `select! { biased; exit, commands, output, tick }`. |
| A4 | `publish` uses `send_if_modified` (compare, store, wake only on a change). |
| B7 | `Command::refuse` is an exhaustive match answering each command with the value an exited actor gives. |
| B8 | `SessionRegistry::note_mcp_request(session, router)` reads the registry's injected clock. |

## Evidence

Round 1 ran at the committed code tip `557c5073c` (`*-final.txt`, `mutants-final.txt`). Round 2 (RPR 86465138's rulings) ran at the code tip recorded in the last section (`*-r2.txt`); the round-1 logs say nothing about the round-2 code except where the last section says a leg was not re-run.

| Log | What it shows |
| --- | --- |
| `fmt-red-1.txt` | RED, history: the first `cargo fmt --all -- --check` found 4 hunks (`actor.rs`, `phase.rs` x2, `plan_drain.rs`), applied by hand from the log |
| `unit-red-1.txt` | RED, history: `updating_a_queued_messages_hold_is_honoured_by_the_planner` read `FakeHandle::written()` twice, and that call drains what it returns, so its second expectation was wrong (test bug, fixed in `557c5073c`) |
| `fmt-final.txt`, `clippy-final.txt`, `xtask-final.txt` | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -D warnings`, `cargo --locked xtask ci`: all EXIT=0 |
| `unit-final.txt` | `LOOM_TEST_NO_SKIP=1 cargo test -p loom-session --locked`: 129 passed, 0 failed |
| `test-final.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: 2930 passed, 0 failed, 0 ignored |
| `mutants-final.txt` | m6159-m6170: every control green (`actor::tests` ran 29, `phase::tests` 11, `tests::` 129, each 0 failed), 12 of 12 KILLED, each by an assertion (see below) |

## Mutants (ids m6159-m6170, 12 of 12 used; m6171-m6175 unused)

The predictions were written in the checkpoint before any run. m6169 as planned (a Stop-value mutant) had no one-line form, so the id went to a different mutant (a booting phase that reads no holds); the Stop value is covered by m6168's test, which compares every command's refusal with an exited actor's answer.

| Id | Fix | Mutant | Killed by (observed) |
| --- | --- | --- | --- |
| m6159 | A1 | the old early return: a hold is dropped while booting | `a_drain_hold_set_while_booting...`, `a_draft_typed_while_booting...`, `a_human_message_is_refused_by_a_modal...` (the last: `left: Queued, right: Dropped(ModalHeld)`) |
| m6160 | A1 | `MarkReady` resets the holds | the drain-hold and the draft test (the queue drained over the hold) |
| m6161 | A1 | the modal refusal needs a `Ready` phase | `a_human_message_is_refused_by_a_modal_hold_set_while_booting`, `left: Queued, right: Dropped(ModalHeld)` |
| m6162 | A2 | `Slot::entry_mut` edits a leaked copy | `updating_a_queued_messages_hold_is_honoured_by_the_planner` and `a_same_sender_arrival_is_spliced...` (`left: [0, 0, 0], right: [0, 0, 1]`) |
| m6163 | A2 | a slot drops its arrival's give-up hold | `a_held_entry_waits_while_a_later_arrival_goes_out` (`left: HandedOff, right: Queued`) and the delivery-marker test |
| m6164 | A3 | a ready command is handled before the exit (`exit_pending && commands.is_empty()`) | `an_exit_ready_with_an_enqueue_ends_the_session_before_the_write`, `left: HandedOff, right: Dropped(SessionDead)` |
| m6165 | A3 | `biased;` removed | the same test (the 160-round loop since round 2; see the comment in the test for the per-round probability) |
| m6166 | A4 | every publish reports a change | `identical_output_chunks_wake_no_snapshot_watcher_and_a_real_change_does`, the unchanged-snapshot assertion |
| m6167 | A4 | a publish never reaches the watchers | the same test and two snapshot-reading actor tests (`left: 0, right: 3` on the submit generation) |
| m6168 | B7 | a refused command other than an enqueue is dropped unanswered | `every_command_left_at_the_end_gets_the_answer_an_exited_actor_gives`, the `expect("a refused command must be answered")` on the refusal's reply |
| m6169 | A1 | a booting phase reads no holds | **RETIRED as equivalent (round 2).** It died only on a test that asserted the equivalent code: every reader stops at not-ready before it reads a hold (`hold_reason`, `idle_eligible`, `drain_block` returning `Starting`), so a booting gate that reads no holds is unobservable. The code is reverted to `Gates { alive: true, .. }` and that test assertion removed; A1 stays guarded by m6159-m6161. |
| m6170 | B8 | the census reads no clock | `registry::tests::a_later_session...` (`first_ms: 0` against `1200`) and `tests::inbound_mcp_requests...` |

m6164/m6165 (corrected in round 2): tokio's `select!` without `biased;` starts at a random one of its four branches, so the command is ahead of the exit in one rotation of four. A round passes an unbiased run with probability 3/4 (not 1/2, and "at most" was the wrong direction), and the loop of 160 rounds lets it survive with probability (3/4)^160, about 1e-20 (48 rounds, the round-1 loop, was about 1e-6). The unmutated code cannot flake: it is `biased;` and the exit is an already completed oneshot, so it always wins. m6164 (the command ahead of the exit, deterministically) is the order guard; m6165 and the loop are the control against an unbiased select.

## Decision verdicts

| Record | Verdict | Where |
| --- | --- | --- |
| TS `holdDrain` sets `drainHeld` on any live session (this repo's reference copy, `host.ts` 16652-16655) | KEEP (Rust dropped it while booting; fixed) | `Actor.holds`; `a_drain_hold_set_while_booting_is_still_in_force_once_ready` |
| 20ff76de the modal write chokepoint: a human entry is refused on `modalWriteBlocked(live)`, no ready test (`host.ts` 11761, `modalWriteBlocked` at 13200) | KEEP | `a_human_message_is_refused_by_a_modal_hold_set_while_booting`. TS `modalBlockedEngaging` engaging on ANY enqueue stays carried to the modal card (916002c3's note) |
| TS `stop` leaves the hold fields alone (`host.ts` 16322-16346) | KEEP | the holds are not touched by `stop` |
| 2ca18433 `onDeliver` only on the drain tail | KEEP | unchanged tests |
| ea77f71d the delivery tail resolves once on first touch | KEEP | now memoised in a `OnceCell`; `the_delivery_tail_resolves_once` unchanged |
| TS `Date.now()` for the census | KEEP | `note_mcp_request` reads the registry clock |

## Intentional behaviour changes

- `Phase` no longer carries holds, and `drain_block`, `idle_eligible`, `Phase::gates` take them: public API of `loom-session` (no other crate uses it yet).
- `Queued` lost `give_up_gen`, `give_up_held_until_ms` and `seq`; `text::annotated_message_text` and `join_submitted_text` are `pub(crate)` and take the give-up generation or the slots.
- `note_mcp_request` lost its `now_ms` argument.
- `Actor.arrivals` counts every enqueue, including a hand-off (internal sequence number only).
- A command still in the channel when its actor ends now gets the exited-actor answer (`Ok(())`, `None`) instead of a closed reply that a handle read as `ActorGone`. The handle's `enqueue` already mapped that to a dead-session drop; the other calls now return `Ok` where they returned `ActorGone` in that one timing.

## What the checks do not cover

- The actor runs over the in-memory fake. No real pty or engine; the Windows leg runs the same fake.
- A hook inbox, applied-up-to barrier and the other `fcd0fa07` B-items are not built; this card only keeps `Actor.holds` reachable from any phase and the select order open for an inbox (after exit, before commands).
- The A4 test anchors on the output channel's capacity returning to full (the actor read every chunk), not on a sleep; it counts a changed flag, not individual wakeups (a `watch` receiver coalesces), so it proves "no change is reported", which is what `send_if_modified` guarantees.
- A3's test proves the order for exit and one command; the output and tick branches' order after them is not tested.
- `Slot::entry_mut` is the only way a requeue edits a queued message's hold; cards 4 and 5 add the real requeue and restore callers, which this card does not.
- The workspace test leg is Linux only; Windows is the Lead's `request-cargo.json` (16 expectTests since round 2, 2 filters).

## Round 2 (RPR 86465138 rulings 1-9)

Code tip `d41530f16` (no code commit follows it; `git diff 557c5073c HEAD --stat -- crates` is `actor.rs` and `phase.rs` only: the booting gates reverted to `Gates { alive: true, .. }`, the B7 doc narrowed to what is true, the A3 loop and its probability text, `drain_block_of` in one test, one new test). Docs: D13 and the 75b05567 section of `docs/cutover-notes.md` name both refusal timings, `docs/architecture.md` section 3.2 shows the shipped `Phase`, and the TS cites use this repo's reference copy only. `fmt-2.txt` was restored byte for byte from `557c5073c`; `git diff --diff-filter=D --name-only rust-port...HEAD -- judge/runs` is empty (the per-commit log of the range still names the commit that deleted it and the one that restored it).

| Log | What it shows |
| --- | --- |
| `fmt-r2.txt`, `clippy-r2.txt`, `xtask-r2.txt` | EXIT=0 |
| `unit-r2.txt` | `LOOM_TEST_NO_SKIP=1 cargo test -p loom-session --locked`: 130 passed, 0 failed |
| `test-r2.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: 2931 passed, 0 failed, 0 ignored |
| `mutants-r2.txt` | control green (`actor::tests` ran 30, 0 failed); m6171 and m6172 KILLED by the new test's text assertion |

New test `a_requeued_arrival_is_framed_as_a_possible_duplicate_and_drains_alone` (an arrival through `enqueue_with(GiveUp { gen: Some(1) })` behind a busy turn, with a same-sender message after it). Predicted before the run: m6171 (`entry.give_up_gen = None`) fails at the written-text assertion with the two messages coalesced and unframed (`"redo\n\n────────\n\nnext"`); m6172 (the written text reads no generation) fails at the same assertion with `"redo"` unframed, since the entry still drains it alone. Observed exactly that for both. m6173-m6175 unused.

**Windows leg (the Lead's, `windows-r2/`):** run 47915806825, collected with `--tree aeeb266c69d4ff34efb6d8367ee3d21ba571c64b` (completeness unchecked), byte-identical to the download: Windows and Linux both EXIT=0, 115 passed, 0 failed, and all 16 expectTests of `request-cargo.json` print `... ok` exactly once per OS. The tested tree is a merge of 964ca6a4's tip `8b815553c` with this card's `b057678ee`; its `crates/loom-session` matches `d41530f16` (the other branch edits `crates/loom-engine`). An earlier Windows run (47911775029, on `9d4d3f798`, the pre-review tip) was superseded by round 2's crate changes and is not cited or collected. Only the filtered `loom-session` tests ran there, not the workspace.

Not re-run in round 2: m6159-m6168 and m6170 (round-1 `mutants-final.txt`). Their target lines are unchanged; the only edits to those files are tests, doc comments and the A3 loop count. m6169 is retired, see above.

## Process disclosures

- No file was written through a shell or `sed -i`; every file was written with the Edit or Write tool. One no-op heredoc to `/dev/null` was run by mistake (wrote nothing). A `find /` for the working-notes file was started and stopped; the notes file was not read, and the process followed `judge/ci/LINUX-LEG.md` and the previous card's README and `leg.sh`.
- `fmt-red-1.txt` and `unit-red-1.txt` are kept as red history.
