# 92cb981d — `worker_message` `intent:"fyi"` skips the pending-direction guards, and a refused `done` is held and re-filed

Context: the done-report pending-direction guard (`SessionService.workerReport`) refused `done` on ANY unresolved queued manager message, and `park_me`'s `queued-direction` refusal (`parkRefusal`) did the same. A purely informational note therefore blocked a finished worker, and the refused report was not held (it was only persisted on `worker_report_rejected`), nor was the manager told.

## What it does

- **`worker_message` `intent: "directive" | "fyi"`** (optional; absent = directive = today's behaviour byte-for-byte). `fyi` frames the text `[loom:from-manager:fyi]` and stamps `fyi:true` on the durable `session_message_queued` row. `worker_redirect` has no such param and is never FYI.
- **The done-guard and `parkRefusal` skip rows with `detail.fyi === true`.** `parkRefusal` also excludes the FYI entries from the live-queue count (`PtyHost.pendingAgentCountExcluding`, keyed by `logicalId`).
- **`fyi` is NOT the drain `kind`.** `QueuedMessage.kind` (`"warning"`/`"agent"`) governs coalescing; an FYI is still `kind:"agent"` and drains as a turn like any agent message (consecutive same-sender messages may coalesce). Two axes; never merge them. `intent:"fyi"` with a `resendOf` that does not resolve to an FYI root is refused (a shared logicalId would otherwise exempt the directive).
- **A refused `done` is held on the same `worker_report_rejected` event** (`held:true`; no second store). The manager gets a one-line `[loom:report-held]` notice, only on the first hold of an episode.
- **`tryFileHeldReport`** runs at the worker's idle edge and re-files the held done through `workerReport` (so uncommitted-files, no-changes and the codex auto-commit — still strictly LAST — all run again) when: a turn started after the hold; no unconsumed non-FYI manager direction remains (durable rows and live queue); no later `worker_report` of any status exists.

## Choices

- **Auto-file only when nothing moved (manager ruling M1).** The held event stamps the branch tip and clean-tree state (`heldTip`, `heldTipOk`, `heldClean`). The tip is read with `resolveBranchTipChecked`, fail-closed: the replay files ONLY when both tip reads succeeded and are equal, and the tree was clean at the hold AND is clean now — a failed or missing-ref read (either side) or a hold taken on a dirty tree skips. Consequence: a codex worker (whose tree is always dirty at the hold, since the auto-commit runs on done) never auto-files; the refusal text says auto-filing applies only when the tree was clean at the hold. A filed replay sends the worker a `[loom:report-held]` one-liner. At the idle edge the replay re-probes; a moved tip or a dirty tree resolves the hold as `skipped` (never filed) and sends one line to the worker AND one to the manager. The refusal text tells the worker the done is HELD and exactly when it will (not) file. This closes partial rework, codex auto-commit of half-done work, and noChanges auto-retire after a directive turn.
- **A `worker_redirect` after the hold skips the replay** (a redirect is the hold/stop tool by contract, and a pure-chat ack leaves tip and tree unchanged, so rule M1 alone would file it).
- **A directive retired UNDELIVERED skips the replay.** A daemon restart retires a stopped worker's queued rows with `reason:"recipient-gone-or-superseded"` (service.ts `redriveQueuedMessage`), so the done-guard then sees nothing queued; the replay skips when ANY directive named on the hold, or any non-FYI manager-sent queued row stamped after the hold, carries a delivered marker with a `reason` (none may carry one).
- **A refused replay is loud (M2):** the refusal text goes to the worker, a one-liner to the manager, and the report reminder is re-armed. A replay (`heldReplay`) never clears the reminder (a filed one clears it afterwards), and the worker's own `worker_report` is refused while a replay is in flight.
- **"Amend"** = any later `worker_report` from the same worker session (any status) supersedes the held done; it is never filed.
- **Stop / recycle:** the held report is bound to the worker SESSION id. A recycled successor never inherits it (it stays readable via `worker_report_get`); the successor must report for itself. A stopped worker files nothing; on resume of the SAME session it files at its first idle edge if still un-amended.
- **Daemon restart:** held state is derived from durable events (the `held:true` rejection plus the absence of a later `worker_report`/`worker_report_held_resolved`), so it survives a restart. The idle-edge trigger is in-memory only, which is fine: it re-fires at the next idle edge.
- **Claim-first:** a `worker_report_held_resolved{outcome:"filing"}` marker is written BEFORE the replay, then `filed`/`refused` after. A crash in between drops the held report rather than risk a double file. A replay (`heldReplay`) is never re-held.
- The re-filed summary is prefixed `[held report, auto-filed after your direction drained]`. A moved tip is never filed (see M1 above), so the held summary cannot go stale against new commits.

## Do not

- Do not exempt anything from the guards except a message the manager explicitly marked FYI; every unmarked message keeps blocking `done` and `park_me`.
- Do not give `worker_redirect` (or any non-`worker_message` sender) an FYI mode.
- Do not conflate `fyi` with the drain `kind`, and do not drop `fyi` on a re-mint, redrive or recycle carry (`handleGiveUpExhausted`, `carryPendingToSuccessor` read it back from the row).
- Do not auto-file a held report into a recycled successor's card, or when any later `worker_report` exists.
- Do not move the codex auto-commit earlier than the pending-direction refusal; the replay goes back through the same path.
- Do not file a held report before a turn has started after the hold: the worker must have had the direction in context.
- Do not auto-file a held report when the tip moved, the tree is dirty, a redirect arrived, or a named directive was retired undelivered; resolve it `skipped` and tell both parties.
- Do not let a held-report replay clear the report reminder, or fail silently: a refused replay must reach the worker and the manager.

Tests: `packages/daemon/test/worker-report-fyi-and-held.mjs` (with `worker-report-pending-guard.mjs` pinning the unchanged no-FYI behaviour).
