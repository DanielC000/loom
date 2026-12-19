# 3a21b728 — a human can recycle a context-exhausted manager or Platform Lead from the session page

Before this, only a Companion had a human recycle route. A context-exhausted manager or Platform Lead cannot
call `recycle_me` (it cannot take another turn), so nothing could recover it.

`POST /api/sessions/:id/recycle` (gateway/server.ts) is human-only loopback REST. It reuses `recycleManager` /
`recyclePlatformLead` unchanged, so the ownership-transfer retry-and-halt (`f1969787`), the barred-project
refusal (`4b2e0146`) and the halted-successor guard (`8d8a3647`) all still apply. A halt comes back as
`halted:true` + `failedSteps` in a 200 and the web confirm shows it.

The human writes no summary, so the successor is seeded with a FIXED note (`humanRecycleHandoff`) that states
no session state and tells it to re-orient from its resume doc and the board and to record that the resume doc
may be stale.

## Do not

- Do not add an MCP tool for this. It is a human action; an injection-exposed session must never recycle itself or a peer.
- Do not recycle on anything but `contextExhaustedAt != null` (the durable predicate `recycleCompanion` uses), and do not drop the not-live and already-superseded refusals.
- Do not derive or "helpfully" include session state in the handoff text. The exhausted session could not run `/loom-session-end`, so anything inferred would be invented.
- Do not offer a button for a worker (its manager recycles it with `worker_recycle`), a companion (its own route) or a plain session (no recycle primitive exists; the web readout points at the project's `Spawn +` control instead). Do not file a `recyclePlain` card to close that gap; the owner ruled it out.
