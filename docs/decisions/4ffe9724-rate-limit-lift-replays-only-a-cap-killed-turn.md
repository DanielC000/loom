# 4ffe9724 — the rate-limit lift replays `lastPrompt` only when the cap actually KILLED a turn

`resumeAfterRateLimit` used to replay `live.lastPrompt` whenever the session was not busy. That is right for a turn the cap killed, and wrong for a session that was only HELD: the `worker_spawn` usage-cap deferral (`198fcd14`) parks a manager whose last turn finished normally, so the lift re-ran a completed manager turn (spend, duplicate work).

## What sets the hold, and what each means

- StopFailure `rate_limit` (`host.ts`, the Stop-hook park): the turn died on the cap. Sets `rateLimited` AND `rateLimitKilledTurn`. The lift replays.
- Weekly-text sentinel (`b16320bc`): the cap swallowed the turn behind a clean Stop. Same pair of flags; the lift replays.
- `holdForRateLimit` (the deferral): kills no turn. Sets `rateLimited` only.
- The spawn seed (`isRateLimitParkedAtStart`, `ae410650`): a fresh `Live` knows nothing about why the durable park exists. `rateLimited` only.

`resumeAfterRateLimit` reads then clears `rateLimitKilledTurn` where it clears `rateLimited`. With no killed turn and a non-null `lastPrompt` it replays nothing and calls `drainPending`, so whatever queued during the hold is delivered. `kickoffOwnsDelivery` (`198fcd14`) is checked first and is unchanged.

## The auto-wake

The deferral park promises the manager an auto-wake on the lift, and until now the wake WAS the `lastPrompt` replay. With no replay, an empty-queue lift would leave the manager idle forever. So a no-kill lift with `lastPrompt` set, an idle pty, nothing in `pending` and no restart-carried stash enqueues ONE fixed warning-kind note (`RATE_LIMIT_LIFTED_WAKE_NOTE`, never interpolated). A non-empty queue is the wake: it drains and no note is added. Boot-resumed sessions (`lastPrompt` null) already get `RATE_LIMIT_NO_REPLAY_NOTE`; the two notes differ only in wording (that one says the daemon restarted), so every lift wakes the session exactly once or drains its queue.

## Decisions

- The flag is sticky across a stacked hold: a deferral on top of a StopFailure park does not clear it.
- The flag is not persisted across a daemon restart. After a restart the new `Live` has `lastPrompt` null, so there is nothing to replay anyway.
- A boot-resumed session (`lastPrompt` null) still gets the fixed continuation note, including after a deferral park. The durable park cannot say which cause stamped it; one harmless note after the cap has passed is accepted. Out of scope here.

## Do not

- Do not set `rateLimitKilledTurn` from `holdForRateLimit` or the spawn seed, and do not clear it there: the former would re-run completed turns, the latter would drop a killed turn's replay when a deferral stacks on it.
- Do not replay `lastPrompt` on a lift without checking the flag. The `rate-limit-lift-completed-turn-no-replay.mjs` test pins both directions.
- Do not let a no-kill lift with an empty queue end silently: the wake note is the auto-wake the park promised.
- Do not persist the flag across a restart without a new reason: `lastPrompt` does not survive one.
