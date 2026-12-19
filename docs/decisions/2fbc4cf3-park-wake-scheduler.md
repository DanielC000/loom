# 2fbc4cf3: the park-wake scheduler, the wake store ops and the unpark effects (P8-5 3c-4b-4)

Scope: `loom::wake` (`WakeScheduler`, `ParkWakeHost`, the seams and their stand-ins), `loom_store::wakes`, `ResumeOpts` (`claim`, `lift_worker_retirement`) and the unpark effects in `ResumeService::after_start`, `ResumeService::worker_capacity`, `SessionRegistry::worker_seats`, `MergeTracker::op_for_session` and the `ClaimBuilder` changes. The reference is this repo's TS copy: `WakeService.tick` (orchestration/wake.ts:195-262), `resumeForWake` and `resumeForWakeSync` (sessions/service.ts:12898-12956), `resumeWorkerForManager` (:12838-12892), `resume()` (:5174-5430), `getWorkerCapacity` (:11903). Cutover notes: `docs/cutover-notes.md`, the section of this card.

Worker resume and unpark (`resumeWorkerForManager`, the `worker_resume` and `worker_unpark` tools), the park tools and the `wake_me` tools are card `60b192b7`; this record does not cover them.

## Do not

- Do not delete a wake after the work it triggers: the claim is the delete, first (decision 61a012ce, claim-first), and only an outcome that says "wait" puts the same row back.
- Do not read a deferral off a message. A refusal is deferred by its type (`ClaimRefused::transient`, `StartError::ExitPending`), never by matching its text (decision e6277d9c).
- Do not judge the cap before the pause on a park wake, and do not judge the claim before the cap: a pause is not a cap episode (no event, no manager note).
- Do not tell the manager of a full cap on every tick: once per episode. Today the episode set (`notified`, park.rs:51) is cleared only by the park-wake path's own successful resume (`forget_episode`, park.rs:69, called at :84); a human or manager resume does not clear it (named residual M2).
- Do not start the scheduler in `main` until a production `Nudges` exists (card 8d661ee4).
- Do not file `worker_unparked` or delete the park's own wake before the start has succeeded: a failed resume stays parked.
- Do not fold the narrow retirement lift into `allow_superseded`: it passes the worker-retirement refusal and nothing else.
- Do not put a session-gate fact on the park wake: the reference does not (see the first verdict below).
- Do not claim a wake that carries a companion route: it is left in the table.

## Verdicts on the reference's records

| Record | Verdict |
|---|---|
| e6277d9c park/unpark and a manager resume over one resume core | KEEP: the strict defer and the re-insert, pause before cap, the narrow lift, the unpark only after the start. The retirement bar lifted "only for source resume_tool" is a property of `worker_resume`, which card 60b192b7 owns; the flag is here |
| 936dd348 one live worker per task on a resume | KEEP: unchanged, the registry's claim |
| 61a012ce the wake dispatch is durable, never a bare enqueue | KEEP as a seam: `Nudges::send` is the durable enqueue; the production sink is card 8d661ee4 |
| 9edfc663 a failing initial tick must not end the scheduler | UPDATE: every pass runs on a task of its own, a panic or an error is logged, the loop goes on. There is no unhandled-rejection analogue |
| 4ee527d1 and e7a9a884 the retirement lift is filed only after a successful start | KEEP: `after_start` |
| 597903fc, 9f7c59f1, 90b9e904, a21f5c9e the durable nudge helper, its MCP-seen gate and its outcome | UPDATE: the gate and the redrive belong to the production `Nudges`; the scheduler reads only `Dispatched` / `NotDispatched` |
| dacc6d9e `hasLiveGateForSession` is four reads | UPDATE: one `MergeTracker::op_for_session` until the gate registry exists |
| eae46e99 the current-plan block of a timed wake | KEEP: read after the resume, queued alone ahead of the wake's note, byte-identical when the resolver answers `None`; the two-git-call crash window is an accepted reference residual. `resume()` stays untouched |
| c30293ae the drain suppression around a recycle | KEEP, still deferred: `worker_recycle` is not ported. No resume path feeds the cap queue |
| 289f2607 the stop path | not applicable |

## Findings

- **The card's M1 premise is partly refuted.** TS park-wake does not take the session-gate fact: `resumeForWakeSync` calls `resume()`, whose claim is task-keyed (:3527), and a park is refused while a gate is live (`parkRefusal`, :12752). Only `resumeWorkerForManager` (:12867) reads `hasLiveGateForSession`. The fact is applied to `worker_resume` only, and to a taskless worker too.
- **The card omitted the `[loom:park-wake-dropped]` note** (:12948-12951). It is ported.
- **`worker_limit`:** the reference judges `free <= 0` on a possibly fractional cap; a limit of `ceil(cap)` seats gives the same answer, and zero, negative and NaN admit nothing.
- **A seat the registry counts is the seat the capacity counts:** `ResumeService::worker_capacity` reads `SessionRegistry::worker_seats` and the claim judges the same count atomically, so the early read is only an early read (a dead-transcript worker at a full cap defers, as in the reference, instead of being dropped by a row check that comes first in `resume()`).

