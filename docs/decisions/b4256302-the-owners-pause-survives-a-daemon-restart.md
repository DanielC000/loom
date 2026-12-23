# b4256302 — the owner's pause survives a daemon restart

## Why

The pause was held in memory only (sha:5d398a7b), on the reasoning that after a restart nothing is spawning yet. Boot now resumes the fleet by itself, the tickers then resume more, and `daemon_restart` is an agent call. Reproduced: after a restart, a standing pause was gone, running, parked and crashed workers came back, a due schedule fired and `worker_spawn` was allowed.

## Decision

- **Stored** in `app_meta` key `orchestration-pause-v1`: `{v:1, pauses:[{scope:"global",since}|{scope:"lineage",since,ids,chain}]}`, in the order the pauses were made. No key means no pause. `since` is when the owner paused, never the boot.
- **Loaded** in the `SessionService` constructor, so no resume path on the service can run first. Stored lineages are unioned with the current recycle links, never narrowed. A value that cannot be read, parsed or recognised means a global pause marked unreadable; the raw value is kept under a second key and the ordinary global Resume clears it.
- **Failed read at boot.** Nothing is written until the value has been read. It is read again before the first write: readable, its manager pauses stand again and the caller is told (its global entry only dates a pause still standing, it never brings a lifted one back); still unreadable, a lift counts in memory only and warns that the pause may come back, and a global lift also says that manager pauses may be stored that are not in force now.
- **Unsaved until written.** A failed read, and the late read after it, count as unsaved until a write succeeds, so status and the pill say so and the next Pause writes or warns. The global pause made for the failed read keeps its mark ("the stored pause could not be read") through a late read and a restart, until the owner acts on the global pause: a lift ends it, an explicit global Pause makes it an ordinary one dated now. A late read that holds a stored global pause makes it that one. A note about a pause a late read restored is worded when it is returned, from what stands then.
- **Overlaps merge.** Two standing pauses never share a session. A pause, or a stored lineage at load, that meets a covered id is merged into it, so lifting any covered id lifts the whole lineage and no listed pause covers nothing. The merged pause keeps the oldest date.
- **Written** memory first. A failed write never lifts the brake and is returned to the caller. A successor's row and its place in a standing pause are one transaction. A write made inside a transaction is trusted only once read back, so a rollback leaves the state marked unsaved.
- **Kill-all** stops and bars everyone, then writes. A crash between the bar and the write loses the pause but not the bars.
- **Deletes.** A lineage pause is dropped only when no covered session has a row left, in the deleting transaction. One surviving row, archived or not, keeps it.
- **Boot.** Managers, the Platform Lead, companion and plain sessions resume. No worker of a paused fleet starts, whatever it was doing. A held worker is unarchived, marked by a `worker_held_by_pause` event, and its queued input is made durable.
- **Lift.** Nothing restarts. Each affected manager gets one durable notice naming the held workers; the notice and its marker are written together.
- **A held worker stays down after the lift** until someone resumes it explicitly (manager `worker_resume`, the companion's `session_resume`, the owner). The crash watchdog skips it, its due wake stays stored and fires once after that resume, and a webhook (answered 503, `6e1cfac5`), event trigger or poll job is refused. For a worker that is not held, 4bd01bb0 is unchanged: a deferred wake fires after the lift.
- **Two questions, two checks.** *May something automatic start it?* (`isWorkerPauseStartBlocked`: crash watchdog, pending wake, webhook, event-trigger and poll targets) is no until an explicit resume, a stop or a recycle. A done card does not end it. *Is it listed and protected as held?* (`isWorkerPauseHeld`: lists, status, cleanup protection, the lift and adoption notices) also ends when its card is done; reopening the card restores it.
- **A respawn on the same card replaces the held worker.** Once the new worker has started, the old one is on no held list, has no reason text and no lift notice, and its pending wakes are cancelled (`worker_pause_hold_replaced`). It stays blocked from automatic starts.
- **A held worker that cannot be resumed any more** (worktree or transcript gone) has its due wake dropped with `wake_dropped`, but only after 5 checks in a row found it so; one good check resets the count, which is in memory. The count is per session, so a session with several due wakes reaches 5 in fewer ticks. Until then the wake is deferred. A worktree away for a moment must not lose the wake.
- **How to lift, as printed.** Global: Resume in the web app. A manager pause: the REST call that set it, which needs the daemon's own secret. No printed text names the secret or where it is, since agents can read `loom status` and the boot log.
- **Adoption** moves held workers with live and parked ones, and names them in the notice and the audit event.
- **Wake targets.** Webhooks, event triggers and poll jobs no longer resume a stopped worker under a pause.

An older daemon ignores the key. A later upgrade brings that old pause back, shown with its age.

## Named gaps

- A worker's first prompt is held in memory only, so one that had not landed is lost on any restart, paused or not. The lift notice names held workers that never completed a turn; `worker_resume` refuses one with no transcript, and its default text for one with no completed turn says the instructions may be missing.
- A held worker whose card is done is in no held list, so nothing names it, yet automatic paths still leave it down. A recycle or adoption of its manager does not move it.
- A wake refused by a pause is handled like a failed resume: a poll job backs off and keeps its cursor, a webhook delivery is refused before it is accepted (`6e1cfac5`), and an event trigger's matched events are dropped (its watermark advances before the fire). Triggers and polls skip their whole tick under a global pause, so for them this is the per-manager pause only.

## Do not

- Do not archive a held worker, or leave it archived: `worker_list` hides it and its queued direction is retired.
- Do not resume a held worker on a lift.
- Do not let an automatic path (crash watchdog, wake, webhook, event trigger, poll job) start a held worker after the lift.
- Do not decide an automatic start with the list check: a done card would release a held worker.
- Do not let the end of a listing (a done card, a respawn) open an automatic start.
- Do not decide whether a resume ends a hold with a check a retirement or a successor masks: either can be lifted afterwards, and the hold would count again. Ask `hasOpenPauseHold`.
- Do not count the state as saved after a failed read until a write has succeeded.
- Do not print the daemon's secret, its file name or its place in a status line or a log.
- Do not let two standing pauses share a session.
- Do not overwrite a stored value that has not been read.
- Do not let a failed pause write lift or skip the in-memory pause.
- Do not write the pause before the kill-all has stopped and barred the workers.
- Do not replace a stored lineage with what the recycle links say now.
- Do not treat an unreadable stored value as "not paused".
- Do not drop a lineage pause while any covered session still has a row.
