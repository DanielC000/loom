# Card 3666fd82 — evidence (MCP liveness on the session registry, setup `session_spawn`, the features leg)

Every leg ran on judgebox through `judge/tools/gated-run.mjs --remote judgebox`, one lane at a time, from a fresh `git archive` of the named commit (`leg.sh`). Linux only: **no Windows run** of any leg (a named gap; the request below asks for both OSes).
Record: `docs/decisions/3666fd82-mcp-liveness-and-agent-session-spawn.md`.

## Final legs, tip `332a96380d12d746e9f73c8cb75573c2b78783e0` (the code tip; later commits add only `request-cargo.json`)

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `final-fmt.txt` | EXIT 0 |
| `cargo check --workspace --all-targets --locked` | `final-check.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets -- -D warnings` | `final-clippy.txt` | EXIT 0 |
| `cargo xtask ci` | `final-xtask.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast` | `final-test.txt` | EXIT 0, 4153 passed, 0 failed (summed `test result` lines) |
| O30 features leg (positive and negative controls) | `final-features.txt` | EXIT 0, `FEATURES-LEG-GREEN`: `loom-pty`/`loom-session`/`loom-engine` edges 1/1/1 (controls), `test-support` in the normal and build graph 0, negative control (feature seeded into the normal edge) 1 |
| slice-compare | `final-slice.txt` | EXIT 0, 105 responses equal |
| slice-compare control (fixture arm off) | `final-slice-control.txt` | EXIT 0, slice `GIT-BACKED FAIL`, `CONTROL RED AS REQUIRED` |

## Earlier logs

| Log | Class |
|---|---|
| `check-1.txt`, `filtered-1.txt` | Passes at `20a7c9302` / `d04e7823a` (EXIT 0). Superseded by the final legs. |
| `tip4af921e-{fmt,check,features}.txt` | Pass at `4af921ed0`. Superseded. |
| `tip4af921e-clippy.txt`, `tip4af921e-xtask.txt` | **RED, a real finding:** `clippy::too_many_arguments` on `setup_service` (8 > 7) after the spawner was added. Fixed by `SetupParts` (commit `332a96380`). |
| `tip4af921e-test.txt` | Stopped by me before it finished when I changed the tip (the loop was killed locally; nothing was left running on the box). Not a result. |
| `mutants-1.txt` | m6955-m6959 KILLED, each with a green control (run at `d04e7823a`). It hit its cap while m6960 was running: **probably the m6960 hang below, not verified** (no idle-binary check was made at the time). Only the five kills are cited. |
| `mutants-2-ABORTED.txt`, `mutants-3-ABORTED.txt`, `mutants-4-ABORTED-hang.txt` | **ABORTED, no verdicts, never cited.** Each stalled on m6960. For mutants-4 the cause was read live: the `loom` test binary was alive for 2600 s at 0.0% CPU, all three threads in futex wait, while the box load was about 1. mutants-2 and -3 stalled at the same mutant and are classed the same way (not inspected live; the box was loaded by other lanes then, so load is not excluded for them). |
| `mutants-5.txt` | Run at `4af921ed0`, EXIT 0: m6960-m6964 all KILLED, each with a green control. |

## Mutants (all by assertion, none by timeout or build error)

| Id | Mutation | Filter | Result |
|---|---|---|---|
| m6955 | production wiring serves `AlwaysReachable` | `the_liveness_the_daemon_serves_asks_the_registry` | KILLED 1/1 |
| m6956 | liveness ignores the registry | `mcp_gate::` | KILLED 4/8 |
| m6957 | the fixed table is read outside test mode | `the_liveness_the_daemon_serves_asks_the_registry` | KILLED 1/1 |
| m6958 | any fixed table makes every id reachable | `the_judges_fixed_table_makes_a_seeded_session_reachable` | KILLED 1/1 |
| m6959 | reachable needs the registry AND the table | `mcp_gate::` | KILLED 4/8 |
| m6960 | `authorize` drops the liveness check | `mcp_gate::` | KILLED 6/8 |
| m6961 | `session_spawn` skips the agent-belongs-to-project check | `session_spawn_refuses_an_agent_of_another_project` | KILLED 1/1 |
| m6962 | `session_spawn` accepts any role | `session_spawn_refuses_every_role_but_manager_and_plain` | KILLED 1/1 |
| m6963 | the setup spawner starts a manager as `StartKind::Manager` | `session_spawn_starts_a_manager_as_the_agent_driven_kind` | KILLED 1/1 |
| m6964 | `ManagerByAgent` vouches for the human | `an_agent_driven_manager_start_of_a_worker_profile_with_a_human_grant_is_refused` | KILLED 1/1 |

## The m6960 hang and its fix

Under m6960 two `mcp_gate` tests (a spawn held in flight; an exit write held behind a gate) failed their assertions while the hold was still in place; the held spawn then kept the test runtime from shutting down, so the binary sat idle. The tests now release the hold (`rig.backend.open()` / `drop(window)`) before asserting. The product code has no wait; this is test hygiene, and mutants-5 shows m6960 now ends by assertion in 6 tests.

## What this evidence does not cover

