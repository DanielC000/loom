# dc73ad7a: the startup prompt of a fresh claude start, composed and delivered once ready (P8-5, part B1)

Scope (the slice B1 of the checkpoint split): the manager block and the composer, the opt-in current-plan block, the `-n` session name, the codescape discovery event, and the post-ready delivery of the composed text. TS reference (this repo's copy): `scheduleKickoffGuarantee` pty/host.ts:16042, `startNew` sessions/service.ts:4526, `startManager` :4686, `composeManagerStartupPrompt` sessions/manager-prompt.ts, `resume-doc-notes.ts`, `pty/session-name.ts`, `appendMemoryRecallToStartupPrompt` sessions/assistant-prompt.ts:144.

Other cards: the project-memory digest and its neutraliser (deferred item a7317c61) are card 700606f3 (done, `docs/decisions/700606f3-project-memory-digest-in-rust.md`); deploy staleness and its prefetch rules, and the deploy half of the setup `session_spawn` gap (3666fd82 O5), are card 5a43c478 (the plan half of O5 is closed here: a setup `session_spawn` manager start gets the plan block, manager only, as `preReadCurrentPlanBlockForPlatformSpawn` does); the stopped-manager queue carry is card 1c710c70; the kickoff-confirm and report-nudge timers (deferred item 7739c232) stay open for the worker_spawn card dad971cb.

## Do not

- Do not put the prompt on argv, and do not deliver it before the session is ready: it is queued once, as one agent-kind message, after `wait_ready` (decision 0050a17e). Delivering at start would put it AHEAD of anything queued before ready.
- Do not look a run up by id to deliver to it: the task holds the handle of the run it was started for, so a respawn of the id never receives an earlier run's prompt (decision 096231e8).
- Do not give the plan block to any role but a RESOLVED manager or worker (one function, `takes_plan_block`, decides it for the read and the composition), and never place it after the memory digest (decision eae46e99).
- Do not read the plan file, or compose the prompt, inside the fleet-wide `gate`: `ResumeService::start` prepares first and takes the gate after, as the reference awaits its prefetch before any serialised section (server.ts:7143, :7164).
- Do not add a project-memory block, a deploy note or a codescape text here: each has its own card, and the composer's seams (`memory_digest`, `deploy_note`) stay empty until then.

## Behaviour (the contract the tests pin)

- The composed text is, in order: the agent's prompt (a manager's behind its "Where things live" block), the current-plan block, the memory digest, each appended after `\n\n---\n\n`. An absent block leaves the text byte-identical; a plain agent with no prompt and no block delivers nothing.
- The manager block reproduces the reference's text, including the vault-path note, the resume-doc size note, the reference and registered repos and the orchestration snapshot. Pinned against strings produced by running the reference's `composeManagerStartupPrompt`. The judge's `contract-manager-startup-text` golden passes on Rust.
- The plan block is resolved async before the start takes the gate and before the row is inserted, only for a resolved manager or worker. Its body is neutralised by `loom_contract::current_plan`; a forged `[loom:...]` frame or closing fence inside the plan file is escaped in the delivered prompt (pinned end to end over a real git repo for a manager and a worker-profile start; a plain start and a setup or auditor profile start get none).
- The resume doc path is spelled as Node's `path.join` spells it on the platform (dots and repeated separators folded, `\` on win32): one pure function takes the platform, so both spellings are tested on every host.
- `-n` is `loom-<project>-<tag>` (a worker: `loom-<project>-<agent>-adhoc`), gated on the installed claude version by the existing gate.
- A manager start files one `discovery_block_injection` event `{injected:false, reason:"not-enabled", stamped:null}` after the spawn (the store adds `projectId`).

## Decision verdicts

