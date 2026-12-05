# ec1fe86d round 11: tests considered and not built, with the no-route searches

Searched in this worktree on 2026-12-02: `packages/daemon/src` split into the gateway (`gateway/`), every MCP router and its tool results (`mcp/`), the event writers and watchers (`orchestration/`, `db.ts`, `sessions/`, `pty/`), plus `packages/shared/src/config.ts` and the env-knob list of both (131 distinct `LOOM_*` names read as `process.env.LOOM_X` or a quoted `"LOOM_X"`, with `grep -rhoE 'process\.env\.LOOM_[A-Z0-9_]+|"LOOM_[A-Z0-9_]+"' packages/daemon/src packages/shared/src`; that pattern misses reads through a bare `env.LOOM_X`, and the same two trees hold 198 distinct `LOOM_[A-Z0-9_]+` tokens in all, so the 131 is the pattern's scope, not the full knob list). Judge side: `judge/fixtures`, `judge/lib`, `judge/scenarios`. A zero count is only evidence next to a hit of the same pattern shape where the target is known present; each line names its control.

## merge-reuse-idle-nudge-purge.mjs (TS card 6119778b)
The defect needs the idle watcher tick to land inside one reused-verdict `worker_merge_confirm` call. No route holds or slows that call.
- Pattern `LOOM_[A-Z_]*(MERGE|CONFIRM)[A-Z_]*(HOLD|DELAY|PAUSE|SLEEP|STALL)` or `process.env.[A-Z_]*(MERGE|CONFIRM)[A-Z_]*(HOLD|DELAY)`: gateway 0, mcp 0, orchestration and db 0, idle-watcher 0, shared config 0, all of src 1 (`HUMAN_SUBMIT_CONFIRM_HOLD_MS`, the human-submit hold, unrelated to a merge confirm).
- The tick itself is reachable: `LOOM_IDLE_WATCH_INTERVAL_MS` is read at `packages/shared/src/config.ts:2333` (control, the knob the linked-fixes scenario uses). It is a period, not a placement: a confirm that reuses a verdict takes milliseconds and the judge cannot start a tick inside it.
- `judge/lib/git-shim.mjs` puts a git on the daemon's PATH that passes every call to the real git except an armed rule's call. Its `sleep` and `hold` modes (`fixtures/git-shim.mjs:2-3, 48`) hang the intercepted call for `holdMs` and then exit 0 WITHOUT running the real git, so they do not slow a git call and then let it finish: a squash they intercept would be skipped or killed, not merely delayed. The `log` mode runs the real git at full speed. No mode is a slow-then-run delay.
- Verdict: not built. The purge on an ordinary landing is already pinned by earlier rounds (see `b1-pty-round4.tsv`).

## pty-resume-readiness.mjs
Cases 4 to 8 need an engine that renders the resume-summary gate (`Resume from summary` / `Resume full session` / `Don't ask me again`).
- Pattern `Resume from summary|Resume full session|Don.t ask me again`: judge fixtures and lib 0, gateway and mcp 0, shared config 0; control `pty/host.ts` 10.
- The env knobs exist (`LOOM_RESUME_GATE_POLL_MS`, `LOOM_RESUME_GATE_MAX_POLLS`) but only size the daemon's own polling; nothing makes an engine draw the gate. The fake engine is judge-owned, so a seam could be added to it; that is a fixture change this round did not make.
- Verdict: not built, a named gap whose first step is a fake-engine gate screen.

## pty-route-coalesce.mjs
Cases A to D split queued companion messages by route, in-app against Telegram.
- Pattern `telegram` (case-insensitive) in `judge/lib`: 0 hits; the 74 hits in `judge/scenarios` are REST and configuration reads of the Telegram channel, a binding with channel telegram is made over REST in the companion scenarios, but no scenario delivers an inbound turn on it; gateway 46 (control, the routes exist), mcp 2, shared config 0. No Telegram Bot API is driven.
- Correction to the earlier record: the claim in `b1-pty-round4.tsv` that case E (a rate-limit park replays the killed turn with its route) lacks a seam is stale. `judge/scenarios/b1-rest-r4-ratelimit.mjs:21` posts a `StopFailure` hook with the session's own token. Case E on the in-app route looks reachable and is NOT built here.
- Verdict: A to D not built (no second route); E is an open gap, not a no-route.

## redelivery-parked-notice-suppression.mjs (TS card 085d9422)
The suppression sits at the park site of a message the engine never lands; a parked chain needs a delivery that gives up.
- Pattern `FAKE:(DROP|SWALLOW|LOSE|IGNORE_TEXT|NO_LAND)` in `judge/fixtures`: 0. The fake engine's flags are EXIT, FLOOD, HOLD_CONFIRM, IGNORE_INT, MCP, REPORT_AS, SLEEP and SPAWN_CHILD; none loses a text.
- The give-up knobs (`LOOM_GIVE_UP_HOLD_MS`, `LOOM_GIVE_UP_REQUEUE_LIMIT`, `LOOM_GIVE_UP_REMINT_LIMIT`, and others) only size the hold and the limits.
- The notice is live, not retired: built at `sessions/service.ts:13068`, suppression check at `:13000`; `mcp/orchestration.ts` 5 mentions (control).
- Verdict: not built; the first step is a fake-engine flag that drops the pasted text.

## worker-run-gate-completion-nudge.mjs, TS L187 (the row note in `b1-pty-round9.tsv` names it)
"No completion nudge while the op is still running". This is NOT a no-route case: the gate runs 14 s and the worker's prompts are readable throughout.
- What constrains it today: round 8's scenario asserts the worker gets exactly one `gate-done`/`gate-failed` note naming the op and the verdict, which a note sent at the pending answer would break by count or by wording (the verdict is unknown then).
- Not covered: an early note with the same wording and the same count. Reading the worker's engine for the note at an anchored instant before the gate settles would cover it.
- Verdict: not built here; a gap, not a rejection on routes.
