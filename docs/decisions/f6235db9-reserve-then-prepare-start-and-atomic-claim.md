# f6235db9 (3b): the reserve-then-prepare start, the atomic claim and the exit write that is never aborted

Scope: `loom-session` (registry, claim, written, spawn_failure, the exit write) and one test seam in `loom-pty`'s fake backend. The spawn recipe, the REST and boot callers, the DB-backed facts and the store recorder are 3c / 3d. Reference cites are to this tree's reference copy (`packages/daemon/src`, `judge/reference.json`).

## Decisions

### 1. `start_with(id, claim, backend, cfg, prepare)` (B3)

The id and the claim are taken under the sessions write lock (`reserve`), then ONE blocking closure runs the claim's facts, then `prepare(&mut Written)` (trust lock, settings and mcp-config writes, skills, token), then `backend.spawn`. The closure owns the reservation, the `Written` guard and the child, so it finishes the cleanup whether or not the caller still waits. A failure inside it drops the files first and the id second; an abandoned success drops child, files, id in that order (the field order of `Spawned`). `start` is `start_with` with an empty claim and a prepare that returns its spec, so there is one start path.

**A finished start's `Spawned` travels in an `OffThread` guard** whose drop re-dispatches to a blocking thread (as `adopt` does for a refused child). Without it a start dropped after its blocking part finished leaves the result to whoever drops the join handle, an async thread, and that thread would close the child's pty (blocking) and remove its files. `StartError::Join { panicked }` has a fixed text and never carries the panic message (a prepare step handles tokens and paths; the error reaches callers and logs).

A path is `tracked` BEFORE the write that creates it. Removal is idempotent and logs only the error kind (the files hold tokens). A successful start returns the files to its caller, who removes them at ready and at exit (3c).

### 2. The claim is judged under the sessions write lock over every slot (B4)

`reserve` evaluates the `ClaimKey` against every slot but `claim.exclude`, a start in progress included, and inserts the new slot in the same critical section. A slot holds its task and manager (`Held`). Order, as the reference runs it per path: a resume looks at a start in flight first, then the live holder (service.ts:3526-3532); a spawn or recycle at the live holder first (11234, 17851), then the start in flight (11361, 17891), then the cap (11371). Taskless spawns claim no task (decision 2514e6e1, 11358). Recycle excludes its predecessor (3494).

**The claim mode is the CALLER** (`ClaimMode`), because the three resume paths differ in what they do about the cap:

