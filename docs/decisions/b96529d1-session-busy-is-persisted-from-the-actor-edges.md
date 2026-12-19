# b96529d1: the actor's busy edges are persisted to `sessions.busy`

Nothing in the Rust daemon wrote `busy = 1`: the actor's `set_busy` only moved its in-memory turn, and the only production writers of the column wrote false (the exit row, the boot stale reconcile, a resume). Every store reader therefore saw every Rust session idle.

## Decisions

1. **Persist, do not route (TS parity).** TS persists every edge (`PtyHost.setBusy` → `persistBusy` → `onBusy` → `SessionService.handleBusyEdge` → `db.setBusy`) and every reader reads the column: the REST list/get, the archive and feed rows (the serialised `Session`), the home rows, the MCP session views, the mid-turn sampler's compare-and-set (`busy = 1`), the unported idle, busy-worker and context watchers, and the boot read of the pre-crash flag (`busy_at_crash`, TS `busyAtCrashBySessionId`). Routing readers to the live snapshot cannot serve the last: at boot there is no actor, so the pre-crash state exists only in the column. It would also need a snapshot router for every future watcher port.
2. **The seam is `SessionRecorder::record_busy(&self, id, busy)`** (default: persist nothing). The actor calls it from `set_busy`, in the same arm that moves the turn, so it is reported only while a turn can exist (`Ready` or `Stopping`; never `Booting` or `Exited`). `StoreRecorder` implements it with `Store::submit_busy_edge`. **The method has no default**: the first round's default no-op let `RunEndRecorder` (the production wrapper, `start::build`) swallow every edge, and only a test through `build` caught it. A wrapper must forward it (`RunEndRecorder` does; `a_turn_of_a_session_the_boot_built_context_runs_reaches_the_busy_column` pins the chain).
3. **Order: the write is queued before `record_busy` returns.** `Store::submit` is a non-awaiting `try_send` onto the DB thread's FIFO, so edges (and the exit write that follows) reach the single writer in the order the actor made them. A `tokio::spawn` per edge, or `Store::call` (queued only when its future is first polled), does not give that. Only the announcement of a committed write (`session_changed`, as TS `db.setBusy`'s `notifySessionChanged`) runs in a task of its own.
4. **Belt and braces: the rising write refuses an exited row.** `set_busy_edge` runs `UPDATE ... SET busy = 1 ... WHERE process_state != 'exited'`, so an edge that lands after the exit row cleared busy (a delayed recorder, a future path that submits late) can never resurrect busy on an exited session. The exit transaction keeps clearing busy (`session_exit.rs`), unchanged.
5. **Best-effort (TS f18a2201, 72c58b1c).** A refused queue (full or closed) or a failed write is logged and never an error to the actor: the turn goes on, the live snapshot is right, the column may be stale.
6. **The rising edge also clears a context-exhaustion mark** (`clear_context_exhausted_on_resume`, TS card 66ff7321), in the SAME TRANSACTION as the busy write and only when it took: a clear that fails rolls the busy write back, so an edge logged as not written never half-committed. The falling edge never clears the mark.
7. **`last_activity` is stamped by every edge** (TS `setBusy` does; the busy-worker watcher's stall clock reads it).
8. **Every call persists, as TS does** (`setBusy` is not edge-checked): a Stop on an idle session re-writes false. Kept for parity and for the unported watchers' `last_activity` expectations.

9. **The crash residue is cleared BEFORE the start adopts an actor, inside `flip_fresh_live`'s transaction** (`session_lifecycle.rs`), and the post-start `session_set_busy(false)` of `after_start` is gone (and the store method with it). The actor's first rising edge is queued on the writer the moment it can run; a clear awaited after the start can land behind it and read a whole turn as idle. TS clears synchronously with the spawn. The order of every other busy writer against the adoption:
   - the exit transaction clears busy after the actor ended (the registry holds the id until that write ends);
   - the boot stale reconcile (`recover_stale`) runs in boot, before any actor exists;
   - the INSERTs (`session_lifecycle.rs` `@busy`, fresh and recycle rows) write `busy = false` before the row's own flip and launch;
   - the resume, fresh-start and recycle paths all clear in `flip_fresh_live`, before the launch.

## TS decision verdicts

- `f18a2201` (the DB write isolated in its own try/catch so its failure cannot skip the notify): KEEP, as decision 5.
- `72c58b1c` (one chokepoint for the persistence callout): KEEP, `record_busy` is that chokepoint.
- `66ff7321` (the rising edge clears the exhaustion mark): KEEP, decision 6.
- `3d72900f` (`busy_at_crash` is read before the stale reconcile zeroes busy): KEEP, unchanged (`boot.rs` reads `recovered` first); it only started carrying real values with this card.
- The `busyPersistDirty` retry in `PtyHost.reconcile()`: OBSOLETE. TS sets it only when `onBusy` THROWS (`persistBusy`, host.ts 14815-14821), and `handleBusyEdge` catches a failed `setBusy` itself, so TS also loses a failed write until the next edge. Rust's `record_busy` cannot throw, so there is nothing to mark dirty. The stuck-busy heal itself is the watchers' card.

## Residuals and not covered

- **Not ported: the notify half of `handleBusyEdge`** (`notifyManagerOfIdleWorker`, `armWorkerReportNudge`, `workerTurnStartedAtMs`, `purgeStaleIdleNudgeForReengagedWorker`). Its future home is `record_busy`. Also not ported, and unreachable today: the `live.contextExhausted = false` clear on the rising edge (host.ts 14846), since nothing sets that flag yet.

- **A lost edge stays lost.** A failed write loses an edge in TS too (until the next edge). A full queue (256 jobs) is Rust-only: a refused `try_send` leaves the column stale until the next edge or the exit row.
- `busy_at_crash` is plumbed to `recover::execute` but nothing reads it yet: the TS consumers (`escalateParkedKickoffAtBoot`, `escalateDeferredManagerKickoffAtBoot`) are not ported. The boot test pins the value `recovered` carries, not an escalation.
- The HTTP routes, the feed row builder and the MCP projections are pinned at the row they read (`Session` serialised), not through a running gateway; `home_routes`' `live_session` and the MCP `pick` are not exercised end to end.
- The real engine and the daemon binary were not run.

## Forward-merge

rust-port (39df0ffa, e020e6244: `resume_after_rate_limit`'s `note`, the rate-limit watcher files) was merged into this branch with `git merge`, never a rebase; it merged without a conflict. The only file both touched is `actor.rs`: this card's one-line `record_busy` call in `set_busy` and its test no-op impl sit in different hunks from 39df0ffa's. Every line this branch removes against rust-port is listed in `judge/runs/b96529d1/README.md`.
