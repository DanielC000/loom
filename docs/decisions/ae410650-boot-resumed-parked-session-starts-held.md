# ae410650: a session started over a parked row holds its queue from its first instant

## Narrative

A rate-limit-parked session keeps its durable park (`rate_limited_until`, deadline) across a daemon restart, but `resumeFleetOnBoot` resumes it with a fresh `Live` whose in-memory `rateLimited` flag is `false`. The drain gate (`enqueueStdin`'s immediate submit, `drainPending`, the reconcile pass) therefore stayed open, and any message arriving before the watcher lifted the park (the durable redrive from `recoverUndeliveredMessagesOnBoot`, a `worker_message`, human composer input, a companion inbound) was submitted straight into the capped account: a wasted turn and a loop-breaker count.

Fix: `PtyHostEvents.isRateLimitParkedAtStart` is asked once at the top of a claude `spawn()` (after the codex dispatch, before anything is launched), and its answer seeds `live.rateLimited` in the Live literal. `index.ts` answers `db.getSession(id)?.rateLimitedUntil != null`, past or future, like the Rust port (`743b1d7c`). The flag is then lifted by the existing paths only (`resumeAfterRateLimit`: the watcher and the two human clear routes), consistent with `sha:6198ae6a`.

## Decisions

1. **A failed row read refuses the spawn** (the hook throws, `resumeOne` fails, the session lands in boot's `failed` list). A hold taken on a guess could strand the session; an unheld start can spend. The read is at the top of `spawn()`, so a throw leaks no pty.
2. **No post-start re-check (unlike Rust).** `spawn()` is synchronous: the row read, the Live construction and `this.live.set` have no await between them, and the clear routes run on the same event loop. A clear before the read leaves a clean row (unheld); a clear after `live.set` finds the Live and lifts it through `resumeAfterRateLimit`. Rust needed the re-check because its start has real await points.
3. **Only `rate_limited_until` holds**, not a deadline or a bail marker alone. A bailed row starts unheld (equals Rust's residual, rust-port card 1dc8bb2f).
4. **Other Live construction sites** are not routed through the hook: `spawnShell` and `seedCanned` build shell/canned entries with no session row (and `resumeAfterRateLimit` returns false for a shell); a codex spawn returns before this point and has no `rateLimited` flag or drain gate to seed. A held spawn that carries a `startupPrompt` double-delivers its kickoff on the lift (`78a16dc5` tolerates it); today that is reachable only through boot's forced-fresh resume of a parked legacy codex-pinned row in a codex-refused role.
5. **The hook is REQUIRED on `PtyHostEvents`** so a production wiring that drops it fails the build; the `.mjs` test doubles are untyped, so the call site stays tolerant of an absent hook.

## Do not

- Do not read the row after an await, or set the flag after `live.set` via a deferred step: that reopens the window between the read and the registration.
- Do not swallow a throwing read and start unheld, and do not hold on a guess.
- Do not clear `live.rateLimited` anywhere new; the lift is `resumeAfterRateLimit` only (`sha:6198ae6a`).
