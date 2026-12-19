# e004f55a — the late recycle reconciles run as stage 1 of the recovery task

Card e004f55a (P8-5 3c-4b-3, P2c). Port of `finishReconcilingRecycleSettles` and `finishReconcilingHaltedRecycleSuccessors` (reference copy sessions/service.ts:18893, :19052; index.ts:1904, :1920). The early, DB-only phases are card 717db802; the crash executor is card 579bb935; nudge delivery is card 8d661ee4.

## What is built

- `recover::late::{settle, halted, shared}`: the two phases and what they share (the carry of unresolved durable messages onto a successor, the dead-successor unlink and archive, the stale-question cancel).
- `RecoveryTask` gains a `FinishReconciles` stage that runs BEFORE the crash pass and hands it the retired and consolidated sets. `RecoveryInputs.early` carries the early results and counts in `is_empty`, so the task starts when only early results exist.
- BOOT_ORDER step `FinishRecycleReconciles` (`Port::InServe`), immediately before `RecoverCrashOrphans`.
- loom-store: `question_cancel` (cancelQuestionForAgent and the stale-question read) and the durable `queued_message_remint`.
- `NudgeSink::nudge` returns a `Dispatch`; `RecordOnly` answers `NotDispatched`.

## Verdicts on the TS decisions in scope

| Record | Verdict |
|---|---|
| 08c81809 the late settle phase runs before the crash recovery and clears its marker only after the lineage is finished | KEEP. The stage order is pinned in `tests/boot_order.rs` and by the task test that the crash pass sees the sets |
| 54434e27 the halted marker clears only with the completion event; the banner clear is scoped to this mechanism's exact text | KEEP (tests: the exact banner is cleared, another `[loom:orphaned-fleet]` banner never; a re-run files no second event) |
| 0d4effab the halted `recovered` branch completes only once its nudge is dispatched | UPDATE (card 8d661ee4, round 3): complete once the nudge is TAKEN OVER, that is dispatched to a live queue or `Recorded` durably (TS answers dispatched once the record exists); a nudge that is neither keeps the marker and files nothing. See `8d661ee4-durable-nudge-seam.md` |
| a4c5f234 the both-dead halted lineage is consolidated, never resumed | KEEP (the predecessor is made visible, the successor retired, no resume) |
| 4775165f a consolidated predecessor is skipped by the crash pass | KEEP, unconditionally: the set is filled for every consolidated lineage |
| 5a56bb0a / 92c20eb9 only a genuine TIMEOUT alert naming this successor is resolved | KEEP (`latest_matching_unresolved_settle_event`) |
| d9512de7 a resumable halted successor is resolved by observing its ready latch | UPDATE. The observer is a NAMED GAP: the pairs are logged and the alert stays open |
| af995d1d the re-mint of a carried message links the old and the new one (`session_message_gave_up`) | UPDATE. One transaction instead of TS's three writes |
| f1969787 the old durable record is superseded only after its replacement is minted; a halted predecessor is never stopped or resumed from the halted phase | KEEP. The one remint transaction supersedes the old record only together with the new mint (a failed write leaves both untouched, tested); the halted `recovered` branch never calls resume. Its ROUND 3 "never reparent back before `isDurablyResumable(predecessor)`" is OBSOLETE, as 717db802 recorded (a4c5f234) |
| f907c8c4 / 248abf9b a peer frame is labelled as inherited, the frame bytes stay untouched, a possible-duplicate tag stays FIRST | KEEP (`carried_text`; tests: only a peer frame is labelled, the tag stays first, the bracket ends at the first `]`) |
| 4d9f7471 / a5987cf3 / d09d58e7 the carry keeps `kind`, `rootMsgId`, `chainDepth`, `joinedOntoParkedRoot` and `reportEventId` | KEEP (`queued_messages` remint reads each back from the old record's detail; the remint tests in `queued_messages/tests.rs` assert the carried record's fields). The `questionId` half of 4d9f7471 is N/A at boot: it exists only in the in-memory flush half (service.ts:14615-14618). TS also re-arms a failed carry onto `oldId`, the DEAD successor (service.ts:14588, :14679); at boot that is a no-op because `enqueueStdin` on a pty-less session is dropped |
| 59bfc939 the generic "never reached SessionStart" reason is false for a successor that reached ready and was unlinked by an earlier boot | KEEP (no record file; the TS comment at service.ts:19030). `reason()` in `settle.rs`, tested by `a_stranded_lineage_says_which_way_it_got_there` |
| e07b1b1a / 5a56bb0a the dead successor is archived `dead` with the retirement marker, and the predecessor is never resurrected | KEEP. `unlink_and_archive_dead_successor` files `recycle_successor_retired` through the one chokepoint for both phases; no resume is made before the predecessor is confirmed resumable |
| sha:b89531d1 a cancel is scoped to the asker's AGENT lineage, never the exact session | KEEP (`question_cancel`; refusals tested, a NULL agent id is a store error rather than a `Refused`, a named residual) |
| db4b778c `recycle_fleet_resolved` is filed from the durable log, never a local flag | KEEP for the settle deferred branch (`latest_matching_unresolved_settle_event` reads the events); the halted observer that would file it is the named gap (d9512de7) |

## Do not

- Do not run the late phases after the crash pass: the retired and consolidated sets it filters on would be empty.
- Do not treat `Dispatch::NotDispatched` as a completed nudge: the halted `recovered` branch must keep its marker.
- Do not resume the predecessor after a store failure that follows a good successor resume.
- Do not resume a consolidated lineage: it is made visible and left for a human.

## Named gaps

- The settle `recovered` nudge is lost under `RecordOnly` (deferred onto 8d661ee4, which must make that branch use the durable sink).
- The pending-resolution observer (needs the `hasReachedReady` latch and the 49107314 re-arm).
- The later TS steps that follow the recovery must wait for the whole task, late stage included (obligation from 579bb935).
