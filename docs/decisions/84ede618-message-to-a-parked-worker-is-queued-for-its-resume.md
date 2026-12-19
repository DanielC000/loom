# 84ede618 — a message to a PARKED worker is queued for its resume, never reported as dropped

## Context
A parked worker (`worker_parked`, card e6277d9c) has no pty. `PtyHost.enqueueStdin` has no live entry for it and answers `{delivered:false, reason:"session-dead", queued:false, deliveryState:"dropped"}`. A manager read that as "lost" for a message that was not lost.

## What was actually true (measured, hermetic repro on the pre-fix code)
`enqueueDurableMessage` persists a `session_message_queued` row on ANY `!delivered` result, including the dead-pty one. `resume()` (park wake, `worker_unpark`, `worker_resume`) ends the park epoch and calls `redriveUndeliveredMessagesForRecipient`, which re-enqueues the row. So delivery already worked, exactly once, in order, across a daemon restart. Only the RESULT lied. The Platform Lead's `session_message` was different: a not-live target with no live successor is BOARDED as a card, which the parked worker never reads on resume.

## Decision
- The pty host stays park-unaware. `enqueueDurableMessage` (the single funnel) rewrites a `session-dead` result for a parked worker to `{delivered:false, reason:"parked", queued:true, landsAt:"on-resume", deliveryState:"queued", wakeAt}`. `wakeAt` is the park's own timed wake, `null` for an untimed park.
- `worker_redirect` to a parked worker SUPERSEDES: the unresolved durable rows are resolved `superseded` immediately and `discarded` counts exactly them. No Esc is sent and `interrupting` is absent.
- The Platform Lead's `session_message` to a parked worker takes the durable path (`deliveryStatus:"queued"` plus the parked fields) instead of boarding.
- A STOPPED (not parked) worker keeps `session-dead`/`dropped`.

## Do not
- Do not add a second queue for parked workers; the durable `session_message_queued` rows plus the resume redrive are the queue.
- Do not teach the pty host about parks.
- Do not make a redirect to a parked worker interrupt or claim `interrupting:true`.
- Do not board a card for a parked worker's `session_message`.

Test: `packages/daemon/test/worker-park-message-queue.mjs`.

## Accepted limits
- During the few-second graceful stop of a worker being parked, a send still sees a live pty: it gets `held` (not `parked`) and still lands on resume; a redirect in that window still sends its Esc to the stopping pty.
- The boot scan does not nudge a sender to re-send a message whose recipient is parked: the row stays for the resume redrive. A stopped (not parked) worker's row is still retired by the boot scan, so its message is redriven only if the worker is resumed before a daemon restart.
- A settle nudge to a parked worker reads `queued`; the auto-cancel of settle wakes never deletes the park's own timed wake.