| Mode | Cap | Order | Full cap |
| --- | --- | --- | --- |
| `Resume` (boot, crash recovery, the REST routes) | none (`resume()` has no cap check, 5279) | start in flight, live holder | n/a |
| `WorkerResume` (a manager's `worker_resume` and `worker_unpark`, orchestration.ts ~4248) | yes | start in flight, live holder, THEN cap (12789 `resumeTaskClaimRefusal` before 12794 `getWorkerCapacity`); the merge fact is the caller's and runs after these (the reference runs it first, 12788: text-only) | the claim is worded `that worker's task <tail>` (12790), not the resume routes' prefix; a full cap is `worker concurrency cap reached (N); retry when a slot frees (a resume is not queued)` (12795), not transient |
| `ParkWake` (a parked worker's timed wake) | yes | cap FIRST (12822-12823), then `resume()`'s claim | transient: the wake is deferred and re-inserted, never dropped (decision e6277d9c, 12835) |
| `Spawn` | yes | live holder, start in flight, THEN cap (11234, 11361, 11371) | `concurrency cap reached (N)`, not transient |
| `Recycle` | **none**: the reference's `recycleWorker` (17826-18290) is a 1:1 swap, never routed through spawn's cap admit; its claim keeps the manager so its Starting slot still counts for third parties | live holder, start in flight | n/a |

The lead's fix-round note asked for `WorkerResume`'s cap before the claim; the reference checks the claim first (12789) and the cap second (12794), so this follows the reference (a one-line change, `ClaimMode::cap_before_claim`, if the lead wants the other order).

A `Cap` names the manager it counts (`ClaimKey::with_cap(manager, limit)` also sets the claim's `Held` manager), so a cap can never be set without one. The cap count has no `exclude`: every capped claim (spawn, a manager's resume, a park wake) is for an id with no holding slot of its own. **A recycle's Starting slot and the live predecessor it replaces are ONE cap seat**: ONLY a recycle's Starting slot remembers the session it replaces (never a resume, whose `exclude` is its own row: that slot is a seat of its own) and, while that session still holds under the same manager, adds no slot for a third party's claim. Once the predecessor has exited, the successor counts one seat: stricter than the reference, whose recycle is a synchronous swap. The exemption is the registry half of c30293ae's concern; the reference counts the predecessor only until it is stopped.

Holders are a start in progress or a session with a live pty. A session whose run ended and whose exit row is pending is neither (3a ruling), so a resume is not refused for it and it does not count against the cap.

The refusal is `ClaimRefused { kind, mode, holder, task_id, transient }`; `message()` is the whole reference text per path. `transient` is typed (a start or a merge in flight clears itself; a live holder, a parked worker and a full cap do not): the park-wake path defers on it, never on the text (e6277d9c, 12843, 12835 for the cap). `is_resume_refusal` is server.ts:527 (409 on every route that resumes); `is_task_claim_skip` and the two log lines are the boot and crash-recovery skip (9283-9288, 9899-9905). No option lifts a resume's refusal (936dd348: `ClaimKey` has no bypass field).

**Facts (a merge in flight, a parked worker) run after the slot is in place**, on the blocking thread, before any write. A parked worker sets its marker before it gives its slot back, so a slot-first order cannot miss a parker. A refusal there frees the slot like any other failure (deferred item 14975827).

**The cap is per MANAGER, not per project** (service.ts:11371-11375, decision 7234688b: a daemon-global sum wrongly cap-rejected a sibling manager). The card text said per project; the reference is the contract.

Deliberate differences from the reference (each in cutover-notes):

- The registry's own checks (a live holder, a start in flight) are reported before the caller's facts (a merge in flight, a parked worker), which run after them; the reference reports the merge or parked worker before the in-flight start (and, for a spawn, in its claim predicate before the cap). Both refuse; only which message wins differs (text-only). **A full cap does not hide a fact's refusal**: when `reserve` would refuse `CapFull` for a Spawn or WorkerResume claim that carries facts (a Recycle carries no cap, so it never takes this path), the facts run FIRST (blocking thread, no slot) and their refusal is returned if one hits, else `CapFull`, because the reference judges a merge or a parked worker before the cap (11234, 12788) and a caller that sees `CapFull` may queue the start. A park wake judges the cap first and never asks.
- A resume's own Starting slot is visible to a concurrent claim of the same task, which sees `SpawnInFlight` (transient, a park wake DEFERS); the reference's resume is synchronous, so the same concurrent caller there sees a live worker and DROPS. Defer is the safe side (the retry then sees the real holder).
- Merge-in-flight and parked state are caller-supplied facts, not registry state.
- The cap and the task claim count Rust's own slots; the reference's `liveWorkers` reads a database flag for spawn. A row the database calls live with no actor is not a holder here.

### 3. The exit write is never aborted, so an id is not freed before its write has ended (the carried obligation)

The race (fcd0fa07 carried): `settle_row` bounded the recorder future with a timeout and aborted it. Aborting cancels only the FUTURE. A store recorder hands its write to the one db thread (a serial thread with one connection, `loom-store`), which cannot recall a closure already sent, so it can commit after the row was settled as `Failed` and the id forgotten, and a late `Exited` row then overwrites a new incarnation's row. TS cannot interleave here (host.ts 7553 to index.ts 671 `onPtyExit` is synchronous).

Chosen: ORDER the new incarnation after the old write, not cancel the old one. `ExitWrite` spawns the write and never aborts it. `settle(bound)` answers subscribers at the bound (`Failed`, still fans out, 3a ruling) and logs once, token-free, that the id is held. `ended()` then waits, unbounded, for the write to end; only after it does the actor task end (the supervisor forgets the id when the actor ends) or the panic path forget the id. A start of the id meanwhile is `ExitPending`, transient, never `Duplicate`, never a holder.

Shutdown and a dead writer (amendment A1): the wait is a task, not blocking work, so dropping the runtime drops it (`a_runtime_dropped_with_an_exit_write_pending_does_not_wait_for_it`). A store whose db thread is gone resolves the recorder's future with `Err` (a dropped reply channel), which ends the write and frees the id (`a_writer_that_is_gone_ends_the_write_and_frees_the_id`). The id is never freed before the write ended, in either case.

The `spawn_failed_no_pid` event is written inside the same write, after the row, requested only once the row has ended (a recorder may do work when called).

The recorder is CALLED inside the write's task, so a recorder that panics when called settles the row as `Failed` instead of unwinding into the actor or the supervisor (which would leave the id `ExitPending` for ever). **An actor that panics after it started its write** leaves that write running (a detached task); the actor leaves the write's end signal in a cell the supervisor shares, and the supervisor first waits for it, bounded by `record_timeout` so a wedged store cannot keep subscribers waiting, then writes the panic row (so the final row is the panic's whenever the actor's write ends within the bound), and waits, unbounded, for BOTH writes before it forgets the id. On a wedged store, subscribers of a panicked session therefore wait up to TWICE `record_timeout` (once for the actor's write, once for the panic row); that doubled bound is declared, not removed.

**A start in flight is judged over EVERY slot, `exclude` included.** A recycle excludes its predecessor as a live holder, but a start of that predecessor still in progress (a resume in prepare) is a start in flight on the task: the recycle gets the reference's transient text (service.ts:17892). Otherwise the successor could be reserved while the predecessor is `Starting` (not stoppable: `get` sees only live sessions) and both would go live on one task. **`worker_resume` / `worker_unpark` refused for a merge or gate in flight** say `a merge or gate for that worker's task is in flight; retry after it settles` (12788), transient, neither the resume routes' wording nor the spawn path's.

### 4. `spawn_failed_no_pid` (3b scope: the pure pieces and the recorder emission)

`SpawnFailureInfo` (host.ts 7545-7553, spawn-failure.ts: elapsed, free memory, the 4500 to 6000 ms ConPTY hint on Windows only), `describe` (half-up MB rounding), `last_error` (service.ts:10199), and `SessionRecorder::record_exit_failed` (no default; card `b9aa738d` replaced the 3b default-no-op `record_spawn_failure`: a failed exit is ONE write, the exit row, the failure and the archive decision in one transaction with best-effort savepoints, see `docs/cutover-notes.md`). The actor applies the reference's rule: an exit nobody asked for (`info` present, not `Stopping`) from a root whose pid is `NO_PID` (0). **Unreachable with the shipped backend**: `loom-pty` spawns synchronously, so a failed spawn is an `Err` that never becomes a session (the TS synchronous-throw path, which files no event, and which this does NOT emit for). Tested through `fake_child_with_pid(0)`. The actor also logs the reference's own line (host.ts 7551), `[pty] spawn failed <id>: exit code=N with no pid ever reported, <describe>`, built by `SpawnFailureInfo::warn_line` (pinned by a unit test; the emission itself is not asserted, no log capture). Free memory comes from `SessionConfig::free_mem_bytes`, a probe the daemon wires; with none, the text says "free host memory unknown" (the reference always has a value).

### 5. TS decision verdicts

| Record | Verdict |
| --- | --- |
| 936dd348 (one live worker per task across a resume; verified liveness; no `allowSuperseded`; boot and crash skip) | KEEP. Liveness is the registry's `alive` (a live pty), never a database flag. |
| e6277d9c (typed transient; a parked worker still owns the task) | KEEP |
| sha:b767b99a (per-task spawn claim is a true mutex) | UPDATE: it is the Starting slot under the write lock, not a `Set` |
| 2514e6e1 (taskless spawn claims a fresh key) | KEEP: no task, no claim |
| sha:17786a63, 7234688b, 16637a9e (cap admit counts in-flight, per manager, idempotent early release) | UPDATE: one critical section counts live and Starting per manager; there is no separate counter and no early-release flag, since the Starting-to-Live swap is one write-lock section |
| 641cc62c (one shared claim predicate) | KEEP: `evaluate` is the one function for spawn, recycle and resume |
| c30293ae (cap-queue drain suppression around recycle) | DEFERRED to 3c (not obsolete): the cap queue is the service layer; the recycle's cap seat (one seat for predecessor plus successor) is the registry half and is here |

## Do not

- Do not abort an exit write, and do not free an id before its write has ended. A recorder's future resolves ONLY when its write has ENDED (committed, failed, or its writer is gone), never when the write was queued or handed to another thread. **Residual, undetectable**: a recorder that resolves early breaks the ordering and no test can see it; the production recorder (3c/3d) must be reviewed against the contract on `SessionRecorder`.
- Do not evaluate a claim outside the sessions write lock, or insert the slot in a separate critical section. (Not mutant-testable: an interleaving between two lines of one function cannot be reached deterministically; single-critical-section atomicity is a reviewed residual. `concurrent_starts_cannot_overshoot_the_cap` pins only that a Starting slot is COUNTED.)
- Do not drop a finished start's `Spawned` on an async thread (it closes a pty and removes files), and do not put a panic's message in `StartError::Join`.
- Do not call the recorder outside the exit write's task, and do not forget an id after a panic before the actor's own started write has ended.
- Do not count a recycle's Starting successor and the live predecessor it replaces as two cap seats.
- Do not give `ParkWake` a non-transient `CapFull`, and do not give `WorkerResume` a deferring one.
- Do not count `ExitPending` as a holder or as a cap slot, and do not report it as `Duplicate`.
- Do not give a resume any bypass of its claim.
- Do not read `transient` off a message.
- Do not run the claim's facts before the slot is in place.
- Do not emit `spawn_failed_no_pid` for a synchronous spawn error.
