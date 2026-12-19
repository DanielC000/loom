# b9352b96: the usage-limit lift lifts only a held session, replays only a cap-killed turn, and a manager recycle carries its park

Rust sibling of TS `198fcd14`, `4ffe9724`, `9a9e6249` and the manager path of `be7cda6f` (primary main). Code: `loom-session` (`actor.rs`, `phase.rs`, `plan_drain.rs`, `api.rs`), `loom-store` (`session_limits.rs`, `session_lifecycle.rs`), `loom` (`rate_limit/watcher.rs`, `rate_limit/clear.rs`, `resume/recycle.rs`, `start.rs`, `spawn/kickoff.rs`).

## What a lift does now

`resume_after_rate_limit_with` (the one actor step the watcher, both clear routes and the start's re-check call):

1. A session that is not alive answers false. A session that is not HELD answers false and does nothing else: no replay, no note, no drain, no bookkeeping (TS `9a9e6249`).
2. A held session has the hold lifted, then exactly one of: nothing while its startup prompt is still owed (below); the replay of a turn the cap killed (`killed_turn`, set by a cap's `StopFailure` and read-and-cleared here); for a held-but-finished session, a drain when something is queued, otherwise ONE fixed warning-kind `RATE_LIMIT_LIFTED_WAKE_NOTE`; for a session with no turn at all (a restart while parked), `RATE_LIMIT_NO_REPLAY_NOTE`. A lift that abandons auto-resume (`note:false`, a bailed episode) sends neither note.
3. What the callers do on false: the watcher still drops the account record and files `usage_latch_cleared` (before the not-lifted return), stamps no resume, files no `rate_limit_resumed`, and still drains a manager's cap queue; the next tick ends the episode instead of finishing a resume forever (`finish_resume` never lifts the host: it calls `succeed` and, only if that ended the episode, clears the record and drains a manager's cap queue). Both clear routes still null the park, stamp nothing, and drain the cap queue of a manager that is still alive. `start.rs::lift_cleared_hold` drains explicitly when the lift found nothing held.

## The held handoff (a manager recycle successor)

`start_recycle_successor` copies the predecessor's `rate_limited_until`, `rate_limit_deadline`, `last_error` and `rate_limit_loop_last_cap_at` onto the successor row after the insert and before the start, so `is_parked` (`743b1d7c`) starts it held. `recapCount`, `lastResumedAt` and the bailed marker are not copied. A successor that never starts (`abandon_successor`) and a retired one (`retire_recycle_successor`) lose the park and the cap instant. A recycle is not refused for a parked predecessor: under a cap a refused teardown is a one-way door.

A session started held with a startup prompt carries `SessionConfig::kickoff_pending`. Two things follow from it, both in the actor:

- a drain gate (`Holds::kickoff_pending`, `HoldReason::KickoffPending`, viewer name `starting`) holds everything until `deliver_kickoff` has queued the prompt at the HEAD of the queue (`enqueue(.., head_insert = true)`) and released the gate (`HoldChange::ReleaseKickoff`, on every way out of `deliver_kickoff`), so a report the predecessor had queued never goes first;
- `kickoff_owed` (cleared by the first turn written) stops a lift from replaying or sending the no-replay note before the prompt is out; the lift after the prompt is queued drains it first and once.

## Verdicts on the TS decisions

| Record | Verdict |
| --- | --- |
| `198fcd14` 1 (`holdForRateLimit` after the deferral park), 2 (no silent strand), 5 (heuristic deferral trade-off) | DEFERRED to card `b36e57f1`: Rust has no `worker_spawn` usage-cap deferral, and a hold command with no caller is dead code |
| `198fcd14` 3 (successor inherits the park) | KEEP (manager path), with the cap instant of `be7cda6f` |
| `198fcd14` 4 (held kickoff delivered once and first) | UPDATE: no `kickoffPending` queue-by-logical-id latch; a drain gate plus head insert plus `kickoff_owed`, because Rust's `last_prompt` is only ever a written turn and the prompt is queued by its own task |
| `198fcd14` "Known and unchanged: spurious replay of a completed turn" | KEEP as fixed by `4ffe9724` |
| `4ffe9724` flag set only by the cap's StopFailure, sticky, read-and-cleared at the lift; replay only a killed turn; one wake note on an empty queue | KEEP. The weekly-text sentinel setter is not ported (card `48653134`); "sticky across a stacked deferral" has nothing to stack on until `b36e57f1`; the restart-carried stash clause has no Rust counterpart |
| `4ffe9724` a boot-resumed session still gets the fixed no-replay note | KEEP |
| `9a9e6249` not-held lift is a no-op; the watcher files the latch event first; a live manager's cap queue is drained | KEEP |
| `be7cda6f` manager path: the cap instant carried, the park cleared on a failed successor | KEEP. The worker and Platform Lead successor paths are card `4b5e2fa5` |
| `1fdc2bd2` corrected kickoff and replay test contracts | KEEP in spirit: the Rust tests pin the same behaviours (completed turn not replayed, killed turn replayed, empty-queue wake note once, handoff once and first) |
| `4deac1f1` "replay only while the hold is set; a resume with no hold only drains" | SUPERSEDED, rewritten in place in that record: the lift now answers false and drains nothing |
| `743b1d7c` a parked row starts held | KEEP, extended: a recycle successor's row is now parked before its start |

## Divergences from TS

- An unheld start keeps its queue order: what was queued before ready goes first, the startup prompt after. TS front-loads the prompt for every start; the Rust test `the_agent_prompt_is_the_first_turn_after_ready_and_queues_behind_a_message_held_before_it` pins the old order and the judge reference (v0.32.0) predates the change, so only a session started held gets the head insert.
- The drain block of the startup latch is named `starting`; TS adds `kickoff-pending` to a shared wire type, and a new wire value is the web's card.
- The wake note needs no "nothing restart-carried is stashed" check: Rust has no `parkedRestartPending`.
- `killed_turn` is not persisted (as TS): after a restart the actor is new, `last_prompt` is empty and the no-replay note applies.

## Do not

- Do not make a lift of a session that is not held drain, replay or answer true: a second call would wake an idle session and the watcher would record a resume that lifted nothing.
- Do not set `killed_turn` from a hold that kills no turn (the spawn seed, a future deferral), and do not clear it there.
- Do not copy `recapCount`, `lastResumedAt` or the bailed marker onto a successor; do carry the cap instant, or the account record is never cleared at the successor's lift.
- Do not write the successor's park after the start: the start reads the row once.
- Do not let `finish_resume` stamp a resume for a session that was not lifted: that is what ends the episode.
- Do not make the watcher's end of an episode (`succeed`) an unconditional clear. A cap's StopFailure can land after the step's idle read: the deadline clears only `WHERE rate_limited_until IS NULL`, the loop-breaker counters only where the cap instant is still the one the step read, and a recovery is filed and counted only if both writes matched (`end_rate_limit_episode`, `@decision b9352b96`). An unconditional clear leaves a parked row with a NULL deadline, which is never in `rate_limit_episodes`, so nothing re-arms it. This is fixed in this card; the restart-between-park-clear-and-lift and recycle-while-cap-in-flight windows are not covered by it.
- Do not release the startup latch before the prompt is queued, and do not drop the release on any path of `deliver_kickoff`: a held latch strands the queue.

## Not covered

No judge scenario pins this chain (the 65d13c57 sync at 011789bca predates it), so Rust unit tests and mutants carry the proof. `lift_cleared_hold`'s explicit drain is reachable (a human clear or an overdue-park lift can win the race after `start_with` registers the handle) and then redundant and harmless; it has no test and no mutant. Linux ran on judgebox; Windows was not run (a named gap). No real engine ran.

## Evidence

`judge/runs/b9352b96/README.md`: every leg's log, the red rounds (a rustfmt diff, a clippy doc-list error, and a real red: the no-replay note queued behind a held successor's handoff, fixed by `kickoff_owed`) and the twenty mutants m8655 to m8674, each killed by a behavioural test.
