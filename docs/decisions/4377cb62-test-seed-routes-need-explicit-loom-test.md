# 4377cb62 — test-only routes and the test /mcp credential seam need the explicit `LOOM_TEST=1` opt-in

`inTestMode()` (`db.ts`) is `LOOM_TEST === "1" || NODE_ENV === "test"`. `NODE_ENV=test` is ambient in ordinary
dev tooling, so a daemon that merely ran under it mounted `/internal/test/seed` (which can forge ledger rows)
and the sibling `/internal/test/*` routes. The loopback check still applied, but a route that forges audit
rows should need Loom's own opt-in.

## Caller classification (every `inTestMode()` caller, read)

| Caller | Effect under test mode | Verdict |
| --- | --- | --- |
| `db.ts` `assertProdDbOpenAllowed` | REFUSES to open the real prod DB | Tightens. Keep the `NODE_ENV` arm: narrowing would weaken it. |
| `pty/host.ts` `assertReapTargetIsOwnLiveDescendantUnderTest` | REFUSES kills of non-descendant pids | Tightens. Keep the `NODE_ENV` arm. |
| `gateway/server.ts` `/internal/test/*` mount (seed, sweep-dead-sessions, raw-config, mcp-session) | MOUNTS routes | Relaxes. Narrow. |
| `pty/host.ts` `registerTestMcpSession`, `verifyMcpToken`, `isMcpReachable` | MINTS and ACCEPTS a test `/mcp*` credential | Relaxes auth. Narrow. |

## Decision

Add `inTestSeedMode()` (`LOOM_TEST === "1"` only) and use it for every caller that mounts a route or relaxes a
check. `inTestMode()` stays as is for the callers that only tighten. No test set `NODE_ENV=test` to reach a
seed route (grep of `packages/`), and `test/_guard.mjs` sets `LOOM_TEST=1`.

## Do not

- Do not widen `inTestSeedMode()` to `NODE_ENV`, or gate a new `/internal/test/*` route or auth seam on
  `inTestMode()`.
- Do not narrow `inTestMode()` itself: its two callers refuse more under a marker, and the `NODE_ENV` arm is
  the wider net there.
