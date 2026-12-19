# 3666fd82: MCP liveness is the session registry; the setup `session_spawn` starts an agent-driven session (P8-5 3c-5, trust boundary)

Scope: obligations O29 (the `/mcp*` liveness gate), O5 (the loom-setup `session_spawn`) and O30 (the features leg) of the 3c checkpoint. TS (this repo's reference copy, `packages/daemon/src`): the hook `gateway/server.ts:933-948`, `verifyMcpToken` and `isMcpReachable` `pty/host.ts:10147-10164`, `isAlive` `:16702`, `session_spawn` `mcp/setup.ts:1071-1099`, `spawnSessionAsPlatform` `sessions/service.ts:20944-20952`, `startManager` `:4686`, `resolveAgentSpawn` `:3972-4000`, `explicitRoleGrantCarryoverError` `profiles/validate.ts:295`. Code: `crates/loom/src/mcp_liveness.rs`, `mcp_tokens.rs` (`fixed_table`), `start.rs` (`StartParts.liveness`), `wiring.rs` (`Live.liveness`), `resume/fresh.rs` (`StartKind::ManagerByAgent`), `crates/loom-mcp/src/setup_tools/session_spawn.rs` and the `SessionSpawner` trait, `crates/loom-gateway/src/setup_mount/spawner.rs`. Evidence: `judge/runs/3666fd82/`.

## What was decided

- **The gate is `McpLiveness`: the registry's live process, or in test mode the judge's fixed table.** `SessionRegistry::is_reachable` is a live actor (`Slot::Live` and alive); a session still being spawned (`Slot::Starting`), in its exit window, ended, archived or unknown is not reachable. The fixed table (`slice-mcp-tokens.json`) is read through `mcp_tokens::fixed_table`, which returns `None` outside test mode, and the SAME table feeds the token check and the liveness check. This is the reference's `isMcpReachable` (`isAlive || (inTestMode() && testMcpTokens.has(id))`).
- **`authorize` is unchanged:** the token, then liveness, one `Denied::Unauthorized` for either, so a caller learns nothing about which half refused.
- **`session_spawn` is an AGENT-driven start.** The setup assistant's manager spawn reaches the session layer as `StartKind::ManagerByAgent`, which resolves with `GrantCheck::Enforce`; the human-REST route keeps `StartKind::Manager` (`HumanAuthorized`). A plain spawn is the existing `StartKind::Plain` (`Enforce`, forced plain).
- **The tool resolves, the daemon starts.** `session_spawn` resolves the project (full id or unambiguous prefix) and the agent (exact id of any project, else a prefix among the project's own agents), refuses an agent of another project, then asks the `SessionSpawner` trait, which `loom-gateway` implements over `SessionControl`. The role gate runs first and refuses everything but manager and plain.

## Verdicts on the TS records

| Record | Verdict |
|---|---|
| `280b1e44` every `/mcp*` route is authenticated by a per-session token AND liveness, role gates stay in each router | KEEP. The gate is one function in `loom_mcp::authorize`, called once by the guard; the tests refuse a stopped, starting, archived and unknown session with the same 401 as a bad token. The TS test-only registration (`registerTestMcpSession`) is the fixed table here, test mode only. |
| `e6a756ea` `session_spawn`'s project and agent accept an id prefix, and the agent-belongs-to-project check stays | KEEP. One `resolve_id_prefix`; the exact-id path ignores the project's scope, so the belongs-to check is its own refusal with a killing test. |
| `acd3c688` an explicit-role spawn must not carry profile grants onto another role; only the human-REST route vouches | KEEP. `ManagerByAgent` enforces it; a worker profile with a human-set grant is refused for a manager spawn by the setup assistant and allowed for the human route. |
| `e9ba867f` (Rust) only the human-REST route may mint `HumanAuthority` | KEEP, and the reason for the new kind: routing `session_spawn` through `StartKind::Manager` would have minted it for an agent. |
| `9d73e537` liveness is the registry's, `starting` counts as live | KEEP for `is_live_or_starting` (the boot and park paths); this gate uses `is_reachable` instead, as the reference's `isMcpReachable` does (a starting session has no live pty). |

## Do not

- Do not give `ManagerByAgent` or `Plain` a `GrantCheck` other than `Enforce`, and do not route an MCP tool through `StartKind::Manager`: only the human-REST route may vouch for the human.
- Do not serve `AlwaysReachable` from production wiring: it is for test fixtures only.
- Do not read the fixed table outside test mode, and do not let one path read it a second time: the token check and the liveness check share one table.
- Do not make the gate ask `is_live_or_starting`: it is true in the exit window and while a spawn is in flight.

## Named gaps and deviations

- **A fixed entry keeps a stopped id reachable in test mode** (TS parity). A judge scenario must never reuse a seeded id as a real run id.
- **`session_spawn` answers the reference's key set, not the full row** (lead ruling: least disclosure and parity for an agent-facing result). `session_spawn.rs` projects the `Session` to the 20 keys of the reference's in-memory object (the `const session: Session = {…}` literals in `startNew` and `startManager`, `sessions/service.ts` 4545-4570 and 4705-4729, returned as `{ ...session, processState: "live" }` at 4680 and 4798), plus `role` and `harness` when set, `scheduledSpawn` for a manager and `forcedPlain` for a plain start. The shape test pins the exact key set, and lineage, worktree, token-counter and rate-limit columns never reach the agent. **Possible follow-up for the Lead:** the REST start route (`POST /api/agents/:id/sessions`, `e9ba867f`) serializes the full ~45-key row (unset keys `null`); the reference route returns `startManager`'s in-memory object directly (`gateway/server.ts` 7143), so it has the same divergence (checked in the reference, not run). This card does not change the REST route.
- **Kickoff composition:** a manager start through `session_spawn` composes the current-plan block (`preReadCurrentPlanBlockForPlatformSpawn`; card `dc73ad7a`, manager only), as the REST start route does. `deployStaleness` (`resolveDeployStalenessAsync`) is still not read: card `5a43c478`.
- **A spawner failure is the text of the reference's throw** for the failures the Rust start reports (a second live manager, a barred project, a store fault); the store-fault wording is the Rust start's own ("the session could not be started: its record could not be read or written"), not SQLite's message.
- **Not mutant-tested:** the `Unavailable` text of `failure_text` and the `AgentNotFound` arm (a start of an agent already resolved cannot fail that way, so the arm is a defensive text).
- **The features leg proves the dependency graph, not the shipped binary's symbols.**
