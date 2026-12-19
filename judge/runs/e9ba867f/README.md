# e9ba867f: the fresh session start (evidence)

Every log is a box (judgebox, Linux) run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of the named commit). Windows has run nothing of this card: no cargo on this host. `request-cargo-1.json` is the Windows+Linux cargo request for the Lead to push; `check-request.mjs` (output `check-request-1.txt`, against the tests `test-3.txt` shows passing) proves its 14 expected tests are each selected by a filter and that every test of the card is selected.

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `check-1.txt` | c2e11ea00 | 101 | RED record: a `'static` lifetime error in the role ladder's elevated-role arm |
| `check-2.txt` | the fix commit | 0 | `cargo check --workspace --all-targets` |
| `test-1.txt` | the fix commit | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace`; predates the new core tests |
| `test-2.txt` | 8b4f586cb | 101 | one failure outside this card: `recovery::the_archive_backstop_never_writes_through_a_link_out_of_the_archives` ("another daemon already holds this home", a daemon.lock collision in `boot_order`). NOT shown red at the parent commit; `test-3.txt` is the same commit, green. Treat as a load flake until it recurs |
| `test-3.txt` | 8b4f586cb | 0 | all green; the 9 `resume::tests::fresh::*` and the 5 `session_routes::tests::*` of the card pass |
| `fmt-1.txt` | 8b4f586cb | 1 | RED record: 8 rustfmt hunks in the new code, applied by hand |
| `fmt-2.txt`, `clippy-2.txt`, `xtask-2.txt` | 2ca35844f | 0 | `clippy-1.txt` (8b4f586cb) is also 0 |
| `xtask-1.txt` | 2ca35844f | 124 | **not a verdict**: my own 190 s wrapper timeout; `xtask-2.txt` is the same commit with a long one |
| `mutants-1.txt` | 2ca35844f | 0 | m6918-m6929 all KILLED, each control green first |
| `fmt-3.txt`, `fmt-5.txt` | 6d917a30e, edb1859ba | 1 | RED records: one rustfmt hunk each in the fix round's new code, applied |
| `fmt-4.txt`, `fmt-6.txt`, `clippy-3.txt`, `clippy-4.txt` | da917e11c, 48325c2cd | 0 | the fix round (fmt-6 and clippy-4 are at 48325c2cd, the tested tip) |
| `test-4.txt` | da917e11c | 101 | RED record: my first audit-event test asserted `locked_role_skills_dropped`, which this route cannot file (only an explicit LOCKED role diverging from the profile's drops skills; the one explicit role here is the manager). Replaced by the `harness_role_forced_claude` test |
| `test-5.txt` | 48325c2cd | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace`, 17 tests of the card; `check-request-2.txt` (`request-cargo-2.json`, 16 expectTests, every test selected) EXIT 0 |
| `xtask-3.txt` | 48325c2cd | 0 | `cargo xtask ci` |
| `mutants-2.txt` | 48325c2cd | 0 | m6946 (the start without the gate: KILLED by the concurrency test), and m6947 (no role-forced event) and m6948 (store fault worded as a resume), both KILLED. **m6947 and m6948 were taken from the card's "next free" pointer and were not granted** |
| `scen-rust-1.txt` | 2ca35844f | 1 | one of the eleven, on Rust (see below) |
| `scen-rust-2.txt` | 2ca35844f | 124 | **not a verdict**: my 580 s wrapper timeout ended it before the last scenarios finished |

Mutants (`mutants.json`): the route's role ladder (`run` and `operator` refusals, an unknown role refused, `plain` not forced, `setup` answered as built), the 409 mapped to a 500, the 404 mapped to a 400, the human authority dropped, the barred and second-live-manager refusals skipped, the auto start not pinning `forced_plain`, and the unknown agent mapped generically. Not mutant-tested: the failed-spawn rollback test (the one mutant I could build was equivalent, because `launch` writes the same state for a started failure).

## The judge finding

The eleven recycle scenarios (`b1-db-r18-strand` x2, `b1-db-r17-resolved`, the eight `db-halted-recycle-*`) do not go green on Rust after this card, and no scenario newly passes. **The failure point moved from the setup `404` to the ready / engine-id wait**: the route now answers 200 and the fake engine boots, then `Ctx.session` (inside `c.manager()`) times out waiting for `engineSessionId && reachedReadyAt`. Nothing outside the store writes `reached_ready_at`, and the hook consumer (`spawn/hook_consumer.rs`) ports only `SessionStart`'s in-memory readiness: the database effects (engine id, `reached_ready_at`, resumability) are card 4e4df2a2's. After that the MCP tools these scenarios call (`recycle_me`, `wake_me`, `recycle_reattempt`, `worker_spawn`, `question_ask`) are card 587f6103's.

Measured REST-only scenarios that newly pass: **none** (`scen-rust-2.txt`, 8 of 9 chosen scenarios FAILED, the ninth's verdict was cut off by the wrapper timeout). Of the eight: four wait for the ready or the engine id (`db-a-plain-start-persists-forced-plain-and-resume-and-fork-never-adopt-a-reassigned-profile`, `pty-boot-mode-is-written-to-the-settings-and-the-argv-alike-and-a-worker-is-pinned-to-auto`, `session-spawn-disallowed-tools-per-role`, `rest-busy-flag-rises-with-the-startup-turn-and-falls-on-its-stop`), one failed at teardown (the anomaly below), and three wait for the kickoff prompt or turn (card B): `db-profile-delete-reset-and-assignment-leave-agents-spawnable`, `db-a-refused-busy-write-fails-neither-a-spawn-nor-a-delivery`, `pty-agent-profile-confers-its-role-allowlist-and-model-on-a-default-start-and-a-profile-less-agent-stays-plain`.

**The teardown anomaly is diagnosed, and it is a gap, not a leak.** `rest-a-profile-spawn-never-confers-the-workspace-auditor-role` failed at teardown with "daemon still reports 3 stopped session(s) after 20000ms" and 3 fake engine processes left alive. Rust serves no `POST /api/sessions/{id}/stop` (`loom-gateway` lib.rs:158-159), and `judge/lib/teardown.mjs:97-112` stops every live session through it, so EVERY session this route starts stays live (`scen-rust-2.txt`: 10 sessions across 5 teardowns). Named gap: card `7fe8ff98` (the session stop route, p1), to be sequenced before the next full Rust-target judge.

Not covered by anything here: Windows, the kickoff (B), the four elevated roles (C), the manager extras, and any scenario beyond the ten run.
