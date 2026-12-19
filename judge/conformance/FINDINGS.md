# MCP conformance findings (reference TS daemon)

Suite: `@modelcontextprotocol/conformance` **0.1.16**, pinned exactly in the root `package.json` and `pnpm-lock.yaml`
(registry install only; run through `scenarios/mcp-conformance.mjs`, which puts a loopback proxy in front of a mount
to add the per-session bearer token the CLI cannot send). Command per router: `conformance server --url <mount> --suite all`.

Routers run: `loom-tasks` (plain session), `loom-orchestration` (manager), `loom-platform` (Platform Lead), `loom-setup`
(Setup Assistant). **Not run** (need a session kind the judge has no fixture for): the audit, user-audit, run and
companion mounts. The suite's `client` mode and the 2025-11-25 auth scenarios are not applicable (Loom is a server with
its own bearer scheme).

Per-check results are recorded in `goldens/mcp-conformance-suite.<router>.json` (status plus the CLI's own error text or
the tool-call result text); the scenario compares a live run to them, so a Rust daemon must produce the same table.
The four routers produce identical tables: 36 checks each, 7 SUCCESS, 24 FAILURE, 2 WARNING, 3 INFO.

## How to read the table

The suite is built around a reference "everything" server (tools `test_simple_text`, `test_error_handling`,
`json_schema_2020_12_tool`, resources, prompts, logging, completion, sampling and elicitation fixtures). Loom has none of
those, so most FAILURE rows are fixture absences, not defects.

| Group | Rows | Reading |
| --- | --- | --- |
| Genuine passes | `server-initialize`, `ping`, `tools-list`, `dns-rebinding-protection` (2) | The checks that apply to any tool-only server pass on every router. |
| Vacuous passes | `tools-call-simple-text`, `tools-call-error` | SUCCESS only because an unknown tool name comes back as an `isError` result (`MCP error -32602: Tool … not found`); the fixture tools are not there. The recorded note makes that visible. |
| Capability not offered | `logging-set-level`, `completion-complete`, `prompts-*`, `resources-*`, `tools-call-with-logging` | `-32601 Method not found`. `initialize` advertises only `{tools:{listChanged:true}}`, so this is consistent. |
| Fixture absent | `json-schema-2020-12`, `tools-call-image/audio/embedded-resource/mixed-content/with-progress/sampling/elicitation`, `elicitation-*` | The named fixture tool does not exist (the note lists the router's real tools). |
| Stateless server | `server-sse-polling`, `server-sse-multiple-streams` | WARNING: no `Mcp-Session-Id`, JSON responses instead of SSE, so the priming-event tests do not apply. |

## Findings (deviations from the spec; recorded, not fixed here)

Pinned by `mcp-protocol-edges` so a port must reproduce them or the judge is re-pinned on purpose. Where the behaviour
comes from a dependency, a port has to imitate it on purpose rather than treat it as a Loom decision.

- **F1 (Loom, not MCP): resume ignored the task holder. FIXED upstream by primary commit `5c9b9182b` (record 936dd348).**
  `SessionService.resume` of a worker row now runs the shared task-claim predicate on verified pty liveness and refuses
  with `cannot resume this worker: its task already has a live worker (<id>); stop or recycle it before resuming`
  (`POST /api/sessions/:id/resume` and archive restore answer 409; `allowSuperseded:true` does not lift it). A held task
  is not a failure on the automatic paths: the boot resume and the crash recovery skip it with a log line, and the
  crash-recovery watcher files no attempt for it. A merge in flight for the task, or a spawn or recycle in flight,
  refuses the resume too. The claim covers worker rows only, so a role-less session on a task can still be resumed
  beside a worker. The scenario `seq-finding-resume-ignores-the-task-holder` keeps its id (ids are durable keys) and now
  pins the refusal; `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor` pins the same 409 on a retired
  predecessor while its successor is live. A port must refuse, not imitate the old behaviour.
- **F6 (Loom, accepted residual): a `run_gate` re-fire inside 5 s re-serves the earlier op.** A worker's settled
  `run_gate` result is re-served for `GATE_OP_RETAIN_MS` (5 s, keyed on the worker session) whenever it passed and its
  head was current when it settled; the current head is never compared. A `run_gate` on a NEW commit inside that window
  therefore returns the old op, its `opId` and its `validatedHead` (the result carries the head it validated, which is
  the mitigation; the stale-after-settle case is deliberately left open in the TS reference's decision 50c1e0d0). Not a
  defect to fix here; whether the Rust port imitates it or compares the head is a later port decision. Pinned by the
  directed `replay` step of `seq-gate-queue`; every other fire waits the window out, so a replay anywhere else is red.
- **F7 (environment, TS reference): a host git older than 2.40 cannot verify a union-merged branch.** The daemon's merge
  verification calls `git … --attr-source`; on WSL Ubuntu-22.04 (git 2.34.1) a `worker_merge_confirm` whose branch needs
  main's union-merge after another landing answers `merged:false` with `unknown option: --attr-source`. The Windows
  host (git 2.47) is unaffected. `seq-gate-queue` detects exactly that answer, records the merge as refused and reports a
  SKIPPED check (the scenario then reads PARTIAL) rather than failing; a daemon without that dependency passes the
  full checks.
- **F2 (Fastify): invalid JSON is not a JSON-RPC error.** A body that is not JSON gets Fastify's content-type parser
  `400` (`FST_ERR_CTP_INVALID_JSON_BODY`) before the MCP transport sees it, with no JSON-RPC envelope; the spec asks for
  `-32700` with `id:null`.
- **F2b (MCP SDK Streamable HTTP transport): wrong code for a non-JSON-RPC object.** Valid JSON that is not a JSON-RPC
  message is answered `-32700` with HTTP 400; the spec's code is `-32600` (Invalid Request).
- **F3 (MCP SDK `McpServer`): `tools/call` without `params` is `-32603` (internal error)** carrying the schema
  validator's dump, not `-32602`.
- **F4 (MCP SDK `McpServer`): unknown tool and invalid arguments are tool results, not protocol errors:**
  `result.isError:true` with text `MCP error -32602: …`. Allowed by the spec; recorded so the port matches.
- **F5 (MCP SDK `McpServer` default): `listChanged:true` is advertised, but the mounts are stateless** (no session id,
  JSON responses; `GET` opens an event stream, `DELETE` answers 200, `PUT` 405). Nothing in the suite can show a
  list-changed notification being delivered.

Behaviours that match the spec and are pinned as well: version negotiation (an unsupported version is answered with the
latest, `2025-11-25`), `202` for a notification, `-32601` for an unknown method, `406`/`-32000` when the client does not
accept both content types, batches answered as an array in order.

## Mutant coverage

`mutants/seq-mutants.mjs` m505 (every hostname counts as loopback, so the suite's DNS-rebinding row flips; killed by the
conformance goldens) and m506 (the mount issues session ids; killed by `mcp-protocol-edges`). The goldens fold the
`json-schema-2020-12` note's tool list to a count, so a rename touches only the `tools/list` goldens in `scenarios/mcp.mjs`;
an add or a remove still changes the count in that router's conformance golden.
