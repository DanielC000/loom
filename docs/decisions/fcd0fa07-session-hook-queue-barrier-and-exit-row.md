# fcd0fa07 (3a): the session's hook queue, the applied-up-to barrier and the awaited exit row

Scope: `loom-session` actor plumbing under the real spawn path (P8-5 card 3, sub-card 3a). The spawn recipe, the hook consumer and the projections are sibling cards.

## Decisions

### 1. One arrival-ordered queue for hooks and commands (B1; ruling 2)

The approved plan was a dedicated hook inbox beside the 256-slot command channel. The built shape is one unbounded FIFO per session whose entries are commands and hooks, with the bound kept by a 256-permit semaphore that a command takes before it queues and gives back when the actor receives it. A hook takes no permit.

Why: the reference applies a hook and an enqueue inline, in the order they arrive. Two inboxes with a biased select would reorder an enqueue that arrived before a Stop (the enqueue would find the session idle and be handed to the engine, where the reference queues it behind the turn and the Stop then delivers it, and the caller's `Queued`/`HandedOff` answer differs). One FIFO keeps arrival order from the session queue onward, with no per-kind argument to get wrong. The actor's own select stays `biased`, exit first (75b05567 A3).

Two accepted exceptions to arrival order, both outside the session queue: (a) a hook transits the gateway queue before it reaches the session while a command goes straight in, so a command sent after a hook was accepted by the gateway can be applied before it; (b) a command waiting for a permit is overtaken by hooks that arrive later. Neither is a reorder of what the reference would have seen: the reference has no gateway queue to transit and no permit to wait for, and in both cases the later arrival is the one that reaches the session first.

**The bound is NOT upstream (code review B).** The gateway queue releases a session's share when it hands a hook off, so it does not bound what a stalled session's own queue holds. Today's true bound is only this: the actor never awaits inside `Actor::handle`, and `Command::Hook` carries a payload-free `HookKind` (pinned by a const assert on its size). The real per-session bound (the gateway quota counted until the hook is APPLIED, or lag = delivered - applied past a cap marking the session unhealthy) is card 3d's.

Test: `a_hook_is_applied_in_arrival_order_with_the_commands_around_it` (a hooks-first order answers `HandedOff` where this answers `Queued`).

Only `Stop` has an effect in this card (the turn ends, the queue drains); every other kind is counted so the barrier covers it. The consumer card gives them their effects.

### 2. The applied-up-to barrier (B1; ruling 1)

A hook's number is taken and the hook queued under one lock, so hooks are applied in numbered order and the actor's applied count is the number of the last one applied. The number is per ACTOR, not per session id: `deliver_hook` returns a `HookTicket` (registration token + number), and a ticket of an earlier incarnation of the id answers `Gone` on a later one, so a same-id restart can never answer `Applied` for the wrong session. The count is published in the Snapshot together with the state the hook changed. `SessionHandle::hooks_applied_through(ticket, timeout)` answers:

- `Applied`: the count reached `seq`; the consumer may attribute.
- `TimedOut`: the actor had not applied it in time. The consumer must skip or defer the attribution and log it; it never proceeds on stale state.
- `Gone`: the session ended first. There is no state to attribute against.

The reference has no barrier because it applies hooks synchronously; the barrier exists because the Rust ingress is asynchronous (48987a1d).

### 3. The exit row is awaited and settles either way (B2; ruling 3)

`SessionRecorder::record_exit` returns a future. The actor publishes `alive:false` and `ExitRow::Pending` at once (so MCP reachability flips immediately), refuses the commands still queued (so no caller waits on the store), then awaits the row bounded by `SessionConfig::record_timeout`, and publishes `Committed` or `Failed`. A subscriber that notifies (fleet fan-out, session-changed) acts on `is_settled()`.

A failed or timed-out write settles as `Failed` and still fans out. Reference: the pty host broadcasts the `exit` control message to its viewers (`pty/host.ts` 7539) before `events.onExit` writes the row (7553, `sessions.onPtyExit` -> `db.setProcessState`, `index.ts` 671), so a throwing row write never withholds the exit from viewers. It is not harmless in TS, though: the throw propagates unguarded through `onPtyExit`, `index.ts` 679 and `pty/host.ts` 7553 (codex 8404) to `process.on("uncaughtException")` (`crashlog.ts` 241-247), which writes a crash log and calls `process.exit(1)`, taking the fleet down with no supervisor relaunch. Rust deliberately settles `Failed` and keeps the daemon running (card `9fdc5868`, Lead decision gen 542; `docs/cutover-notes.md`, the recorder bullet). Matching that means the failure state must reach subscribers, not leave them waiting. The panic path in the registry takes the same route, through the same `settle_row` (the write runs in its own task, so a recorder that panics settles the row as `Failed` and keeps the exit code, and a write that outlives the bound is aborted).

**One rule for the id (code review A): an id is held until its exit row settles, on both paths.** The registry entry of an ended session stays until the row has settled (the panic path awaits the bounded write before it forgets the entry; the tree kill stays un-awaited on a blocking thread). While it is pending, `start`/`adopt` of that id return `StartError::ExitPending`, a transient refusal that is NOT `Duplicate` ("already has a live actor"); `len()` counts only running actors. **3b (resume, the B4 claim and the per-project worker cap) must treat `ExitPending` as transient: wait and retry, never count it as a live worker and never refuse a resume for "task already has a live worker" because of it.** The panic path holds the recorder directly rather than through the registry, so a registry that is gone cannot leave the row pending for ever.

**A failed kill is an error (code review C).** `stop` and `kill_tree` answer `Err(StopFailed)` when the kill panicked on its blocking thread (the session may still be running); only a closed queue or a tree that is gone/dead is the "already exited" answer.

### 4. `kill_tree` signals only what the registry captured (B5; ruling 4)

The handle holds a `Weak<ProcessTree>`, the tree the registry captured at spawn. `kill_tree` upgrades it, signals through `ProcessTree::kill` on a blocking thread, and answers `None` for a tree that is gone or already dead. There is no lookup by session id, name, port or pid. The graceful stop stays an ordered command.

### 5. The drain block and its deadline are in the Snapshot (B6)

`Snapshot::drain_block` is TS `getDrainBlock`; `drain_block_until_ms` is the instant a timed block (`HumanSubmit`; `RetryWait` at the earliest give-up deadline; `ContextExhausted` while an exhaustion-exempt composer entry waits out its own give-up hold) stops being current without an event, so a reader at or after it asks the actor.

### 6. One answer per handle call for a gone session (B7)

Every call answers a gone session as an exited actor would (TS: a silent no-op): `enqueue` -> `Dropped(SessionDead)`, `turn_completed`/`drain`/`mark_ready`/`hold` -> `Ok(())`, `drain_block` -> `Ok(None)`, `stop` -> `Ok(None)`. The one caller that must see "gone" is the attribution consumer, through `HookBarrier::Gone`; `deliver_hook` answers `None`. No other caller is known to need it.

### 7. The lone-surrogate hook payload: already decided and built (48987a1d), verified here

The plan read E2's note as an open decision. It was not: the gateway reads every JSON body through `loom_contract::js_json`, which rewrites an unpaired surrogate escape to U+FFFD before `serde_json` sees it (docs/cutover-notes.md, "Hook ingress queue"/request bodies, recorded deviation 1: a Rust `String` cannot hold a lone surrogate, the reference keeps the code unit). Lossy accept, never refuse, because a refused hook is a lost hook.

Ruling 5 holds already: the rewrite is a single pass over a body capped at 1 MiB (`BODY_LIMIT`, applied before the parse), it only looks inside strings so an escaped backslash does not start an escape (`"\\ud800"` stays literal), and a valid pair is kept. `js_json::tests` pins pairs, lone highs and lows, the escaped backslash and three backslashes. New here: `a_hook_whose_payload_holds_a_lone_surrogate_escape_is_accepted_and_handed_on` pins it at the hook route.

## Do not

- Never await inside `Actor::handle`, and never put a payload in `HookKind`, until a real per-session hook bound exists (card 3d).
- Do not release an id before its exit row has settled, and do not report `ExitPending` as `Duplicate`.
- Do not read a failed kill as "already exited".
- Do not give a hook its own channel beside the command queue without a shared arrival order.
- Do not take a permit for a hook, or return `None` from `deliver_hook` for want of room.
- Do not proceed on `TimedOut` or `Gone`.
- Do not notify on `Pending`.
- Do not signal a pid the registry did not capture at spawn.
- Do not keep a clone of a session's `ProcessTree` on a runtime thread: `supervise` moves it into `release`, so the blocking thread holds the last reference (the tree's drop can block, child.rs:101-104).

## Carried to 3b (card f6235db9): the recorder must be abort-safe

`settle_row` bounds the recorder with a timeout and drops (aborts) its future on expiry. That cancels only the recorder FUTURE: a store recorder that hands its write to a DB thread can still commit AFTER the timeout settled the row as `Failed` and the id was forgotten, so a late `Exited` row could overwrite the row of a new incarnation of the same id. 3b's store recorder must be abort-safe, or order the new incarnation's start row after the prior exit row has settled. TS cannot interleave here (host.ts 7553 to index.ts 671 `onPtyExit` is synchronous).
