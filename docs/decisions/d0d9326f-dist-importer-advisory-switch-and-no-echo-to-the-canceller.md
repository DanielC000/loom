# d0d9326f — `orchestration.distImporterAdvisory` switch, and the cancel notice skips the session that issued the cancel

## Why

Managers cancelled the automatic dist-importer advisory by hand after every ungated landing (about 4-6 calls each), and the cancelled notice was then pushed back to the very manager who issued the `gate_cancel`, waking it again.

## Decision

- `orchestration.distImporterAdvisory: "auto" | "off"`, default `"auto"` (today's behaviour). `"off"` makes `kickDistImporterCheck` and `enqueueDistImporterCheck` return before anything is registered, queued, cut or re-fired for that project; both entry points are checked so a post-restart re-fire and a superseded re-run obey it too. `runDistImporterCheckLoop` also checks it before re-queuing a preempted run and before every follow-up drain, so switching a project to "off" while an advisory is running or preempted drops the folded landings instead of running them (the first version did not; fixed after review). An advisory already QUEUED in the semaphore when the project is switched to "off" is not withdrawn from the queue; it is admitted in turn, sees the switch at the top of its run (before any worktree cut), and settles as cancelled with `switchedOff:true` and NO nudge. The post-restart re-fire also checks "off" before pushing any of its own nudges.
- Trust tier: omitted from `agentOrchestrationOverride` (the agent validator rejects it), NOT on `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS` (the elevated Platform Lead may set and clear it). The advisory is never a gate and touches neither the interval counter nor `gateOwed` (`cee17efe`), so turning it off weakens no safety net a landing relies on; this is the `ungatedLandingCheckTimeoutMs` tier, not the `mergeGate` tier. No env/platform layer. Settings -> project -> Merge gate -> "Dist-importer advisory".
- `cancelGateOp` records `opId -> callerSessionId` for an advisory only AFTER the cancel took (a refused or missed cancel records nothing); `runOneDistImporterCheck` pushes the cancelled notice through `pushCancelNudge`, which skips it when the canceller is in the confirming manager's recycle lineage (`sameManagerLineage`, lineage root, so a recycled successor's own cancel is not echoed either). A recorded canceller also turns a cancel that lands after a preempt into a manual cancel (never re-queued). The settle event and the tombstone are recorded unchanged. A cancel by any OTHER session, or by the daemon, still notifies the confirming manager. The map entry lives only for the run (`runOneDistImporterCheck` wraps the body in a `finally`).

## Do not

- Do not put the key on `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS`: the card asks for Lead-settable.
- Do not skip the settle event or the pending-op tombstone for a self-cancel; only the notice is skipped.
- Do not skip the notice for a cancel by someone else, or by a restart pre-empt, a supersede or a preempt: those still tell (or deliberately do not tell, per `64ec5bef`) the manager as before.
- Do not let `"off"` suppress a landing's own gate or its landing check: it governs only the automatic advisory.
