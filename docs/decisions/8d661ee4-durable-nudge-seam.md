# 8d661ee4: one durable nudge seam, a gate between a nudge and a recycle carry, and the crash-recovery watcher

## What this card builds

- `nudge::Nudges` (`send(Nudge) -> NudgeReceipt`), the Rust of TS `enqueueDurableNudge` and its `onOutcome`. `Nudge` carries the recipient's role (what delivery waits for) and the message kind (`Agent` or `Warning`). The two enums that sat beside each other (`wake::NudgeKind` and `recover::NudgeKind::{Worker, Manager, Platform}`) are one: the role replaced the second, and `NudgeIntent`, `NudgeSink` and the two `RecordOnly` doubles went with it.
- `nudge::DurableNudges`, the production sink. One owned task per send: for `manager`, `worker` and `assistant` it waits (bounded, 9 s) for the session's first request to the `mcp-orch` router, then queues the entry on the live queue under the producer side of `queue_gate` and, unless it was handed over at once, writes the `session_message_queued` record rooted at the entry's own id.
- `SessionRegistry::wait_mcp_seen`, woken by `note_mcp_request` and by a session leaving the registry (TS `waitForMcpSeen` is event-driven too, pty/host.ts:12365). `SessionRegistry::claim_refusal` is the read-only twin of the claim a start makes.
- `crash_watch`, the whole watcher, over `WatchStore` and `Recoverer` seams; every resume is `resume_fleet_as(Pass::CrashRecovery, ..)`.
- `queue_gate`, a process-wide `RwLock`: nudge producers share it, a recycle carry (`pending_queue_carry`, `carry_back`) takes it alone.

## Verdicts on the TS decisions

| Record | Verdict |
|---|---|
| 9f7c59f1 (the watcher and the boot path both send through `enqueueDurableNudge`) | KEEP for sending: every sender goes through one sink. Not yet for replay, which no Rust code does (card 920f5f0c). |
| 06ebbb78 (every continuation nudge is durable) | KEEP. |
| a21f5c9e (`dispatched` means recorded, not delivered; a landed entry whose record write failed is still `dispatched`) | KEEP, with the two ways to be taken over told apart: `Dispatched` (the entry sits on a live queue; a failed record write does not change that) and `Recorded` (no live queue, the record is written, so replay owns it: card 920f5f0c). `NotDispatched` is neither. A caller that completes on "taken over" asks `Dispatch::taken_over()`. |
| 90b9e904 (`kind` and `route` ride in `opts`) | UPDATE: `kind` is a field of `Nudge`; `route` belongs to the companion, which is not ported. |
| 22a44352 (the second trigger, `worker_report_undelivered`) | KEEP in the watcher; its producer is not in this daemon yet. |
| c9e51581 (a stake-less manager resumes silently) | KEEP behind `WakeImpact`; the stand-in `TellOnStake` is the interim answer until card 0753e355 ports `isNoOpManagerWake`. |
| 63edeb55, 936dd348 (structural refusals skip before an attempt is filed) | KEEP, through the resume's own checks (`second_live_holder`, `claim_refusal`). |
| bcdea586 (position, never `ts` text, orders a trigger against its recovery) | KEEP, `judge.rs`. |
| 597903fc (a nudge survives give-up exhaustion) | OBSOLETE as written: the give-up machinery of the TS queue is not ported; the durable record is what survives. |
| TS `waitForMcpSeen`'s `LOOM_MCP_READY_TIMEOUT_MS` | UPDATE: a test seam in TS, `DurableNudges::with_bound` here. |

## Intentional differences from TS

- The `crash-loop` heads-up to a worker's live manager is a durable nudge, where TS sends a bare, best-effort enqueue.
- A worker-chosen NUL-filled filename is neutralised (`neutralise_relayed`, record 53ac8b8c) before it reaches a manager's terminal. TS only cuts its length.
- The watcher resumes through the fleet-resume core, so a transient refusal is retried (bounded) inside the tick, where TS burned an attempt on it.
- A tick that has been cancelled files no attempt and resumes nothing.

## Do not

- Do not queue a nudge's live entry under any id but the record's `rootMsgId`: the recycle carry finds a record by the entry's `logical_id`, and with another key it halts every recycle that has one queued.
- Do not write a record and enqueue its entry outside `queue_gate::producer()`, or take a carry without `queue_gate::carry()`: the straddle re-mints the record to the successor while the entry lands on the predecessor, and it delivers twice.
- Do not wait for the MCP of a `platform` session: it mounts its own router, so the wait only ever times out. `uses_orchestration_mcp` is the one list.
- Do not let a task of the sink or the watcher outlive `stop()`: both hold the store, and the store's close waits for every holder.
- Do not file the attempt event after the resume.
- Do not neutralise a whole nudge: only the worker-chosen part, where it is interpolated.

## Round 2 (the review rulings of gen 570)

