# 4b43a21c — the harness's cross-session messaging is locked down (send AND receive) for every Loom-spawned claude role

The claude harness has its own cross-session channel, outside every Loom route: `ListAgents` enumerates every live session on the host and `SendMessage` delivers into any of them. Measured from a worker (audit 2026-12 §3.1): a worker's `ListAgents` listed 30 peers across five Loom projects, managers and the Platform Lead included, and a `SendMessage` reaches them with no Loom routing, audit or scoping. A prompt-injected companion could therefore message the Lead.

## Decision

- **Scope keys on HOW a session was spawned, not on role alone** (fix round, owner ruling). `crossSessionLockdown(role, humanInteractive)` (`pty/host.ts`) is true for every role'd session AND for every role-less session except one a human started interactively. Loom itself spawns role-less sessions with nobody at the terminal and attacker-reachable input (webhook ingress, poll and event triggers, agent-minted `session_spawn role:"plain"` from the Platform Lead / setup / orchestration / companion lever); those are locked down. The earlier premise "plain (role-less) = the owner's own terminals" was false.
- **Send side.** `HARNESS_CROSS_SESSION_TOOLS` (`ListAgents`, `SendMessage`) is in `--disallowedTools`: appended LAST to `disallowedToolsForRole` for every role in `SESSION_ROLES` (manager, worker, platform, auditor, setup, workspace-auditor, run, assistant), and appended by `disallowedToolsForSpawn` for a role-less spawn that is not a human start.
- **Receive side.** `writeSessionSettings` writes `"crossSessionInbound": "refuse"` under the same predicate (`crossSessionLockdown(opts.role, opts.humanInteractive)`), so a session no longer accepts a harness message from another session.
- **Origin signal.** `sessions.human_interactive` (nullable INTEGER, no default, migrate-added, no index; Session field `humanInteractive`). `startNew(..., { humanInteractive: true })` is passed ONLY by the human REST start behind the UI "+New" (`gateway/server.ts`, both the `role:"plain"` and the default branch); every other caller writes false. `resume()` (both paths) re-reads the ROW; `forkSession` copies the source's value. Only an explicit `true` exempts: undefined, null and false are all locked down (fail closed). **The only thing that stands between an agent and that flag is the loopback secret (`gateway-loopback.key`) the human REST routes require** — a same-user, Bash-capable session can read that file and call the route, exactly as it can for every other human-only REST route; that is the pre-existing posture, named here as a residual (below), not a new boundary.
- **Legacy consequence (accepted, no backfill).** A pre-migration role-less row reads NULL and is therefore LOCKED on its next resume, including a plain session the owner started by hand before the migration. Backfilling NULL role-less rows to true was rejected: it would also exempt past trigger-, webhook- and agent-spawned plain rows, which cannot be told apart from human ones.
- Loom's own channels (`worker_message`, `peer_message`, `session_message`) are MCP tools and are unaffected.
- **Accepted cost:** a session can no longer resume its own Agent-tool subagent via `SendMessage` (the harness's own continue-an-agent route).

## Why this list's role scope differs from `HARNESS_SCHEDULING_TOOLS` (7a624213)

That list excludes `run` and `platform` for scheduling-specific reasons (no idle boundary to collide at / human-driven). The hazard here is cross-session REACH, which applies to every Loom-spawned session, the Platform Lead most of all as an inbound target. The two lists are intentionally NOT aligned.

## Measured (real spawn, 2026-12-22, claude 2.1.355, Windows)

In-process `PtyHost` with its own temp `LOOM_HOME` + reserved port (no daemon boot), real authenticated claude, sessions named by `-n`; only sessions the probe itself spawned were messaged (a plain sender, a plain receiver, a worker, a worker whose cwd carried a project `.claude/settings.json` with `crossSessionInbound: "accept"`). Argv of the worker: `--disallowedTools … Artifact Workflow ListAgents SendMessage -n … --strict-mcp-config`.

- Settings file as read by the CLI: worker `crossSessionInbound === "refuse"`, plain sender key ABSENT (polled at 15 ms before the file is unlinked at SessionStart).
- **Tool list.** The plain control loaded `SendMessage` via `ToolSearch select:SendMessage` and called `ListAgents`. The worker, asked to try both, reported `ListAgents` missing and `ToolSearch select:SendMessage` returned "No matching deferred tools found". (The transcript's `prompt_snapshot` row no longer carries a `tools` array on 2.1.355, so the self-report plus the deferred-tool search is the evidence, not a native tool dump.)
- **Inbound refusal honoured from the file Loom writes.** The plain sender's `SendMessage` to the plain receiver was accepted; to the worker it returned `success` at send time, then the harness's delivery notice said the message was refused ("isn't accepting cross-session messages"), and the worker's transcript never contained the ping text. The receiver's transcript did contain its ping.
- **Project settings cannot loosen it.** A project `.claude/settings.json` with `crossSessionInbound: "accept"` in the worker's cwd still refused (the binary text says a repo may only tighten).
- **`refuse` does NOT hide the session from `ListAgents`**: the worker's name appeared in the sender's `ListAgents` output; it just refuses delivery.
- **A parent's `--disallowedTools` reaches Agent-tool subagents.** The worker's subagent, asked for its tool names, had neither `SendMessage` nor `Artifact` (both disallowed on the parent); the plain session's subagent had both.

## Not verified (named, not assumed)

- Roles other than `worker` were not real-spawned; manager/platform/run/setup/auditor/workspace-auditor/assistant are covered by the argv/settings unit tests (`cross-session-lockdown.mjs`) only.
- A stricter USER or MANAGED-policy `crossSessionInbound` value overriding ours was not tested (that needs the real `~/.claude` or an org policy); only a project-level `accept` was.
- **Codex:** no per-tool disallow lever exists (`createCodexPty`), so nothing is done here. Codex is NOT free of an equivalent: the installed codex 0.153.4 binary ships its own multi-agent tools (`send_message`, `list_agents`, `send_input`, `spawn_agent`, `wait_agent`). Their reach (own threads only vs host-wide) was NOT measured; an open follow-up tracked on card 7e993344, not closed.
- **A user-level `crossSessionInbound: "accept"` against Loom's `--settings` `refuse`: NOT measured** (fix round N4). A real-spawn needs an authenticated claude inside a sandboxed config dir, i.e. a copy of the owner's OAuth credentials (a copied refresh token can rotate and invalidate the original), which was not done. The claude binary's own strings only show that the setting exists with `refuse`/`hold`/`accept` values; they say nothing about source precedence. Treat "Loom's `refuse` beats a user `accept`" as UNVERIFIED.
- **Test coverage of the origin predicate:** `cross-session-origin.mjs` (service-level: startNew/resume/fork/legacy-NULL, plus a migration run on a stripped pre-migration db file — NOT a copy of a real backup, which an agent session may not open), `cross-session-lockdown-createpty.mjs` (real `createPty` + fixture CLI: reads the real argv and the real `--settings` file, Windows-only), and `cross-session-lockdown.mjs` (pure builders + a source-text wiring check).

## Residual

The senders that remain are sessions a human started interactively (UI "+New" / human REST start) and sessions Loom did not spawn at all (the owner's own terminals); they keep both tools by design.

**A role'd session can start a plain `claude` child through Bash, and that child carries NEITHER protection** (no `--disallowedTools` pair, no `crossSessionInbound` setting from Loom). The send side of that child is therefore open, and the receive side is the only control left: the locked-down parent still refuses inbound, but the child can message any session that accepts. No Bash deny is built here (it is not trivial: a `claude` binary can be invoked under many names and paths); recorded as a residual, not closed.

**Wake path (fix round 3).** The exempt session is also a *wake target*: a wake-mode webhook endpoint or event trigger can point at any existing session id, resume it unattended and feed it attacker-reachable payload text, which is the spawn-side hole reached by wake. `wakeTargetRefusal` (`sessions/wake-target-guard.ts`, built on `crossSessionLockdown`, not a second notion) refuses a role-less session with `humanInteractive === true` at BOTH validators (`POST /api/webhook-endpoints`, `POST/PATCH /api/event-triggers`) AND at fire time (`webhooks/ingress.ts`, `orchestration/event-triggers.ts`), where it resumes/enqueues nothing, stamps no `lastFiredAt`/`event_trigger_fired`, and files a durable `wake_target_refused` event naming the endpoint/trigger and why. A PATCH that only disables a now-refused trigger is still allowed. Poll jobs have the same wake shape and are covered the same way: `validatePollTarget` (create and PATCH, with the same disable-only allowance) and `PollService` at fire time, which checks the job's target BEFORE the claim/fetch and again on the mid-fetch re-read/resolved target inside `fire()`; a refused job files the same `wake_target_refused` event (`source:"poll"`) and is also DISABLED, so it neither re-fetches nor re-files the event every tick, and its cursor/`poll_fired` are untouched. A refused webhook delivery still returns 200 (the delivery is authentic; the event is the signal).

**More residuals.** (a) Agent-authored input into an exempt session: a Lead `session_message`, or a peer resume, can still put agent-written text in front of a human-started plain session; lower severity, same shape, not closed. (b) The loopback-secret boundary above.

## Do not

- Do not "align" `HARNESS_CROSS_SESSION_TOOLS`'s role scope with `HARNESS_SCHEDULING_TOOLS`'s, or exclude `run`/`platform`: the hazard is reach, and the Lead is the main inbound target.
- Do not key the lock-down on role alone, and do not treat "role-less" as "the owner's own terminal": webhook, poll, event and agent-minted plain sessions have no human at the terminal. Only an explicit `humanInteractive === true` exempts; never default it to true, never backfill NULL to true.
- Do not set `humanInteractive: true` from any caller other than the human REST start.
- Do not drop the receive-side setting because the send-side disallow exists: the disallow is per-session, the setting is what stops another (non-Loom) session messaging a Loom one.
- Do not rely on `refuse` to hide a session from `ListAgents`; it does not.
- Do not downgrade to `hold` without a decision: `hold` surfaces the message in the transcript rather than refusing it.
- Do not relax the create-time wake refusal because the fire-time one exists, or the reverse: a config saved before the rule, or a row whose state changed, only the fire-time check sees.
