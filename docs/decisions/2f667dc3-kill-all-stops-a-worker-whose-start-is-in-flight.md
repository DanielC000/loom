# 2f667dc3 — the kill-all stops a worker whose start is in flight

From the control-surface review of acc6c907 (finding 2). The reference's `killAllWorkers` is synchronous: a worker whose row says `live` is also in the pty
host, so the row and the process are never apart. Rust awaits between the row flip and the registry claim, so a kill that lands in that window reads a
row it can stop and a registry it finds empty, and the engine then starts and runs after the emergency stop.

## What was built

- **(a) The registry sweep** (`session_stop::kill_workers_with`). After the live rows, every id the registry holds that was not handled is looked up with
  `session_get` (which does not skip archived rows: the row walk does, and a resume flips the row live BEFORE it unarchives it). A worker is retired, then
  its hard stop is requested, by the same two steps and in the same order as a live row. A Starting slot already records the pending hard stop
  (`SessionRegistry::stop_target`) and `launch` applies it, so the engine is stopped the moment it is up. The count stays the rows that said `live`.
- **(b) The halt fact** (`ClaimBuilder::halt_fact`). Every worker claim (resume, worker_resume, park_wake, spawn, recycle) carries it FIRST, in the facts
  closure the registry runs after the start's slot is in place: refuse when the kill epoch moved since the start decided (`ClaimRefusal::Killed`), or when
  the worker's manager (the global scope when it has none) is paused and the start is not `ResumeOpts::human()`'s (`ClaimRefusal::Paused`). Fail closed:
  `pause_exempt` is false unless a caller sets it, and is NOT `allow_superseded`.
- **(c) The kill epoch** (`PauseLatch::kill`, `PauseControl::kill_epoch`, `KillEpoch`). The kill route calls `kill()`, which latches the global pause and
  bumps the epoch in one change, BEFORE it sweeps the registry. A start reads the epoch when its decision begins (before any check that reads state) and
  its claim refuses on a mismatch, the human's start included. A human resume decided AFTER the kill is a new decision and starts.
- **Linearization.** The bump precedes the sweep, and the halt fact runs after the slot exists: a start either holds a slot the sweep sees (a pending hard
  stop) or reaches its halt fact after the bump and is refused. No unattended start escapes even when the pause is lifted again.
- **Where each start reads its epoch.** REST resume (`SessionControl::resume`, before the detached task), `restore` (`SessionControl::restore`, at the call,
  before the future is polled) and the FRESH start (`SessionControl::start`, at the call, before `prepare_start`): `POST /api/agents/:id/sessions` with a
  profile that confers the worker role is a start path of its own (`resume/fresh.rs` `start_held`: it inserts the row, flips it live, awaits the recall and the
  sources, THEN claims), and it claims with `ClaimBuilder::fresh_worker` (the halt fact only; a fresh start is the human's own, so pause-exempt, and only a kill
  since it decided refuses it). A manager's fresh start (`start_scheduled`, `recycle.rs`) keeps `ClaimKey::none()`: a kill-all never stops a manager. The crash
  watcher at the top of `candidate`; the boot recovery when its task begins (`Plan::decided_at`, one epoch for the pass); a park wake at the top of
  `ParkWakeHost::resume`; `FleetResumer::kill_epoch` for the boot fleet pass. A retry of the same entry keeps its epoch.
- **A plain wake is exempt from the pause, not from the kill.** A wake whose session is not a parked worker resumes with `pause_exempt: true`
  (`wake/park.rs` `resume_plain`): the pause does not hold it, a kill-all that fired since it decided still refuses it. Reference parity (frozen v0.32.0):
  the wake tick usage-defers at `orchestration/wake.ts:203` and resumes at `:204` with `resume: (id) => sessions.resume(id)` (`index.ts:909`), and
  `SessionService.resume` reads no pause (its only pause reads are `sessions/service.ts:11000`, the worker spawn, and `:12153`, the cap drain). A PARKED
  worker's wake goes through the `ParkWake` claim with the pause fact on (the host's own pause check at `park.rs` `resume_parked` is followed by awaits, so the
  claim-time fact is what closes that window). Tests: `a_park_wake_is_held_by_a_pause_latched_after_its_own_check_and_a_plain_wake_is_not`.