- `Dispatched` means the entry sits on a live queue (or was handed over at once); a recipient with no live session was first answered `NotDispatched` here, which round 3 replaced with `Recorded` (see Round 3). Before round 2, a dead recipient answered `Dispatched` with no record claim at all and the notice could be lost.
- The recycle settle's and the reattempt's nudges go through the same sink (`Settler::nudge`, `hand_note`); they used to write a record only.
- The exit recorder (round 3: `StoreRecorder::with_crash_filing`; round 2 had a `CrashRecorder` decorator) files `session_died` after the exit row is written. An exit is intended when the actor says so or the daemon's draining token has fired. An intended stop that finds an open episode files `session_recovered {afterAttempts, reason: "intended-stop"}` in the same transaction as that check (TS 586507f1; the payload was `closedBy` until card 2ed7a0d0). Without it a stop the human asked for after a crash would read as one more re-death and be resumed, a spend.
- `record_undelivered_report` is TS `recordUndeliveredReport` (with the rate-limit-park guard) as a tested function; its caller is the `worker_report` relay (card 0c394753).
- The watcher reads a session and its events in one store call and files `session_recovered` only if no trigger newer than that read exists and the row is still live; the abandoned event and its banner are one write. Attempts are counted by position in the log (by `seq`, never a reused rowid or `ts` text).
- The interim wake impact is `TellOnStake`: a manager is told only with a live worker or replayed work (card 0753e355 ports the real test).
- `/mcp-orch` notes the first authorized request (`McpSeen`, called from the `mcp_session` guard after the token and liveness checks and before the role gate, as TS `markMcpSeen`), so a nudge no longer waits the full bound.
- Every text is stripped of control characters (keeping `\n` and `\t`) at `DurableNudges::deliver`, under whatever built it.

## Do not (round 2)

- Do not answer `Dispatched` for an entry that did not land on a live queue.
- Do not note an MCP request before the guard has authorized it: an unauthenticated caller would release every waiting nudge.
- Do not treat an exit after the draining token as a crash.
- Do not count attempts by `ts` text or file `session_recovered` without the read's `seq`.

## Known gaps

- After this round the watcher is live for `session_died` and inert for `worker_report_undelivered`: nothing files that trigger until the `worker_report` relay lands (card 0c394753), which owns the call to `record_undelivered_report`.
- Every sender (the recovery passes, the late reconciles, the wake scheduler, the watcher, the recycle settle and the reattempt) goes through one sink (9f7c59f1). Replay is not one of them: no Rust code re-delivers a record yet (card 920f5f0c), and when it does it must dedupe, since a halted recycle's notice can be recorded on more than one boot only if a marker is wrongly left set.
- The pause seams are one: `recycle::Paused` is gone and the crash watcher and the recovery question read `wake::PauseControl`, backed by one latch (card 582f6763).
- The wake ticker is not started: the pause and usage seams exist now, and starting it is a later round of card 582f6763.

## Round 3 (the review rulings of gen 571)

- **A third outcome, `Recorded`: UPDATE of decision 0d4effab.** The halted recycle's `recovered` branch runs in the late stage, before any resume, so the predecessor is never live there. Round 2 answered `NotDispatched` for that, kept the marker, and wrote one more unresolved `[loom:recycle-failed]` record on EVERY boot. TS (`enqueueDurableNudge`, service.ts:8905-8906) answers `dispatched: true` once the record exists, so the branch completes. Now: `Recorded` is "taken over" and the branch files its event and clears its marker after the first boot; replay (card 920f5f0c) delivers the record. `NotDispatched` (no live queue AND no record) still keeps the marker. 0d4effab's rule stays: complete only when the nudge is taken over.
- **The reattempt's handoff note is fire-and-forget (TS service.ts:20065-20084).** A task on the recycler's own tracker reads the receipt and files `recycle_reattempt_handoff_undelivered` only for `NotDispatched`; `Recorded` is not undelivered. The tracked task selects on the draining token, so `Recycler::stop()` never waits for a receipt a stopped sink would not answer: the order cancel-the-token-then-await-the-tracker is load-bearing, and `stop()` cancels first. The select is unbiased: when a stop and an answer are both ready either may win, so the undelivered event may or may not be filed for a note that landed nowhere; both are truthful, and neither writes into a closing store because `stop()` awaits the task first.
- **The crash filing rides in the exit row's own transaction (`StoreRecorder::with_crash_filing`, `Store::session_record_exit_filing`).** The decorator's second store job left a window in which the watcher could read the session exited with its episode still open and resume what a human had just stopped. The filing runs in a savepoint after the exit rows: a failure of the filing undoes only itself and the exit row still commits, as TS records the exit first and swallows a filing failure (index.ts:755); a failure of the exit row rolls the filing back with it.
- **The resume attempt is guarded like `session_recovered`.** `Store::crash_file_attempt` files `session_resume_attempt` only if the row still says the state the read saw AND no event of that session has a `seq` above the read's `last_seq`. Otherwise no attempt is filed and nothing is resumed; the next tick judges again.
- **Named divergence, accepted:** an intended stop closes the open episode (TS does not; sibling card 586507f1). A daemon drain is intended too, but it reaches the filing only for an exit between the draining cancel and `end_all`: once `end_all` has set `closed`, `RunEndRecorder` skips the exit write altogether (run_end.rs:68), so a session killed at shutdown writes nothing and the next boot's stale-session recovery marks it exited. A mid-episode session is then auto-resumed with its attempt cap carried across the restart, as in TS. The drain test uses a bare `StoreRecorder` and pins only the window before `end_all`.
- The text of `nudge.rs` says what each outcome means: `Dispatched` does not promise delivery, `Recorded` promises the record.

## Do not (round 3)

- Do not treat `Recorded` as `NotDispatched` in the halted recycle: the marker stays and every boot adds a record.
- Do not await a nudge's receipt in an MCP call (`recycle_reattempt`): the receipt of a manager waits for its MCP up to the bound.
- Do not write the crash filing in a store job of its own after the exit row, or abort the exit row because the filing failed.
- Do not file a resume attempt without the read's `seq` and state.
