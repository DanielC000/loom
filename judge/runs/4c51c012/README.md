# Card 4c51c012: Rust tool-definition recorder and `completion/complete`

Code tip `de5fd4366` (the card's commits: `6397f0146` recorder, re-recorded assets and `Served::complete`; `bb54454c5` the SDK's own message; `de5fd4366` a rustfmt import wrap).

## What changed

- **A1, recorder** (`judge/tools/mcp-tool-defs.mjs`). Two root causes, both in the recorder, not the Rust code:
  - It listed tools through the SDK client, whose schema parse moves `$schema` behind `required`. It now captures the server's own `tools/list` answer on the in-memory transport, so the recorded key order is the one the reference emits.
  - It built the router over `{}` for the session service, so `worker_spawn` named its re-call window as `~undefined min`. It now builds a real `SessionService` (so the text reads `~10 min`) and refuses any description holding `~undefined`, `NaN` or `[object `.
  - The three assets in `crates/loom-mcp/assets` were RE-RECORDED by the tool, never hand-edited. `node judge/tools/mcp-tool-defs.mjs --check` reports SAME for all three at the tip.
  - Tool ORDER does not matter to the judge: `judge/scenarios/contract-tools-list.mjs:12` sorts by name before comparing.
- **C2** (`crates/loom-mcp/src/handler.rs`): the shared `Served<S>::complete` answers -32601 `Method not found`. rmcp 3.10's default (`handler/server.rs:463`) answers an empty success, which is what Rust did. Every router uses `Served`, so every router answers it.
- **A2: REFUTED, no code change.** The Rust `peerLinks` condition already matches the reference: `crates/loom-mcp/src/orchestration_surface.rs:69` (either side of a link) vs `packages/daemon/src/mcp/orchestration.ts:2669`. It is pinned by `crates/loom-gateway/src/orchestration_mount/tests.rs:133` and `:156`. The investigation report's claim that the condition was never true was a filtering error of the investigator (it filtered the asset by `linked` instead of `peerLinks`). Mutant m7433 (a link counts only on its A side) pins it.

## Tests added

- `loom-mcp` `orchestration::tests::every_input_schema_opens_with_the_dollar_schema_key_as_the_reference_emits_it`
- `loom-mcp` `orchestration::tests::no_description_carries_an_unset_interpolation_and_worker_spawn_names_the_real_recall_window`
- `loom-gateway` `tests/gateway.rs` `completion_complete_answers_method_not_found_as_the_reference_sdk_does` (code and message)

## Mutants (source mutants applied to a fresh `git archive` of the tip on judgebox, `final-mutants.txt`)

| id | mutation | killed by |
|---|---|---|
| m7431 | every recorded schema loses `$schema`-first order | `every_input_schema_opens_with_the_dollar_schema_key_...` |
| m7432 | `worker_spawn` window text `~undefined min` | `no_description_carries_an_unset_interpolation_...` |
| m7433 | a link counts only on the project's A side | `a_link_to_another_project_shows_the_peer_tools_from_either_side` |
| m7434 | `completion/complete` answers an empty success (rmcp default) | `completion_complete_answers_method_not_found_...` |
| m7435 | `completion/complete` carries the method name as its message | the same test (message assertion) |

Each was killed by an assertion that ran (a test line `FAILED`, exit 101), with the unmutated control green before and after (`248 passed` in `loom-mcp`, the gateway tests green). A first pass at `6397f0146` also killed a wrong-code variant (-32600) as m7435; it was replaced by the wrong-message variant once the message assertion was added. That first pass is not kept as a log.

## Legs (judgebox, Linux, fresh `git archive` of `de5fd4366`, `--locked`, nice 10; `final-legs.txt`)

`cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -D warnings`, `cargo test --workspace --no-fail-fast` with `LOOM_TEST_NO_SKIP=1`, `cargo xtask ci`: all `EXIT=0`.

- **The `claude_version` flake.** An earlier full test pass at `6397f0146` was red on exactly one test, `spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` ("the fixture never wrote its pid"; 834 passed, 1 failed). That log is not kept. It passed 3 of 3 alone on the same tree, and two later full passes at the next two tips and this final tip were green. It is in `crates/loom`, which this card does not touch; it was NOT shown red at the parent, so "pre-existing" is not claimed. The Lead filed it as its own card.
- On the box, `cargo xtask ci` needs a git repository; the archive has none, so the leg runs `git init && git add -A` inside the box's own tree first.

