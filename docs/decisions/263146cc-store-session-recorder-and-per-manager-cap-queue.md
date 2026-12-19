# 263146cc (3c-4a): the store session recorder, intended exits and the per-manager cap queue

Scope: `loom-session` (`ExitRecord.intended`, the `kill_tree` flag, `StartError::is_transient`), `loom-store` (`session_exit.rs`) and the `loom` crate (`session_recorder.rs`, `host_memory.rs`, `cap_queue.rs`, `cap_drain.rs`). The callers that use them (the spawn route, `worker_list`, `worker_stop({opId})`, the resume, boot and park-wake paths, the exit consumers) are 3c-4b. Reference cites are to this tree's reference copy (`packages/daemon/src`).

## Decisions

### 1. The recorder returns the store's own future and wraps it in nothing (O25)

`StoreRecorder::record_exit` and `record_exit_failed` (card `b9aa738d` removed the separate `record_spawn_failure`) hand back the future of one `Store` call. A `Store` call answers only after the DB thread has run its closure, so the future resolves when the write has ENDED, the contract `SessionRecorder` states. The recorder never wraps it in a timeout or a `select!`, and never spawns it: the registry already gives subscribers their bounded answer (`ExitWrite::settle`) and holds the id until the write has ended (`ExitWrite::ended`, never aborted). Together that is the whole abort-safety: a write that commits after the bound settled the row as `Failed` finishes before the id can start again, and the DB thread is FIFO, so the new incarnation's own rows are queued after it. The one residue is a future dropped by a runtime that is shutting down; nothing starts after that. (fcd0fa07 carried this to 3b; 3b made the registry side, this makes the recorder side.)

### 2. One transaction for the exit, best-effort savepoints inside it (O25; a deviation from the reference; amended by card `b9aa738d`)

TS `onPtyExit` (service.ts 10190-10225) writes the exit row (`setProcessState` "exited", `setBusy` false, uncaught), then `setLastError`, then the `spawn_failed_no_pid` event as separate writes, the last two each in its own `try/catch`; `archiveOnExit` follows (index.ts:717, bare). Here ONE transaction (`session_record_exit`, which takes the optional spawn failure; `record_spawn_failure` and `session_record_spawn_failure` are removed, a second write path could overwrite the archive's banner) holds the exit row and the busy clear, then the failure's last error and its event, each in its own best-effort savepoint, then the archive in a savepoint. A refused savepoint is logged and undone alone and never rolls back the exit row or another write. No reader of the TS daemon could see between the writes (one thread, synchronous), so the atomicity changes no observable result; what it removes is an exited row that is still busy. The archive deviations (event and banner share one savepoint; a throw is logged, not propagated) are named in `docs/cutover-notes.md`, D-items of this card. The event's manager is the session's parent, else the session itself, and its worker and task come from the row, as in the reference. The event is filed even when the session row is gone, as in the reference.

### 3. `ExitRecord.intended`, set by `kill_tree` before it signals (O26)

TS `intended` is `live.stopping`. `kill_tree` never reached the actor, so a kill through it was recorded as an exit nobody asked for. `SessionHandle::kill_tree` now raises a flag shared with the actor, inside the blocking closure that checks the tree is alive and before it kills; the actor records `intended` when its phase is `Stopping` or the flag is up. An intended exit is no spawn failure (TS 7545-7553 tests the same flag). A tree that was already dead gets no flag: its exit was its own. The store write ignores the field today; the exit consumers (auto-archive, cleanup) read it.

### 4. `StartError::is_transient` (O26)

`ExitPending` and a refusal that passes (`ClaimRefused::transient`) are transient; a `Duplicate`, a spawn error and a join failure are not. A spawn's full cap is NOT transient (it is queued, decision 3). The drain maps `ExitPending` to `Transient` and puts the entry back.

### 5. The cap queue counts nothing (O24h/i, decision c30293ae)

The only seat count is the registry's `cap_slots_in_use`, reached through `ClaimKey::with_cap`. A drained entry is replayed through the same start a manual spawn makes, so a recycle's Starting successor and its live predecessor are one seat there and the queue cannot count them twice. The queue holds only the refused intent (a FIFO, 200 entries, 30 minutes, reaped by every read and write, reported through a notifier), keyed by task so a second intent for a task replaces the first where it stands.

`CapDrain::maybe_drain` ports `maybeDrainCapQueue`: suppressed while a recycle holds its window, untouched while the manager is paused, oldest first, a replay that hit the cap again, the manager's usage limit or an exit row still being written goes back to the front with its op id (and the drain stops), any other failure is dropped with the `[loom:cap-queue-autofire-failed]` message and the drain goes on. **The suppression is a guard** (`SuppressionGuard`), counted per manager and ended by `Drop`, so a recycle that throws part-way cannot leave the queue stuck (the reference needs a `finally` for it). The guard must be dropped BEFORE `maybe_drain` is called in the recycle's own tail (decision c30293ae, round 2): a replay for the recycle's own task must see the window closed.

### 6. The free-memory probe is `available_memory()` (O25)

The reference fills `freeMemBytes` from Node's `os.freemem()` (`pty/host.ts` 7549). libuv reads `MemAvailable` on Linux and `ullAvailPhys` on Windows. sysinfo's `available_memory()` reads the same two; its `free_memory()` is `MemFree` on Linux, a smaller number. The probe is read on the actor's task at exit, a `/proc/meminfo` read or one `GlobalMemoryStatusEx`-style call. `sysinfo` (App B, already `loom-pty`'s dev-dependency and in `Cargo.lock`) is a dependency of `loom` with default features off and `system` only.

