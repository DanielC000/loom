# 2cf9323b — once a rate-limit park is nulled, the lift is always attempted

`RateLimitWatcher.resume` and the two human clear routes (`POST /api/sessions/:id/rate-limit/clear`, `POST /api/usage/clear-hold`) null the durable park BEFORE calling `PtyHost.resumeAfterRateLimit`. Anything throwing between the two left `live.rateLimited` set in memory with no park row, no bailed marker and (after the next tick's `succeed()`) no deadline, so no automatic route could see or lift it. The watcher's tick catches and logs the throw, so the strand was silent. `rate-limit-watcher-per-session-isolation.mjs` S2 injected exactly this throw and only asserted on the other sessions.

## What changed

- Watcher: the config read, deadline rebase, breaker read and the usage-record verdict (`decideClaudeRateLimitClear`, the pure half of `clearClaudeRateLimitIfResolved`) run BEFORE the park is nulled. The lift is in a `finally` right after the null. The fs clear of the usage record runs after the lift and is try/caught.
- Per-session clear route: the DB nulls and `clearClaudeRateLimit()` sit in a `try`, the lift in its `finally`, gated on a `nulled` flag set right after `setRateLimitedUntil` succeeds (a throw on that first write leaves the park intact for the watcher, so it must not lift). A throw after the lift still runs the post-lift bookkeeping (resume stamp, the manager's cap-queue drain, the recovered event) and then returns the 500.
- Clear-hold cascade: per-row containment with the same `nulled` gate. A throwing row is counted and the cascade continues; a row that faulted after its lift still gets its bookkeeping and is counted in `resumed`. With any failure the route answers 500 `{error:"usage latch cleared; resuming failed for N of M session(s)", latchCleared:true, resumed, failed}` (the global latch WAS dropped, so the body never says `cleared:false`); with none it is the unchanged `{cleared:true, resumed}`.

The lift is still `resumeAfterRateLimit` only (sha:6198ae6a); nothing here clears `live.rateLimited` anywhere else, and a bail still never touches it.

## Do not

- Do not put throwable work between the park null and the lift, and do not move the lift out of its `finally`.
- Do not "fix" this by resuming first and nulling after: the park is still set while the replay re-arms busy, so a tick in between can resume twice.
- Do not let the cascade abort on one row: a retry of the cascade no longer lists an already-nulled row, so that row's hold would be unrecoverable by this route.
