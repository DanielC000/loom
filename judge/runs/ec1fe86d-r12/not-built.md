# ec1fe86d round 12: tests considered and not built, with the searches

Searched in this worktree on 2026-12-17 (reference copy `packages/daemon/src`, pin `313af381`). Every line number below was read in this worktree's copy.

## redelivery-parked-notice-suppression.mjs (TS card 085d9422): CARRIED, a route is probable and unbuilt
The earlier record (`ec1fe86d-r11/not-built.md`) says no flag makes the fake engine lose a text. That is true of a DROP flag, but it is not the whole search: the fake engine has `FAKE:HOLD_CONFIRM <ms>` (`judge/fixtures/fake-claude.mjs:6`, read at `:230`), which withholds a prompt's UserPromptSubmit hook, and the give-up hold and limits are env knobs.
- Pattern `FAKE:(DROP|SWALLOW|LOSE|IGNORE_TEXT|NO_LAND)` in `judge/fixtures`: 0 hits. Control, `FAKE:(SLEEP|MCP)` in the same folder: 4 hits.
- Give-up knobs read by the daemon (`grep -rhoE 'LOOM_GIVE_UP[A-Z_]*' packages/daemon/src packages/shared/src`): `LOOM_GIVE_UP_HOLD_MS`, `LOOM_GIVE_UP_REMINT_LIMIT`, `LOOM_GIVE_UP_REQUEUE_LIMIT`, `LOOM_GIVE_UP_HOLD_SCALE_*`, `LOOM_GIVE_UP_CONFIRM_SETTLE_*`, `LOOM_GIVE_UP_RECOVERY_ALARM_*`, `LOOM_GIVE_UP_TRANSCRIPT_READ_CAP_BYTES`; the same pattern over `judge/scenarios` and `judge/lib`: 0 hits, so no scenario sets one.
- The notice is live: built at `sessions/service.ts:13833`, its moot suppression logged at `:13774`, documented at `:13672`; `[loom:redelivery-parked]` in the gateway 0, in the MCP routers 5, in judge scenarios 0.
- Hypothesis, not tried: a line with `FAKE:HOLD_CONFIRM` longer than a small `LOOM_GIVE_UP_HOLD_MS` is re-minted with the same text each time, so it may exhaust `LOOM_GIVE_UP_REMINT_LIMIT` and park without any dropped text. The TS test is a unit test of `suppressMootParkNotice`, and its four moot reasons (a prior park of the same root, a newer directive, an already-confirmed message, an ambiguous join) each need their own state.
- Verdict: carried, NOT a no-route. First step next round: drive one parked chain with that hold and read the notice.

## merge-reuse-idle-nudge-purge.mjs (TS card 6119778b): carried, a route exists now, no lib change made this round (manager ruling)
The defect needs an idle-watcher tick inside one verdict-reusing `worker_merge_confirm` call.
- The earlier record says no git-shim mode is a delay-then-run. That is stale: `judge/fixtures/git-shim.mjs:8` has mode `release`, which logs the call to `calls.log`, waits until a release file exists (bounded by `holdMs`), then runs the real git unchanged. Control, the modes `sleep`, `drip`, `hold` and `log` in the same header (lines 2-7), which are the ones that never run the real git or run it at once.
- Verdict: carried; the first step is to arm `release` on the squash git call of a reused-verdict confirm, tick the idle watcher (`LOOM_IDLE_WATCH_INTERVAL_MS`) while it is held, then release.

## worker-run-gate-completion-nudge.mjs, TS L187: carried, not a no-route
Unchanged from `ec1fe86d-r11/not-built.md`: round 8's scenario pins one completion note naming the op and its verdict; an early note with the same wording and count is not told apart. Reading the worker's engine for the note at an anchored instant before the gate settles would cover it. Not attempted this round.

## human-submit race, TS L126 (the 2000-character regime): carried
Not attempted this round. The scenario `b1-pty-r13-human-race` types short text on both sides, so the long-body regime of the chunked write is not read.

## pty-route-coalesce.mjs, cases A to D: not built, no second route
A cross-route split needs an inbound turn on a second channel. `telegram` (case-insensitive): `judge/lib` 1 file (`teardown.mjs`), `judge/scenarios` 11 files. This round re-counted them but did not re-read each; `ec1fe86d-r11/not-built.md` records, from its own read, that none delivers an inbound turn on that channel, and that is the carried claim here. Case E is built here on the in-app route (`b1-pty-r14-route.mjs`).