- **Per caller.** Park wake: a halted start is DEFERRED (typed `transient`, never read off the text). Crash recovery and boot: a SKIP, never a crash
  (`ResumeError::is_halt`, listed with the task-claim skips). REST: a 409 refusal with the text.
- **A start the KILL refused retires its worker, on every path** (`ResumeService::launch` → `retire_killed`). In the reference the in-flight worker would have
  been live and retired synchronously; the retirement is what cancels its wakes and bars every automatic start after it, so a wake that was deferred and put
  back is dropped by the retirement bar on the next tick (second-tick tests, plain and parked) instead of resuming with a new epoch while the pause is latched.
  A human resume lifts it (`allow_superseded`). `Paused` alone stays a deferral and retires nothing.
- **A halted crash-watch attempt does not count.** The watcher files its attempt before it resumes (a crash-loop guard), so a skip (the pause or a kill-all
  refused it at the claim) takes that attempt back (`WatchStore::unfile_attempt`, `Store::crash_unfile_attempt`: deletes the newest attempt event newer than the
  read's `last_seq`). Intentional deviation: TS has no claim-time refusal, so no such attempt exists there.
- **The sweep's failure paths.** The registry sweep runs even when the worker rows cannot be listed (the listing error is returned after it). A held id whose row
  read fails (or answers no row while the registry still holds the id) is read once more; if it still fails it is decided from the registry's own claim
  (`SessionRegistry::held_claim`: `Held::worker`, set by every worker claim: a fresh worker holds neither a task nor a manager, so only that flag names it;
  every non-worker start claims nothing); otherwise it is NOT stopped and is named in the kill response as `unverified` (additive: the field is present only
  then; `{stopped}` is otherwise byte-identical) and logged at error level. When the listing ALSO failed, the listing error is the answer and the unverified ids
  are logged, not returned.
- **The retirement is one transaction and fails closed.** `Store::worker_retire_killed` cancels the worker's wakes, files `worker_retired` and, when the worker's
  crash episode is open, files `session_recovered` with `reason: "intended-stop"`, or none of them. The close is what stops the crash watcher: a retired
  worker's later attempts are refused as retired and would count, walking it to a false give-up (abandon event, banner, parent notice) once the pause lifts.
  There is NO blanket "skip a retired worker" in the watcher (TS counts a human-stopped exited worker). If the transaction fails, the start answers a store
  fault instead of the halt, so a plain wake is DROPPED rather than put back to resume under the latched pause. The human stop's open-episode close is the same call
  (`retire_worker_if_worker` routes through it; decision 586507f1, card 2ed7a0d0). The one-transaction claim is pinned by the fail-closed test, which seeds a pending wake and an open
  episode under a trigger that aborts the `worker_retired` insert, and asserts the wake survives and no `session_recovered` was filed.
  **Accepted residual (a DB write failure is needed to reach it):** a `worker_retire_killed` that fails on a CRASH-WATCH attempt is a store fault, not a halt:
  the attempt counts, the worker is not retired, and once the human lifts the pause the watcher may resume a worker the kill stopped in flight. The failing
  store drops a plain WAKE (covered); the crash watcher is not covered.
- **A fresh start the kill refused answers 409** (`StartFailure::Refused`), like the resume refusals, not 500.
- **Remaining epoch-less caller:** `recover/late.rs` resumes manager and platform recycle pairs with no epoch (`ResumeOpts::decided_at: None` reads it at the
  service's entry); a kill never stops a manager, so nothing there can escape. `FleetResumer` has no epoch-less `resume`.

## Verdicts on the records read

| Record | Verdict |
|---|---|
| acc6c907 retire BEFORE stop; never stop a non-worker; parked workers retired | KEEP, and the sweep follows the same order and the same worker-only rule |
| 289f2607 the pause is latched before any await | KEEP: `kill()` is that latch and also the epoch bump |
| 5e4b0230 every `start_claude_session` caller takes the resume lock | KEEP, unchanged. The halt fact is judged under the registry claim, not the lock |
| e6277d9c a wake is deferred, never dropped, and a typed kind is never read off the message | KEEP: `Paused` and `Killed` are typed and `transient` |
| 4ee527d1 a retired worker's later resume is refused | KEEP: a parked worker held in flight when the whole kill ran is dropped by that retirement (test) |
| TS `spawn` refuses before any side effect when paused (service.ts:11000) | UPDATE: the same refusal now also sits under the claim, where a start decided earlier is still caught |
| TS park-wake pause | UNVERIFIED in the frozen v0.32.0 checkout: it has no park or park-wake feature at all (the only hits of `worker_park` and the like are two lines of `service.ts`; `orchestration/wake.ts` has no pause read). The Rust `resume_parked` order (pause, cap, claim) comes from the newer reference copy its header cites. The claim-level pause is stricter than any reference |

## Intentional deviations

- **The registry sweep retires and stops a worker the reference never could see** (an archived or non-live row with a start in flight), and does not count it.
  A worker whose exit row is still being written (the registry holds its id, the row says `exited` for an instant) is also retired: a retirement bars its
  automatic resume, which is the right outcome for a kill-all.
- **A human start decided before a kill is refused** (REST resume, restore). The reference has no such state; the owner's ruling is that an emergency kill stops
  everything in flight when it fired.
- **The claim refuses on a pause for an unattended start** (boot, crash recovery, a PARKED worker's wake; never a plain wake). The boot passes had no pause
  check of their own and the latch is in memory, so a kill during a boot pass is held by it.

## Named residuals and gaps

- **The scheduler's manager start** (`scheduler.rs` `held()`, then awaits, then `ResumeService::start_scheduled`) has the same check-then-await shape against
  the pause. It starts a manager, which a kill-all never stops (acc6c907), so it is NOT an escape of this defect: a pause-semantics residual, carded by the Lead.
- **Late recycle reconcile** resumes only manager and platform recycle pairs (`recover/late/settle.rs`), never a worker, so neither fact applies to it.
- **Stamping point of a park wake and of the REST resume.** Both stamp before the resume's first await that the tests can park (the engine-transcript probe), so
  a mutant that moves the stamp from the host or handler entry to the service's entry (a few store reads later) is not distinguishable by these tests. The crash
  watcher's stamping point IS pinned (a fake epoch that counts reads).
- **Unwired callers.** `worker_spawn`, `worker_resume`/`worker_unpark`, the cap drain and the worker recycle have no non-test caller; their claim builders carry
  the fact and `tests/claim_builder.rs` runs it for all five claims. The cap drain's own `is_paused` check (before it pops) is unchanged.
- **The cap drain, when wired, must re-queue** an entry its claim refused `Paused` (the drain pops before it claims); a `Killed` one is retired.
- **The mid-state is not parked.** A resume parked between the row flip and the claim has no test seam; the tests park at the engine probe or behind the resume gate
  (before the flip) and at the spawn (slot in place), which brackets that window, and re-archive a live row to build the archived-and-live state the sweep exists
  for. The fresh start's test parks behind the gate the way a start does in production (another start holds it), then kills and releases: the claim is the only
  check between the flip and the engine, so a fresh start that claims nothing starts its engine.
- **The restore route's own `session_get`** (a 404 check) runs before `SessionControl::restore` stamps; a kill landing between that read and the stamp makes the
  click a decision after the kill (a human restore after a kill is legitimate), so it cannot start a worker the kill should have stopped.
- **Windows.** The stop path (`StopTarget`, `launch`, `handle.stop`) is untouched, so no Windows request was written. `cargo check -j 2 --all-targets` ran on
  Windows; no test ran there, so the new tests are a named Windows gap.

## Do not

- Do not move the epoch bump after the registry sweep, and do not read a start's epoch after its first check that reads state.
- Do not drop the halt fact for a start that is the human's: its pause exemption is `ResumeOpts::human()`'s alone, and a kill since it decided still refuses it.
- Do not hold a plain wake by the pause: it is exempt (the reference's wake resume reads none), and only the kill epoch refuses it.
- Do not fold `pause_exempt` into `allow_superseded`, or read a halt off a message: `ClaimRefused::is_halt` is the typed test.
- Do not filter the sweep on the row's state or its `archived_at`: the registry's own id set is the point.
- Do not retire or stop a session that is not a worker.
- Do not give `PauseControl::kill_epoch`, `FleetResumer::kill_epoch` or `FleetResumer::resume_decided` a default, and do not let `ClaimBuilder::admit` read an
  epoch: a caller that forgot to stamp would decide at the claim and never be refused by a kill.
- Do not give a fresh WORKER start `ClaimKey::none()`, and do not let a start the kill refused leave its worker unretired: a put-back wake would resume it.
- Do not count a start the pause or a kill-all refused toward the crash-watch cap, and do not stop a held id whose role could not be established.