## Rust-target scenarios (judgebox, `final-scen.txt`, `JUDGE_TARGET=rust`)

| scenario | before (parent run) | now |
|---|---|---|
| `contract-tools-list-manager` | tasks golden red line 3; orchestration golden red line 6 | tasks golden red line 3; orchestration golden red **line 28** |
| `contract-tools-list-manager-supervised` | same | same, line 28 |
| `contract-tools-list-manager-linked` | same | same, line 28 |
| `mcp-conformance-suite` | both goldens red line 3 | both goldens red **line 16**; then fails on `session start failed 501` (platform) |

The tools actually served now match their goldens in name, description, schema and key order. What is left red, and NOT fixed here:

1. **`execution.taskSupport` (the sibling card the Lead filed, "fix(mcp): emit each tool's execution.taskSupport in Rust tools/list answers").** Every golden tool carries `"execution": {"taskSupport": "forbidden"}`, which the TS SDK emits and rmcp 3.10's `Tool` has no field for (`src/model/tool.rs:17-40`). The orchestration goldens differ by exactly that: 61 tools x 3 lines = 183 = 1699 - 1516 (supervised 62 x 3 = 186 = 1726 - 1540; linked 64 x 3 = 192 = 1756 - 1564). The first difference, line 28, is the first tool's `inputSchema` closing `}` gaining a comma; the `"execution"` key itself is line 29. The setup, platform, audit and other goldens carry it too.
2. **B: the 14 missing `loom-tasks` tools** (`contract-tools-list-plain.tasks.json`: 17 golden tools, Rust serves `tasks_get`, `tasks_list`, `wake_me`). Umbrella card "feat(mcp): serve the full loom-tasks tool surface on the Rust daemon" (`c2f1773a`). Until it lands the three manager scenarios stay red on their TASKS golden.
3. **C1: the platform session and `/mcp-platform` mount** (card `8e15babc`). `mcp-conformance-suite` still ends in `session start failed 501`. Its goldens now agree on `completion-complete` (the line 3 difference is gone); the remaining difference starts at line 16 (the `elicitation-sep1034-defaults` check). I did not diff that check further; that it belongs to the unlanded platform mount is an inference, not shown.
4. `contract-tools-list-worker` fails in `worker_spawn` (`worker_spawn failed: null`), a session-spawn path outside this card. It was not among the card's four scenarios and I did not run it at the parent, so whether it was already red is NOT shown.

## Windows and landing checks

- `windows-cargo-request.json` and `windows-scenarios-request.json` are the validated-Windows requests for the code tip `de5fd4366`; I do not push or run `gh`, so they are NOT run: Windows is a named gap until the Lead pushes them. Both are validated by the checkout's own planner: `node judge/ci/plan.mjs --request <file>` exits 0 for each (`plan-cargo.txt`, `plan-scenarios.txt`).
- Judge files changed: the recorder only. Its own `--check` is SAME and `cargo xtask ci` is green. The judge landing checks, each through gated-run, all `EXIT=0`: `landing-scrub-selftest.txt`, `landing-modes-selftest.txt`, `landing-check-label-length.txt`, `landing-check-row-notes.txt`, `landing-map-b1-check.txt`, `landing-build-matrix-check.txt`. (The first scrub-selftest run used a wrong path and failed with a Node module error; the log was overwritten by the correct run, not edited.)
- Nothing ran on Windows; no `cargo` ran on this host.

## `contract-tools-list-worker`: PRE-EXISTING, not introduced

Run on the box, Rust target, filtered, on a fresh `git archive` of the parent `d655c1ed6` (`parent-worker-scenario.txt`): it fails identically, `worker_spawn failed: null` at `judge/lib/runner.mjs:224`, with 0 checks. The same failure appears at this card's tip, so the card did not introduce it. Its cause (a session-spawn path) is not investigated here.

## Review follow-ups (code tip `898f582ff`; commits `fd3478033`, `898f582ff`)

