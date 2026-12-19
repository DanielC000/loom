# e9ba867f: the fresh session start, `POST /api/agents/:id/sessions` (P8-5, part A)

Scope: the route, its role ladder and refusals, and a fresh `claude` start for a manager, a plain session and a profile-derived one, on the resume service's gate and rollback. TS (this repo's reference copy): the route `gateway/server.ts:7129-7171`, `startNew` `sessions/service.ts:4526`, `startManager` `:4686`, `resolveAgentSpawn` `:3972`, `refuseSecondLiveManager` `:4422`, `reconcileFailedSpawn` `:11823`. Code: `crates/loom-gateway/src/session_routes.rs` (`start`, `dispatch`), `session_control.rs` (`StartKind`, `StartFailure`), `crates/loom/src/resume/fresh.rs`, `spawn/start_input.rs` (the `PrepareInput` builder the resume now shares). Evidence: `judge/runs/e9ba867f/`.

## Do not

- Do not give `startNew`'s starts a `GrantCheck` other than `Enforce`, or the explicit manager start anything but `HumanAuthorized(from_human_rest())`: the one human-REST route is the only caller that may mint that authority.
- Do not call `refuse_second_live_manager` through the resume's halted-partner wrapper: a fresh start has no sanctioned coexistence (decision af165ec7).
- Do not flip the row live after the spawn, and do not delete the row of a failed start: it stays `exited` with `last_error` (decisions 5e4b0230, 40738f24).
- Do not run a start outside `ResumeService`'s gate; the registry does not yet hold the singleton checks (decision 5e4b0230).
- Do not read the 501 of an elevated role as the final answer for `platform`, `auditor`, `workspace-auditor` and `setup`: it is the not-built answer until card C.

## Behaviour (the contract the tests pin)

