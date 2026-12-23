# dfc50ed2 — MCP handshake requests skip the per-request tool-surface build

Every first-party MCP router builds a fresh `McpServer` per HTTP request (stateless, deliberate). A build
registers the whole tool surface and costs roughly 20-28 ms for a manager/platform router, ~6 ms for the
tasks router and ~2 ms for a worker (measured in-process on built dist; the cost is zod schema
construction, not the SDK's `registerTool`). A request that cannot read the surface does not need it.

`mcp/handshake-fast-path.ts` is the single place that decides this. A body takes the fast path only when it
is ONE JSON object whose method is exactly `initialize`, `ping`, or starts with `notifications/`. The bare
server declares `tools: {listChanged: true}` so `initialize` answers byte-identically to a full build (the
SDK otherwise only advertises `tools` once a tool is registered).

## Do not

- Do not widen the whitelist to `tools/list` or `tools/call`; they read the surface.
- Do not treat a batch array, a missing/unknown method or a non-object body as surface-free; they take the
  full build.
- Do not keep a per-router copy of the predicate or the bare-server builder; every `handle()` calls
  `serverForRequest`.
- Do not cache a built surface instead. Registration reads mutable per-session state (session-row
  connections/vaultWrite, companion grants and membership, deployCommand config, mail grants); a key that
  misses any input shows a tool that should be hidden, a trust-boundary bug.
- Do not move the session/role resolution in `handle()` after the build decision; an unknown session is
  still refused (404) before either path builds anything.
