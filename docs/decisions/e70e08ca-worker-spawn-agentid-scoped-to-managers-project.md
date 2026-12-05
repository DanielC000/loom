# e70e08ca — `worker_spawn`'s exact agentId match is scoped to the manager's own project

`resolveWorkerAgentRef` (`sessions/service.ts`) tried `db.getAgent(ref)` first, a global lookup, and no later
check compared the agent's project with the manager's. A manager holding another project's agent id could spawn
a worker in its own worktree under that foreign agent (its prompt, profile role flags, skills). The tool says the
agentId resolves "within your project", and MCP scoping is load-bearing: the project is derived server-side.

Fix: an exact-id hit whose `projectId` differs from the manager's is treated as no exact hit and falls through to
the in-project name, slug and prefix steps (the same shape as the taskId resolver), so a foreign id and a
nonexistent id take the identical path. If nothing in the manager's project matches, the refusal is the ordinary
"does not resolve" error; its "did you mean" hint is computed only from the manager's own project's agents, so
the foreign agent's name and id never appear. Name, slug and prefix steps are unchanged.

Caller audit: the only caller of `resolveWorkerAgentRef` is `SessionService.spawnWorker`. Recycle, resume, fork
and boot-reconcile read the session row and never reach it.

## Do not

- Do not restore a global `db.getAgent` match in this resolver, and do not add a "did you mean" or error text
  that names the foreign agent or its id.
- Do not widen this to the Platform Lead surface: its cross-project id lookups are cross-project by design.
