# A rate-limit park's give-up deadline is never before its own until + grace (card 36f014cb)

`RateLimitWatcher.tick` checks the give-up deadline BEFORE `rateLimitedUntil`, and `resume()` keeps the deadline while the resumed turn is busy (the "recovering" branch bails on a passed deadline). A deadline earlier than `until` therefore bails a park that should have resumed, or bails the very turn the resume started. A watcher-only guard cannot fix it: after the resume the deadline is already in the past while the turn is busy.

## Decision

`Db.armRateLimitDeadline(id, candidate, until, graceMs)` is the one writer of a NON-NULL `rate_limit_deadline` for a PARK. (Card bfdbe367 added a second writer with a distinct role: `Db.rebaseRateLimitDeadlineOnLateResume`, called only from the watcher's late-resume path, stores `max(existing, now + deadlineAfterResetMs)` and never shortens. The watcher now checks `until` before the deadline, so a first tick after until + grace resumes instead of bailing.) The stored deadline is `max(existing ?? candidate, until + graceMs)` (`clampRateLimitDeadline`, usage-limit.ts). `graceMs` is the resolved `rateLimit.deadlineAfterResetMs`.

- The first arm still wins for the candidate: a later candidate is NOT maxed in when a deadline exists, so a re-cap never pushes the give-up out by another `deadlineNoResetMs`.
- The deadline is only ever raised to `until + grace`; it is never shortened and never removed.
- Both park writers (`handleRateLimitedCap`, the spawn-blocked manager park in `SessionService`) pass the `until` they just stamped. `tsc` enforces the arity, and `usage-limit-spawn-wake.mjs` (4) pins the spawn-park writer's `until` behaviourally (an earlier armed deadline must be raised to its resume-at + grace).

Shapes closed: a config with `resetBufferMs` > `deadlineAfterResetMs` (or `defaultBackoffMs` > `deadlineNoResetMs`); a tripped loop-breaker backoff past the first cap's deadline (default config); a re-cap with a later reset against a kept earlier deadline (default config) and the same inversion on the spawn-park writer.

## Behaviour change, accepted

The hook-reset ("cooldown"-type) shape in `rate-limit-loop-breaker-e2e-replay.mjs` scenario 2 used to be ended by the watcher deadline at 2 caps (dfef375f round 3). That early bail WAS this inversion: it bailed a park before its own resume-at. The breaker's recap count now ends that shape, at the same 4 caps as the no-reset shape.

## Fail-closed for spend

A genuinely hung episode still bails: a resumed turn that stays busy past `until + grace` bails exactly as before, and the loop breaker's quick-recap bail is untouched.

Named residual: no absolute ceiling. A slow, non-quick re-cap loop that keeps pushing `until` later extends the deadline each time. Each `until` is bounded (the plausible-reset ceiling, `defaultBackoffMs`, the loop-breaker ceiling), and a legitimate weekly-cap wait can be days out, so a ceiling measured from the first cap would recreate this bail.

Named residual (card bfdbe367): a no-reset episode whose first-armed 6 h horizon passes during downtime now resumes with a fresh grace (a late resume re-bases the deadline) instead of bailing. Its termination then rests on the loop breaker or the slow re-cap residual above, not on the original horizon. "Late" means the remaining window is below one grace minus one watcher tick, so a resume that lags the reset by at most one tick stays untouched.

## Do not

- Do not write a non-null `rate_limit_deadline` anywhere but `armRateLimitDeadline` and `rebaseRateLimitDeadlineOnLateResume` (clears to NULL are separate and fine). The rebase is called only from the watcher's late-resume path and must never shorten.
- Do not max the candidate into an existing deadline.
- `session_rate_limited.detail.deadline` records the STORED (clamped) deadline, which `armRateLimitDeadline` returns.
- Do not drop the `until` floor to restore the early "watcher bails first" outcome.