## Verdicts on the reference's records

| Record | Verdict |
| --- | --- |
| fcd0fa07 (the exit row is awaited and settles either way; the recorder must be abort-safe) | KEEP: decision 1 here is the recorder half. |
| c30293ae (a recycle holds the in-flight claim and suppresses the cap-queue drain) | UPDATE: the claim half is the registry's (3b); the drain suppression is a counted guard, not a map entry cleared in a `finally`. |
| f349f5cb (drain suppression is set only by `recycleWorker`, from before its hard kill until it settles) | KEEP, as the guard's window; 3c-4b places it. |
| e1f97180 (the drain replays through the same spawn, fire and forget, suppressed during a recycle, bounded) | KEEP. |
| c20b7820, e3c6ec8a, beb6f2b5 (a refused intent is visible; exact-key clear; reap notified by every read; a taskless clear matches the review target and removes one) | KEEP: `clear_taskless_for_agent` removes the oldest match of its own review target, `clear_by_op_id` is scoped by manager, and `prune` reports to the notifier from every read and write. |
| 7234688b (the in-flight count is per manager) | KEEP: the registry's cap is per manager. |
| e6277d9c (a full cap defers a park wake) | 3c-4b's, unchanged. |

## Differences from the reference (D-items)

- **D1.** The exit row, the last error and the event are two transactions, not three writes (decision 2).
- **D2.** The kickoff label is cut at 120 UTF-16 units without cutting a surrogate pair; the reference's `slice(0, 120)` can leave half of one (a lone surrogate that JSON then cannot hold). A prompt whose 120th unit falls inside a pair keeps 119 units.
- **D3.** `ExitPending` is a drain condition of the moment (put back), where the reference has no such state.
- **D4.** `record` at a full queue evicts the oldest entry even when the new intent replaces a queued task in place, as the reference does (it evicts before it sets). Kept as the reference has it.
- **D5.** The queue stores `queued_at` as epoch milliseconds; the reference stores an ISO string. The notice text (3c-4b) formats it.
- **D6.** A notifier that panics unwinds into the call that reaped; the reference swallows it. Notifiers here only enqueue a message.
- **D7.** The recorder takes a `RecorderSignals` and fires `questions_inbox_changed` only when the committed write reports `inbox_changed` (the `process_state` moved, decision 55de3b68), and `session_changed` after each committed exit row or spawn-failure write, never before the commit and never for a failed write. The real emitters are 3c-4b's. Two deviations from the reference: (a) TS fires `session_changed` after each of `setProcessState` and `setBusy`; one transaction signals once. (b) **`session_changed` is gated on `row_found`, where TS is not**: TS `setProcessState` calls `notifySessionChanged` whether or not a row exists (`db.ts` 8258-8264), so for a shell terminal's exit the fleet hub finds no row and broadcasts `{t: "session:remove", id}` (`gateway/fleet-hub.ts` 135-136). The Rust recorder sends no signal for a row-less exit, so that frame is not sent. The web treats it as a no-op for an id it does not hold (`web/src/lib/fleetSocket.ts` 20-22), so nothing observable changes.
- **D8.** An empty `reviewOf*` id is stored as absent (TS drops a falsy one); `mark_removed` evicts, then replaces the record in place, as `Map.set` does.

## Do not

- Do not wrap the recorder's `Store` call in a timeout, a `select!` or a `tokio::spawn`: the registry holds the id until the write has ended and relies on the future resolving only then.
- Do not release the id (`ExitWrite::ended`) before the write ended, and do not abort the write at the bound.
- Do not count seats in the queue. The registry's count is the only one; a second count is how a recycle's two sessions become two seats.
- Do not drop a replayed entry for `CapFull`, a usage limit or `ExitPending`; put it back at the front with its op id.
- Do not suppress a drain with a flag a `finally` must clear; the guard's `Drop` is the clear.
- Do not give `kill_tree` its own exit record: the actor records the exit, and the flag only says it was asked for.
- Do not use `free_memory()` for the spawn-failure report: on Linux it is not what `os.freemem()` reads.
