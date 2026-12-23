# 2fb82187 — each scheduled or triggered start reads the owner's pause again

## The gap

The scheduler, the event triggers and the polls read the global pause once per pass and then awaited one start after another. A pause or kill-all that arrived in between did not stop the later ones. A start's own pre-read, and a poll's fetch, are awaits the same way. Reproduced for all three.

## The rule

The global pause (`isGloballyPaused()`; a kill-all latches it) is read before each item, after a poll's fetch, and after a start's last await. What was not started stays due, as after a pass that was paused from the start. Nothing is dropped or fires twice.

## Decision

- **Before each item** the loop stops. Nothing is claimed, deferred, disabled or fetched for the rest.
- **After the last await of a start.** `startManagerWithPrefetch` and `startNewWithPrefetch` take `beforeStart`, called right before the synchronous start, also on the path with no pre-read. A ticker passes `assertStartNotPaused()`, which throws `SpawnHaltedError("pause")`. The owner's own starts pass nothing. The auditor starts are synchronous.
- **After a poll's fetch**, good, failed or thrown: the result is discarded. No baseline, cursor, failure count, error or event. The job fetches again after the resume.
- **Wakes** need no second check: from the read to `resume()` and the enqueue there is no await in production (`resolveWakeDeliveryTarget` and `resume` are synchronous). The turn itself may be delivered later, once the session's MCP client is seen; it belongs to the start that was already made, and holding it back would lose the claimed item.
- **A claim is undone by one compare-and-set statement**, only while the row still holds it and is enabled. A disable, a delete, a new cron, a re-seeded trigger watermark or a moved `next_poll_at` made meanwhile wins. Other edits survive, and the item starts later with them.
- **An event trigger is re-read right before its claim**, and the undo puts back what that read said. An owner who turns a trigger off and on during an earlier trigger's start re-seeds `lastSeq`; a row that is gone, disabled or has another `lastSeq` than listed is skipped for this pass, because its matches came from the old value. The scheduler re-reads its row there too.
- **A failed undo** is logged and the claim stands: a schedule or trigger counts as fired, so it is skipped once, never started twice. A poll job's cursor has not moved, so it only waits for its next slot.
- **A held start is no failure:** no backoff, no failure count, no failed event, no nudge. One log line per pass counts what was held back; for triggers, which have no due time, it counts those not evaluated.
- **No kill-count check**, unlike `35564f3c`. There a killed thing is dropped, so a resume must not revive it. Here the item stays due and would start on the next pass anyway.
- **A pause set and lifted inside one pass:** each item reads the live state. Seen while standing, the rest fire on the next pass. Set and lifted inside one await, the pass goes on: the owner lifted it and the items are due.

## Left as they are

- **Per-manager pauses.** None of the three reads them, except for a stopped worker target (`4bd01bb0`). So a trigger or poll can still wake, or give a turn to, a paused manager (also through the second-live-manager redirect), and a schedule can start a new manager for an agent whose manager is paused and stopped.
- **The usage-limit gate** is still read once per pass.
- **Webhooks** are refused at the ingress before anything is accepted, with `beforeStart` for a hold that arrives during a spawn's reads (`6e1cfac5`).

## Named limits

- Turning a trigger off and on during its **own** start, with no new event, leaves the row looking like the claim, so the undo can bring back old events.
- With two overlapping scheduler passes, where a start's pre-read outlasts a tick, a held schedule can lose its slot.
- A daemon restart during a pause still skips held-back schedules, as on main (`f9802e9f`).
- An event trigger's "no match" and "throttled" paths still advance the watermark from the row listed at the start of the pass, as on main; card `64cd1d23` takes that.

## Do not

- Do not claim an event trigger from the listed row.
- Do not add an `await` between `beforeStart()` and the start, or between a loop's pause read and its claim.
- Do not add a new pre-read to a prefetch wrapper after `beforeStart()`.
- Do not treat a held start as a failed one.
- Do not undo a claim with an unconditional write.
- Do not start, later in the same pass, an item whose undo failed.
- Do not make `resolveWakeDeliveryTarget` or `resume` asynchronous without reading the pause again after the last await.
- Do not advance a cursor or seed a baseline from a fetch that ended under a pause.

Test: `packages/daemon/test/pause-mid-pass.mjs`.