- Body: `(req.body ?? {})`; `role` is read only when it is text. `run` and `operator` are 400 with the reference's own text. `manager` and `plain` are the named starts. Every other value (absent, `null`, empty, unknown, differently cased, not text) is the profile's own start (`startNew` without `forcePlain`), never a refusal.
- Unknown agent: 404 `{error:"agent not found"}`. Second live or starting manager of the agent (the registry's liveness, the reference's `pty.isAlive`): 409 `{error, holderSessionId}`. Everything else that is thrown, including a barred project, is Fastify's default 500 with the error's message.
- Order, as in TS: resolve the spawn, then the barred-project refusal, then the second-manager refusal (both only when the RESOLVED role is manager, so a profile-derived manager is covered too), then insert the `starting` row, file the audit rows, flip live, spawn.
- The row: `cwd` is the repo path, `forced_plain` is `false`/`true` for an auto/plain start and null for a manager (`startNew` pins the human's intent, `startManager` does not), the profile's grants are pinned.
- A failed spawn leaves the row `exited` with `session spawn failed before it could start: <message>` and answers 500. A store fault in that message is worded as a start ("could not be started"), never as a resume.
- **Deliberate deviation, the success body:** the reference returns its in-memory `{...session, processState:"live"}` (about 21 keys; `role`, `forcedPlain` and the other unset fields omitted). This build returns the full `Session` row (about 45 keys, those fields `null`). The judge normalises with `?? null`; not reshaped.

## Decision verdicts

| TS record | Verdict |
|---|---|
| 0368c784 second live manager | KEEP. The check and the insert run under one gate, so two simultaneous starts cannot both pass (TS relies on a non-async body). The scan keys on the registry, never on the stored state alone. |
| af165ec7 resume/fork doors | KEEP for the start: no halted-partner exemption. |
| d25e4ea7, 37e15c26 barred project | KEEP: one predicate (`project_barred`) behind both the resume and the start. The resume files a `manager_session_barred` event, the reference's start does not. |
| acd3c688 explicit-role grant carryover | KEEP and RECORDED: `explicit_role_grant_carryover_error` returns at once for no explicit role, so the grants check can never refuse an auto or plain start; only an explicit-role start without human authority reaches it, and no route makes one. The human-REST manager start carries the authority. |
| 963462f5 sticky `forcedPlain` | KEEP. |
| 40738f24 reconcile kills a live orphan | UPDATE: the registry owns the child and ends it on a failed start, so the rollback only writes the row. |
| 2fd55955 best-effort bookkeeping | KEEP: the never-throws contract is each `record*`'s own (service.ts:4160), and an audit row that cannot be written is logged and the start goes on. |
| 509176c8 locked-role skills subset | KEEP, but not reachable here: a skills subset is dropped only when an explicit LOCKED role diverges from the profile's, and this route's one explicit role is the manager (not locked). The start still files `locked_role_skills_dropped` if the resolver reports it; no test can reach it from this route. |
| 7955458e | KEEP: a resolved codex harness is forced back to claude where the role gets claude's transcript-root deny; the resolver already does it, and the start files `harness_role_forced_claude` (pinned by a test with a codex-pinned manager profile). |
| 961da6c6 | KEEP: a default-derived codex applies only to a codex-compatible agent; the start files `harness_default_skipped`. |
| 6ca4155f, M5 live-before-spawn | KEEP. |
| 53edd8d5, 4be56c33 | NOT APPLICABLE (the scheduler's manager, the recycle successor). |

## Refusals not reachable on this route

- **Grant carryover.** `explicit_role_grant_carryover_error` returns at once when there is no explicit role (`loom-contract/src/profile/session_grants.rs:74`, `let explicit = explicit_role?;`; TS `resolveAgentSpawn` service.ts:3989-3999 passes the same `explicitRole`). `startNew` passes none, so an auto or plain start never refuses on it; the manager start passes `HumanAuthorized`, which skips the check. No route here makes an explicit-role start without that authority.
- **A dangling profile.** `resolve_agent_spawn` reads the bound profile and a missing row resolves to the role-less backstop (`resolve.rs:270-272`, `check_spawn`); it is not a refusal, and the session starts plain.

## Named gaps (not in this card)

- **The judge result: no scenario newly passes.** The failure point moved from the setup 404 to the ready / engine-id wait (`reached_ready_at` and the engine session id are written by nothing outside the store; the hook consumer ports only `SessionStart`'s in-memory readiness: card 4e4df2a2), plus the kickoff wait for three scenarios (card `dc73ad7a`), then the orchestration MCP tools the eleven call (card 587f6103). The measured REST-only list is empty; evidence in `judge/runs/e9ba867f/README.md`, including the teardown anomaly, which is diagnosed.
- **The session stop route is served** (card `7fe8ff98`, `docs/cutover-notes.md` section "the human session stop"). `POST /api/sessions/{id}/stop` is the route the judge's teardown (`judge/lib/teardown.mjs:97-112`) stops every live session through, so a session this route starts is stopped on a Rust-target judge.
- **The prefetches.** The reference's route awaits `resolveDeployStalenessAsync`, `preReadDeployStalenessForAgent` and `preReadCurrentPlanBlockForAgent` before the start (server.ts:7143, :7164). The current-plan read is carried by card `dc73ad7a`, before the gate (`docs/decisions/dc73ad7a-fresh-session-kickoff.md`); the deploy-staleness read is card `5a43c478`.
- **The 409/404 mapping holds for an async failure** (card 9b9a1c4c's bug class: an un-awaited refusal inside the mapping `try` answered 500). Every refusal here arises after awaited store reads and the gate, and the route awaits the session layer before it maps; `a_start_answers_each_failure_with_its_own_status` makes the stub yield first, and `a_second_live_manager_of_the_agent_is_refused_naming_the_holder_and_writes_nothing` raises the 409 from the real service after its async reads.
- **The kickoff turn is card `dc73ad7a`'s.** It composes the agent's prompt, the manager block and the plan block and delivers them once the session is ready, names the session (`-n`, the slug helpers of `pty/session-name.ts`) and files the manager's discovery event. None of the eleven recycle scenarios asserts a kickoff.
- **Carried by card `700606f3`:** the project-memory digest and its stamp (`stampProjectMemoryDigest`, service.ts:4628, applied to every `startNew`, not only a manager), in `docs/decisions/700606f3-project-memory-digest-in-rust.md`. **Manager extras not carried:** the stopped manager's queue carry (card `1c710c70`) and the deploy-staleness block (card `5a43c478`).
- **Residuals:** the mounts-vs-`NoEngineId` check order differs from the reference but is unreachable (ids are UUIDs); a panic after the live flip leaves a live row with no pty until boot reconcile (shared with the resume).
- **Elevated roles (card C):** `platform`, `auditor`, `workspace-auditor` and `setup` answer 501 `not supported by this build yet: starting a <role> session`, the gateway's own convention for a built route with an unbuilt branch. The reference would start them (or refuse them its own way).
- **Rust-only refusals on a fresh start:** a resolved codex harness and the assistant role are refused (`ResolveError`), answered as a 500 with their text.
- **Mounts as in the resume:** no capability or codescape mounts.
- **A store fault** answers a generic 500 text; the reference's carries the database's own message.