- m6955-m6959 ran at `d04e7823a`; the later test reorder (the two tests above), `SetupParts` and the `session_spawn` key-set projection landed after. m6956 and m6959 were not re-run at the final tip (m6960, which uses the same tests, was). The final `test` leg is green at the tip.
- `session_spawn`'s key-set projection (commit `56d5aebd3`) has a shape test (`session_spawn_answers_the_reference_session_key_set_not_the_full_row`) and is covered by the final `test` leg, but no mutant targets it.
- Windows: nothing here ran on Windows. `request-cargo.json` asks the runners for both OSes.
- The features leg proves the dependency graph, not the symbols of the shipped binary.
- `request-cargo.json` was validated with `make-snapshot.mjs` (the local `judge-run/tmp-validate` branch was deleted). `expectTests` holds 16 of the 22 tests the card added (the tool allows 16). Its Windows+Linux run is under `cargo-t1/` (below).

## Fix round after the Rust Port Reviewer (code tip `98c2540e4`, request at `3e08c63b7`)

| What | Log | Result |
|---|---|---|
| Windows + Linux cargo run of `request-cargo.json`, run 48727139188 on trial merge `9b4cefb6d` (tree `5d4dd72cc`, rust-port `0bd642e46` + `680276c21`), collected with `collect.mjs --tree` | `cargo-t1/` | both OSes EXIT 0, 22 tests passed, 0 failed (16/16 expected tests ok on each) |
| fmt, clippy `-D warnings`, `cargo test --workspace` at `98c2540e4` | `fix-fmt.txt`, `fix-clippy.txt`, `fix-test.txt` | all EXIT 0; 4154 passed, 0 failed |
| m7011 (`"harness" => false` in the projection), shape test now has `harness = Some("codex")` in the manager case | `fix-mutants-1.txt` | KILLED 1/1, green control |
| m7010 (`wiring::app_state` serves `AlwaysReachable`), new test `the_state_the_daemon_serves_refuses_a_session_with_a_row_and_no_process` in `boot_order` | `fix-mutants-1.txt`: **BAD-SPEC, no verdict** (the spec's two-line `old` matched 0 times: `git archive` hands the box CRLF files here). Respec'd to the single line `        liveness,` and re-run at `3e08c63b7`: `fix-mutants-2.txt` | KILLED 1/1, green control |

The new test runs `start::build` and `wiring::app_state` with test mode off, inserts a session row with no process, and asserts the state's liveness refuses it and an unknown id. Every TS cite in `session_spawn.rs`, `setup_tools/tests.rs` and the record now points at this repo's reference copy (checked line by line: literals 4545-4570 and 4705-4729, returns 4680 and 4798, REST `startManager` call `gateway/server.ts:7143`).
`request-cargo-2.json` (the three tests no filter matched, the new boot_order test and the changed shape test) ran as run 48748212086 on trial tree `14055210a`: both OSes EXIT 0, 5 passed, 0 failed (`cargo-t2/`). The clippy and test legs of this round ran at `98c2540e4`, before the mutants.json respec and the evidence-only commits; those commits change no Rust.

## Forward merge of rust-port (merge commit `197db1b6b`)

`git merge rust-port` (tip `d025370be`); the only conflicts were the two docs (`docs/cutover-notes.md`, `docs/port-order.md`: both sides appended, both kept; the `port-order` bullet that still said the wiring answers `AlwaysReachable` now says it is closed by this card). No generated file conflicted.

Crate drift since the last Windows-tested trial (`git diff --stat eef0a9aeb 197db1b6b -- crates`, 23 files, +608/-14): card `7fe8ff98` (the stop route: `loom-gateway` session routes/tier/lib/control, `loom-session` handle/registry/tests, `loom-store` wakes, `loom` `resume.rs`, `session_stop.rs`, `start.rs`, `lib.rs`) and card `53ac8b8c` (`loom-contract` `current_plan`, `loom` `wake.rs`). `loom/src/start.rs`, `loom/src/resume.rs`, `loom/src/resume/tests.rs` and `loom-gateway/src/lib.rs` and `session_control.rs` are files this card also touched, so fmt, clippy and the workspace tests were re-run on the merge commit:

| Leg | Log | Result |
|---|---|---|
| fmt | `merge-fmt.txt` | EXIT 0 |
| clippy `-D warnings` | `merge-clippy.txt` | EXIT 0 |
| `cargo test --workspace`, first run | `merge-test-1-red.txt` | **RED, one test:** `boot_order recovery::the_early_settle_reconcile_runs_before_the_stale_reconcile_so_the_derivation_sees_the_corrected_lineage` failed with `claiming the home: another daemon already holds this home` (its own temp home, `boot-settle-order-<pid>`) |
| the `recovery::` tests alone (14, the failing one included) | `merge-boot-order-1.txt` | all pass |
| `cargo test --workspace`, re-run, same commit | `merge-test-2.txt` | EXIT 0, 4180 passed, 0 failed |

The red is a flake I did not root-cause: the test boots twice on one home (`after_plant`), so a lock released a moment late by the first store's close would give exactly that message. It is a recovery test of cards `579bb935`/`e004f55a`, which this card does not touch, and it is NOT shown red at the parent (`d025370be`) either: not called pre-existing, only unexplained and non-reproducing in two further runs.

Landing checks on the merge commit, run locally with the repo's own scripts: `map-b1.mjs --check`, `build-matrix.mjs --check`, `scenario-step.mjs --check`, `check-port-steps.mjs`, `check-row-notes.mjs`, `check-label-length.mjs`, `check-shared-platform-config.mjs`, `ci/modes-selftest.mjs`: all exit 0. This card adds no scenario, so none needed a change (`check-shared-platform-config`: 613 shared scenarios, none writes the platform config).