| TS record | Verdict |
|---|---|
| 0050a17e kickoff never rides argv | KEEP. |
| 096231e8 delivery bound to its run | KEEP, structural: the delivery task owns the run's handle. |
| a57b07af kickoff gates on the MCP handshake | NAMED GAP. Nothing in Rust records an MCP request in the registry's census (`note_mcp_request` has no caller), so a wait would always time out at 9 s. The gate is one line in `deliver_kickoff` once the MCP routes feed the census. |
| 78a16dc5 a direct submit can splice another write | KEEP by construction: the one queue is the only write path (`enqueue`). |
| 39b0e9b7 give-up wiring of the kickoff | NAMED GAP: the actor's submit has no give-up recovery yet (its doc says a later card). |
| 850eb55c dialog-stuck and startup-cycle deferral | NAMED GAP: Rust has neither the dialog detector's hold nor the startup mode climb for a non-direct boot mode. |
| a067277d, 809cc4b5 manager block, size note | KEEP. |
| bba7a8ec composing runs no git; deploy note pre-rendered | UPDATE: this build passes the silent form (no staleness read yet, card 5a43c478). The reference prints a "not measured" notice in a dev checkout when no read was passed. |
| c1f2f095 resume-doc path through one resolver | KEEP, and the spelling is now Node's (`path.join` folding, `\` on win32), where the first cut used the host's `Path::join`. |
| eae46e99, 14015517 current-plan block and its neutraliser | KEEP, applied; pinned by the forged-frame test and a mutant. |
| 9b9a1c4c prefetch rules (plan half) | KEEP: one async resolve, only for a resolved manager or worker. The staleness half is card 5a43c478. |
| f9b47cd1 `-n` session name | KEEP. |
| 72c58b1c a failed observability write never fails a spawn | KEEP. |
| badba5a8, 0e4a859a, f3ce53f1 codescape block | UPDATE: there is no codescape supervisor or host CLI in this build, so no text is injected and the event says `not-enabled`, whatever the project's `codescape.enabled`. A production reference daemon always constructs its supervisor (index.ts:866), so its answer on a host without the CLI is `not-enabled` too; the divergence is a project that opted in on a host WITH the CLI, where the reference injects (or says `no-port`/`no-project-id`) and this build does not. The text comes from a dev-only asset and is not ported. |
| 5e4b0230, 963462f5, 0368c784 | unchanged from e9ba867f. |

## Intentional behaviour changes

- The reference skips the kickoff when a turn has already started (`firstTurnStarted`). This build always queues it behind whatever is running: a kickoff is never lost, at the cost of arriving after a message that started the first turn. There is no argv prompt that could also have started a turn.
- `lastPrompt` is not seeded at spawn: a crash before the first submit leaves nothing to re-submit here. The recovery paths that re-deliver after a crash are other cards.
- The reference waits for the landed-mode footer read and the plan-mode auto-heal before the kickoff. Neither exists in this build; the delivery waits only for ready. No sleep stands in for them.

## Forward obligations (each lands with the card that ports the thing it names)

- **Raw input and `UserPromptSubmit` decide skip versus queue** (TS H1b/H1c): the reference skips the kickoff when a turn has started, from the observed raw input and the hook. The card that ports raw-input and `UserPromptSubmit` handling must make `deliver_kickoff` skip a kickoff whose turn has already begun, or record why queueing stays.
- **The MCP census gates the orchestration-role kickoff** (card 587f6103, which mounts the orchestration MCP; its Lead ruling defers the `markMcpSeen` feed to the resume and idle cards, so that feed is the census's real owner): `deliver_kickoff` waits for the session's MCP handshake before an orchestration role's kickoff, bounded at TS's 9 s (decision a57b07af). Today `note_mcp_request` has no caller, so the wait is not built.
- **The rate-limit replay seeds the kickoff as the last prompt**: the card that ports the rate-limit replay (`resumeAfterRateLimit` replays `live.lastPrompt`) must seed the composed kickoff at spawn, as the reference does, or a crash and a rate limit before the first submit re-deliver nothing.
- **`coalesceAgentMessages` must not merge the kickoff**: today `session_config()` uses defaults (`session_recorder.rs:95`). The kickoff is queued and relies on a null-sender entry never coalescing (`plan_drain.rs:293`); TS submits it directly. The card that wires the human-only `coalesceAgentMessages` must exempt the queued kickoff or record that the merge is accepted.
- **The landed-mode read holds the drain**: the card that ports `logLandedMode` and the plan-mode auto-heal must hold the kickoff's delivery while its footer read runs (decision 0050a17e's third Do-not); until then the delivery waits only for ready.

## Mutants (judge/runs/dc73ad7a/mutants.json)

m7119-m7128 and m7146-m7151 all KILLED, each control green first (`mutants-3.txt`; the fix round's own m7146-m7151 are the plan read, the plan handed to the composer, the path normalisation, the empty-kickoff filter, the `-n` wiring and the discovery reason). m7129 (a late capture of the prompt) is not built: the text is moved into the delivery task at start and no shared "last prompt" slot exists for a later submit to overwrite; the ordering test (a message queued before ready goes first, the kickoff second) and the second-run test pin the delivered text.