- **U2 (key sequence).** `every_input_schema_opens_with_the_dollar_schema_key_...` now also asserts the full top-level sequence `["$schema","type","properties","required","additionalProperties"]` for `agent_assign_profile` (manager asset), so alphabetical order or a lost `preserve_order` fails it. A new setup test `every_setup_input_schema_keeps_the_reference_key_sequence` (`setup_tools/tests.rs`) does the same for the setup asset with `project_create`. The worker asset is covered by the first-key check of the manager/worker test only; no worker tool is checked for the full sequence. m7431 was re-run against the strengthened test and is killed (`final4-mutants.txt`).
- **U3 (recorder on this Windows host).** `win-recorder-check.txt`: `node judge/tools/mcp-tool-defs.mjs --check` through gated-run, SAME for all three files, `EXIT=0`, and no `lmd-*` directory is left in the OS temp dir (listed: empty). The explicit `process.exit(drift ? 1 : 0)` is dropped: run without it the recorder ended on its own in 1.2 s on this host (exit 0), so no handle needed it; the code now sets `process.exitCode`. `cleanup()` can no longer throw into a DRIFT-looking exit: a failing cleanup prints its error and exits 2, distinct from DRIFT's 1. That Linux behaviour of the same change was not run separately; the Linux box ran only the `xtask ci` path that calls the recorder.
- **U4.** The Rust test now checks the same three patterns as the recorder: `~undefined`, `NaN`, `[object `. (`NaN` matched as a bare substring; no asset holds it.)
- **U5.** `final2-mutants.txt`, `final3-mutants.txt` and `final4-mutants.txt` end with the `orchestration_mount` control after the restore (`10 passed`).
- **U6 (log provenance).** `final3-legs.txt` and `final4-mutants.txt` echo at the top `TIP=898f582ff...` and `LOOM_TEST_NO_SKIP=1`; `final4-mutants.txt` also prints every mutation diff (`MUTATION DIFF`, first 24 lines of each file; the m7431 manager-asset diff is 462 lines). These two are the logs that carry provenance. `final-*`, `final2-*` and `parent-worker-scenario.txt` do NOT (older runs, left as they were, and the tip is in this README). `final3-mutants.txt` is INVALID evidence and kept only as history: a script typo (`run m7431cargo`) made every mutant command fail with `PIPESTATUS=2` and nothing ran; `final4-mutants.txt` is the same script fixed and re-run.
- **U7.** The README's line-28 wording is fixed above: line 28 is the `inputSchema` closing brace gaining a comma and `"execution"` is line 29.
- Final box legs at `898f582ff`: `final3-legs.txt` fmt, clippy, workspace test (with `LOOM_TEST_NO_SKIP=1`) and xtask all `EXIT=0`. The `claude_version` test did not recur.
- **Follow-up for the `worker_spawn` port.** Its description promises a `~10 min` re-call window (`...within ~10 min, is answered from the ORIGINAL worker...`). When Rust ports `worker_spawn` it must keep the reference's window, `SPAWN_OP_RETAIN_MS = 10 * 60_000` (`packages/daemon/src/sessions/service.ts:1247`); the asset text is recorded, not computed.

## Windows evidence (hosted `windows-2025` and `ubuntu-latest`, on a trial merge of tip `2e5127e84` onto rust-port `69d72003e`; source tip `9bfc650cd`)

Both runs were collected with `collect.mjs --snapshot <full sha>` (no refusal) into `win-cargo/` and `win-scn/`; each folder's `SUMMARY.txt` lists the jobs.

- **Cargo leg: GREEN on Windows and Linux.** Snapshot `4ffb210c7f8cdfaea27f3e1db25ee234ab8e4a43`, run `49518907943`: `windows-cargo` and `linux-cargo` both `EXIT=0`, `tests=21 passed, 0 failed, 0 ignored`, all five expected tests ok. The request the Lead pushed is `windows-cargo-request-lead.json` (copied byte-for-byte modulo line endings from the Lead's `req-win-569/4c51-cargo.json`). It is MY `windows-cargo-request.json` plus the `setup_tools::tests::every_setup_input_schema_keeps_the_reference_key_sequence` filter and expected test, which my request did not list. My own request file was not the one run.
- **Scenarios (Rust target): 0 of 4 green on both OSes, line for line the shape named above.** Snapshot `76b56b217f3eb29fed1ad0cc4cabfcae5475de1a`, run `49518907692`; `linux-scenarios` and `windows-scenarios` both `EXIT=1`. The four scenarios are the red set the box run recorded (`final-scen.txt`):
  - tasks golden, first difference at line 3 (748 golden lines vs 136 actual), in all three manager scenarios;
  - orchestration goldens, first difference at line 28: 1699 vs 1516, 1726 vs 1540, 1756 vs 1564 lines, i.e. 61, 62, 64 tools x 3 lines of `execution.taskSupport`;
  - `mcp-conformance-suite`: both goldens at line 16, then `session start failed 501` on the platform session.
  Nothing outside those four was part of this request, and no other scenario result is claimed.

## Decision verdicts

No TS `@decision` record applies to the files touched; none carried over.
