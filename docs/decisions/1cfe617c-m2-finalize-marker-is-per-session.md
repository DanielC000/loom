# 1cfe617c — the M2 finalize marker is per session, and a manager nudge that throws is logged, never swallowed

## What was wrong

`PtyHost.finalizingTurn` was one host-global boolean, raised by deliverHook's Stop branch (and the redirect-settle twin) around `setBusy(false)` → `drainPending`. `setBusy(worker,false)` synchronously runs `onBusy` → `SessionService.handleBusyEdge` → `notifyManagerOfIdleWorker` → `enqueueStdin(<parent manager>)`. For an IDLE manager that reaches the idle-submit / idle-drain M2 guard, which read the WORKER's flag and threw. Every call site was `try { … } catch { /* manager not live */ }`, so the `[loom:worker-idle]` (stranded / silent finish / broken-spawn / never-completed / parked-*) nudge vanished with no log line. A busy manager only queues and never reaches the guard, which hid it.

The same host-global read made `handlePasteLengthLoss` / `handlePasteTripwireGiveUp` (both run inside the window) throw out of `deliverHook` for an idle parent, skipping that worker's own `drainPending`.

## What changed

- `finalizingTurn` → `finalizingSessions: Set<string>`. Armed/cleared only by the Stop branch's own try/finally and `withFinalizingTurn` (redirect settle). The M2 guards test `finalizingSessions.has(<target session>)`. The window is fully synchronous, so the `finally` always clears it, including when a callback throws; there is no cross-tick state to leak at pty exit.
- Shape (a) over (b): deferring cross-session enqueues from `onBusy` would reorder every `notifyManagerOfIdleWorker` consumer and open a window in which the manager could take another turn before the nudge lands. An enqueue into a different idle session is not an interleave hazard; the tripwire's intent (an `await` leaked into ONE session's own lower-busy→drain window) is unchanged.
- The one place the window still legitimately enqueues into the FINALIZING session itself — the recipient half of the two paste-loss handlers — is deferred one macrotask (`nudgeRecipientOutsideFinalize`, gated on `pty.isFinalizingTurn`). Reachability was shown by the real handler in `pty-m2-per-session-finalize.mjs` (B).
- `give-up exhausted` deferral in `requeueGiveUpOrigin` (decision 08ac0e79 round 5) keys on the same per-session marker; behaviour for its own session is unchanged. It is now vestigial for the M2 hazard it was added for: `handleGiveUpExhausted` re-mints into the recipient with `giveUpHeldUntil` (held branch, never the M2-guarded idle path) and sends its park notice to a different session. Proven by removing the deferral and re-running the five give-up tests (all pass). Left in place; `08ac0e79`'s record carries inline corrections.
- `logManagerNudgeFailure` (`sessions/manager-nudge-failure.ts`) replaces the bare `catch { /* manager not live */ }` around `notifyManagerOfIdleWorker`'s and `notifyManagerOfExitedWorker`'s manager enqueues and `rate-limit-bail`'s. `enqueueStdin` returns `{delivered:false, reason:"session-dead"}` for a manager that is merely not live; it never throws for that, so a throw here is by definition unexpected. Best-effort is kept (log, continue, never rethrow). The line carries the session id and the error class; the message only for an `M1/M2 invariant violated` error (no session text).

## In-window callbacks audited (every enqueue into another session)

- `onBusy` → `notifyManagerOfIdleWorker`: enqueue into the parent manager — fixed by the per-session marker.
- `onPasteLengthLoss`, `onPasteTripwireGiveUp`: parent half fixed by the marker; recipient half (same session) deferred.
- `onRateLimited` → `bailRateLimitEpisode`: parent enqueue, swallowed — fixed by the marker, catch now logs.
- `onTurnCompleted`: `incrementTurnSeq`, `retireAssistantExhaustionNoticeOnRecovery` (DB dismiss of notices), `checkCompanionReplyHealth` (DB write + event) — no enqueue.
- `onContextStats`: `db.setContextCounters` — no enqueue. `onDeliver` callbacks (`resolveQueuedMessage`) — DB/event only.

## Do not

- Do not make the M2 guard read a host-global flag again — a cross-session enqueue from another session's finalize window (a worker's busy edge nudging an idle manager) is not a leak and must not throw.
- Do not set or clear the marker outside the Stop branch's try/finally or `withFinalizingTurn`; a marker that survives its window disables the tripwire for that session or throws spuriously.
- Do not put a bare `catch { /* manager not live */ }` back around a manager-bound `enqueueStdin` in a callback that runs inside a finalize window (the busy edge, the paste-loss handlers, the rate-limit bail): a not-live manager does not throw, so such a catch can only hide an invariant failure. About 15 other bare catches around manager enqueues exist on timers/REST paths outside any finalize window; they are not covered by this rule and are left for a follow-up.
- Do not defer the paste-loss recipient nudge unconditionally — only when the recipient is mid-finalize; every other caller stays synchronous.
- Do not log a nudge's text or an arbitrary error message from `logManagerNudgeFailure`; the class (and an invariant message) only.
