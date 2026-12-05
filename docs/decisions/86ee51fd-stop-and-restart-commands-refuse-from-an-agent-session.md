# 86ee51fd — stop/restart management commands refuse from an agent session on a real home

Follow-up to `dcc09144` (which guards daemon BOOT). An agent shell running `loom stop` or `pnpm daemon:stable:stop` POSTs `/internal/shutdown` to the LIVE daemon and takes every other session down.

## What refuses

`agentSessionStopRefusal` (`bin/lib/agent-session-home.mjs`) is a sibling export of `agentSessionOnRealHomeRefusal`: the same marker list, stamp, canonicaliser and human opt-in (`LOOM_ALLOW_REAL_HOME_IN_SESSION=1`), a stop-shaped message. It runs FIRST, before any pid-file read or network call, in `loom stop` (`stop()`, which `restart` and `update` also route through), explicitly at the top of `loom restart` and in `loom update` before its stop step (so no `npm i -g` runs either), and in `scripts/daemon-supervisor-stop.mjs` (`pnpm daemon:stable:stop`). Test: `packages/daemon/test/cli-stop-agent-session-refusal.mjs`.

## Paths read and found NOT to carry a marker

- The supervisor's exit-75 relaunch is an in-process loop in `scripts/daemon-supervisor.mjs`; it never calls the CLI or the stop script.
- `daemon_restart` (`orchestration/restart.ts`) exits the daemon process with 75; no `src/**` file invokes `bin/loom.mjs` or `daemon-supervisor-stop.mjs` (grep: only comments mention them).
- The OS service units run `loom start --no-open`, launched by the service manager, whose env carries no `LOOM_WORKTREE`/`LOOM_SCRATCH_DIR`/`LOOM_PROJECT_WORK_DIR`.
- The daemon-side `/internal/update` runs inside the daemon, not through the CLI `update()`.

## `/internal/shutdown` itself

Not refused. The route is loopback + bearer-authed and cannot identify its caller: an agent shell can read `gateway-loopback.key` and POST directly, so a server-side refusal would be unenforceable theatre and would also break the legitimate callers (`loom stop`, the e2e fixture teardown). The CLI-side refusal is the realistic layer; a deliberately hostile agent is outside this guard's threat model, same as for the boot refusal.

## Do not

- Do not add a second marker list or predicate for stop/restart; extend `agent-session-home.mjs`.
- Do not widen the opt-in beyond a human-set env var; no MCP tool or REST route may set it.
- Do not move the refusal below the pid-file read or the `/internal/shutdown` POST in `stop()` or the stop script.