## Intentional differences from the reference

- A resume refused with `StartError::ExitPending` defers on the park path (`waits`) and on the plain path (`resume_plain`) (O26). The reference has no such state. But the tick asks `is_alive` first, and `is_live_or_starting` is TRUE during the exit-row write, so a due wake in that window is never resumed: it is NUDGED (see the first named residual). The deferral is reached only if the exit begins between the `is_alive` read and the claim.
- `Store::wake_delete` reports whether it removed the row and the tick acts only on a wake it removed. The reference is single-threaded; here an unpark can remove a park's own wake between the tick's read and its claim.
- The cap of a park wake and a manager resume is read from the resumed row's project config, not the manager's. They are one project; a row whose manager is in another project is not a state the system makes.
- A wake with a companion route is left unclaimed (the companion is not ported).
- A store error reading the capacity defers the wake (the safe side: a dropped park wake strands a parked worker); the reference cannot fail there.

## Named residuals

None of these is reachable in production today (the scheduler is not wired); each is a WIRING OBLIGATION on boot-order row 15a.

- **The exit window (RPR e16ee3a9).** `ResumeService::is_live_or_starting` is true while a stopped session's exit row is still being written, so a due wake in that window takes the "live" branch of the tick and sends its note to a session that is dead. The wake is consumed; the worker is not resumed. The card text and an earlier version of this record said an exit-pending start defers for a plain wake: it does not, for that reason.
- **The claim-to-resume-lock race.** The park path judges the pause and the cap, then the claim, then `resume()` takes the service lock. Another resume path that wins the lock in between makes this resume answer "already alive" (`Ok`), and the plan and the park-ended note are still sent. Resume must report `Started` vs `AlreadyLive` before the ticker is wired, and card `60b192b7` (whose unpark appends the plan) needs the same answer.
- **The cap race in `resume_parked`:** the pre-check passes, then the claim returns `CapFull`. The code handles it (same episode, deferred); no test reaches it, as there is no seam that changes the seats between the two reads.
- **The ExitPending plain-resume deferral** is covered only by the unit test of `waits`.
- **M1: the put-back resurrects a wake.** `put_back` (wake.rs:196, called at :161) re-inserts the deferred row unconditionally, after awaits and not under the `ResumeService` gate. A human REST resume, or a future unpark, that ends the park in that window has its park-own wake deleted and then re-inserted: the wake fires again and sends a second nudge. Fix at wiring: re-check that the worker is still parked and that the latest `worker_parked` names this wake id before re-inserting, or claim with a marker.
- **M2: the episode set is cleared on one path only.** `notified` (park.rs:51) is cleared by `forget_episode` (park.rs:69, :84) only when the park-wake path's own resume gets past the cap. The reference also clears it on a manager unpark or resume (service.ts:12877). A worker brought back by another path and parked again keeps its stale entry, so its next full cap is not told to the manager. Fix at wiring: own the set where every resume funnels (`ResumeService` `end_park` / `after_start`).
- **m1:** `forget_episode` (park.rs:84) runs before the resume, so a cap race (the claim answers `CapFull` after the pre-check passed) re-notifies the manager within one episode.
- **m2:** a `session_get` or `session_is_worker_parked` store error in `ParkWakeHost::resume` maps to `Dropped` (park.rs:201, :208), which deletes a parked worker's wake for good. It should defer.
- **m3:** a `session_get` error after a successful resume drops the wake's note (wake.rs:184-186). It should send with role `None`.
- **s1:** `ResumeOpts.lift_worker_retirement` (resume.rs:85) is a separate flag, so a `Plain` or `ParkWake` claim can carry it. Fold it into `ResumeClaim::WorkerResume` so that pairing is unrepresentable (with card `60b192b7`, which builds the caller).
- **Two durable-nudge seams.** `wake::Nudges` duplicates `recover::NudgeSink`; each has its own `NudgeKind`. Deferred to card `8d661ee4`: ONE durable-nudge trait carrying the recipient role and the message kind (a structured deferral).
- A crash between a wake's claim and its delivery loses that wake (reference parity). A deferred wake that cannot be put back is logged and filed as `wake_dropped`.
- A crash between the resume and the plan nudge (at most two bounded git calls) loses the plan, and only when a plan is set (reference parity, eae46e99).
- The `wake_dropped` reason and the `[loom:park-wake-dropped]` note carry the resume error's text, as the reference does; a spawn error can name a host path. The durable-event redaction of `safe_failure_reason` is not applied (the reference does not).
- A manager that no longer resolves has no capacity, so its workers' park wakes defer for ever and the manager is not told (the reference's all-zero answer).
- Not run: Windows. The request and its selection check are in `judge/runs/2fbc4cf3/`.
