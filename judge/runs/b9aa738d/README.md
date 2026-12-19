# b9aa738d: archive a Rust session on exit as the reference `archiveOnExit` does

Fix round 2 (CR b0162637 + RPR b2432484 at `ebd72854c`). Code judged: `77b5ba9e891c97056739625775c94f4e0b2e978e` (box legs `box8-*`). The final round (RPR f97d6a9b: records, cites, a test-message label and `best_effort(name: &'static str)`, commit `d0641566a`) is judged by `box10-*`; apart from it, every later commit changes only `judge/**` and `docs/**` (`git diff --stat 77b5ba9e8 HEAD -- crates` is empty), and the m7402 re-run (`box9-mutants-m7402.txt`) ran at `4e13899899a55952432fa048668948759bb21c19`, which carries the same code. Round 1 judged `0dd157033598708f8c2c479197af24d43af05929` (`box5-*`). Every box leg ran on the judgebox through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh`; logs are committed as written, superseded and aborted ones included (see "Legs").

## What the code does

`crates/loom-store/src/exit_archive.rs` (`archive_on_exit_isolated`), the LAST step of `session_exit::record_exit`, one transaction with the exit row. TS: `index.ts:685` `onPtyExit` (exit row, `lastError`, `spawn_failed_no_pid`: service.ts:10198-10225), then `index.ts:717` `archiveOnExit` (service.ts:21054-21091).

| TS branch | Rust |
|---|---|
| `role === "run"` is never archived | `Some("run") => return` |
| manager/platform with live children (`listWorkers`: parent, not archived; then `processState` live): no archive, `manager_exited_with_live_workers` event, `[loom:orphaned-fleet]` banner (6cd3ce9e) | `keep_visible`; children via `session_lists::workers` (creation order) filtered on live: one copy of the predicate; the row is read with `session_lists::get` |
| parked worker is not archived (e6277d9c) | `is_worker_parked` |
| everything else | `archive_row` (stamp + board-read purge) |
| a row the store does not hold | nothing |

- **Order (F1).** `record_exit(conn, id, failure)` writes the exit row, the busy clear, the optional spawn failure (`write_spawn_failure`), then the archive. `SessionRecorder::record_exit_failed` has NO default (L1): `StoreRecorder` writes the failed exit as one store write, `RunEndRecorder` forwards it, and every test recorder decides explicitly. A kept-visible manager's final `lastError` is the whole banner and its event follows `spawn_failed_no_pid`. The trait's separate `record_spawn_failure`, `StoreRecorder::record_spawn_failure` and `Store::session_record_spawn_failure` are gone (L3): a second path that writes the failure after the exit write could overwrite the banner.
- **Best-effort writes, each in its own savepoint (F2, L6).** `repo::best_effort` runs a closure in a named savepoint of the exit transaction; a failure is logged and rolled back alone. The spawn failure's `lastError`, the `spawn_failed_no_pid` event and the archive are each one such savepoint, so a refused one never rolls back the exit row, the busy clear or another write, and never skips the archive. TS: the exit row first (`setProcessState`/`setBusy`, uncaught), then `setLastError` and `appendEvent` each in its own `try/catch`, then `archiveOnExit`.

## Decision verdicts

- 6cd3ce9e KEEP. e6277d9c KEEP. 4ee527d1 KEEP (the Rust code never calls the guarded method from the exit path).
- 8882e2ca (clear the per-session timers and maps on exit): NOT YET APPLICABLE. The obligation re-applies to whichever card ports `armKickoffConfirmRecheck`, the worker-report nudge timer or `parkAtTurnEnd`; its Do-not names the exit clear site.
- f349f5cb (`reconcileNeverStartedRecycleSuccessor`): NOT PORTED, card e8ab03b2. Its gate `recycleTeardownInFlight` is recycle state under `crates/loom/src/recycle/**` (b9cb561b) and `hasFirstTurnStarted` has no Rust equivalent. The gen-557 atomicity obligation (exited visible and `recycle_failed` filed together) stays open there.

## Intentional behaviour changes

- An exit now archives, so the fleet hub sends `session:remove` (not `session:upsert`) for a worker or role-less row that exits, as for any archived row. `crates/loom/tests/boot_order.rs` `the_recorder_signals_reach_a_socket...` seeds its `live` row as a `run` row (never archived, still an upsert), a worker row asserting the remove, a kept-visible manager asserting the upsert that carries the banner, and (round 2) a worker whose archive stamp is refused, asserting an upsert of the exited, unarchived row.
- A spawn-failed exit is one write (exit row, failure, archive) instead of two; the session signal fires once per committed write.
- **L7 (a), event without banner.** TS appends the archive's `manager_exited_with_live_workers` event BEFORE it sets the banner, so a `setLastError` throw leaves an event with no banner. Rust runs event and banner in one savepoint: a refused banner drops the event too (`a_refused_banner_leaves_no_orphaned_fleet_event_and_the_manager_exited`).
- **L7 (b), an archive throw.** A throw in TS `archiveOnExit` propagates out of `onExit` (index.ts:717, no `try`) and skips the later `onExit` steps; it likely reaches `uncaughtException` (crash log, `process.exit(1)`, crashlog.ts:241-247), because `host.ts:7662` calls `events.onExit` with no `try` around it (not run; the node-pty emitter layer was not read). Rust logs it and carries on, which is the failure-side rule of `recover/archive.rs:15-17` (an archive failure leaves the row exited and unarchived and does not stop the rest). The exit row and the failure write commit in both. Both deviations are also named in `docs/cutover-notes.md` (this card's D-item).
- Known and out of range: TS `spawnFailed` sets `lastError` even with no spawn-failure info; no Rust equivalent was checked here.

## Legs (Linux on the judgebox; Windows below)

| Leg | Log | Result |
|---|---|---|
| round 0 at `25728721d`/`e5ef0b4e9` | `box-*`, `box2-*` | superseded; kept as written (`box-test.txt` is the red `boot_order` fixture, EXIT 101) |
| round 1 `33b4bf06e` | `box3-fmt.txt` EXIT 1 (rustfmt), `box3-test.txt` EXIT 101 | fmt diffs; two failing tests: `tests_exit_write::an_unrequested_exit_with_no_pid_is_reported_after_the_exit_row` (box3-test.txt:3535, the first default `record_exit_failed` created the failure future before the exit row ended; fixed in `ff5fce907`) and `exit_archive::tests::a_manager_or_platform_with_live_workers_stays_on_the_rail_with_an_event_and_the_whole_banner` (box3-test.txt:4232 and :4952-4955: it compared the event detail WITHOUT the `projectId` the store stamps; round 1 then compared `count` and `workerIds` only, round 2 compares the whole detail, `projectId` included) |
| round 1 `box3-scen.txt`, `box4-mutants.txt` | one line each | **ABORTED stubs**: a `RAM-GATE` line only, the leg never ran. They are not evidence of anything. |
| round 1 `ff5fce907` | `box4-*` | fmt, clippy, xtask EXIT 0; `box4-test.txt` EXIT 101 (`projectId` in the event detail again); `box4-scen.txt` r13 x2 + r11-3 PASS |
| round 1 `0dd157033` | `box5-*` | fmt, clippy, xtask EXIT 0; workspace test EXIT 0, 4566 passed; r13 x2 + r11-3 PASS; mutants below |
| round 2 `1cca1a8f0` | `box6-fmt.txt` | EXIT 1: import order in `exit_archive.rs` (fixed in the next commit) |
| round 2 `1cca1a8f0` | `box7-fmt.txt`, `box7-xtask.txt` | EXIT 0 |
| round 2 `1cca1a8f0` | `box7-clippy.txt` | **ABORTED**: `leg.sh` was edited on this host while the chain was running, so `sh` read a half-changed script (`syntax error near unexpected token exit`, EXIT 2); clippy never ran. Re-run as `box8-clippy.txt`. |
| round 2 `1cca1a8f0` | `box7-test.txt` | EXIT 101, 4570 passed and one failing test: `a_refused_board_read_purge_leaves_the_worker_unarchived_and_its_board_read` (the new test's trigger named table `meta`, the table is `app_meta`: `no such table: main.meta`). Fixed in `77b5ba9e8` (test only). |
| round 2 `1cca1a8f0` | `box7-scen.txt` | r13 x2 + r11-3 PASS (superseded by `box8-scen.txt`; no non-test source changed between the two) |
| round 2 `77b5ba9e8` | `box8-fmt.txt`, `box8-clippy.txt` (`-D warnings`), `box8-xtask.txt` | EXIT 0 each |
| round 2 `77b5ba9e8` | `box8-test.txt` (`LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`) | EXIT 0, 4571 passed, 0 failed |
| round 2 `77b5ba9e8` | `box8-scen.txt` (the three `db-halted-recycle` scenarios on the Rust binary) | EXIT 0, 3/3 green, 43 checks, 0 skipped |
| final round `d0641566a` (crates = the final tip's) | `box10-fmt.txt`, `box10-clippy.txt` (`-D warnings`), `box10-xtask.txt`, `box10-unit.txt` | EXIT 0 each. `box10-unit.txt` is the `unit` leg: `LOOM_TEST_NO_SKIP=1 cargo test -p loom-store -p loom-mcp -p loom --locked --no-fail-fast` (one more package than asked for), 2219 passed, 0 failed. The workspace test and the scenarios were not re-run: the final round changes comments, test messages and `&'static str` only. |
| round 2 mutants | `box8-mutants-store.txt`, `box8-mutants-loom.txt`, `box9-mutants-m7402.txt` | below |
| local Windows `cargo check -j 2` (compile only, never a test run) | `check-1.txt` .. `check-3.txt` are round 1's | EXIT 0 each; they say nothing about test results. Round 2's own `cargo check -j 2 -p loom-store -p loom-session -p loom --tests --locked` was run in this worktree before the first commit (EXIT 0, one pre-existing Windows-only unused-import warning in `boot_order.rs`: `AtomicBool` is used only by a `cfg(unix)` test) and was not saved to a file. |

r11-1 and r11-2 are red on the 8d661ee4 delivery checks, not archive checks, and were red before this card: see `judge/runs/bd882a5e/box7-scenarios-r11.txt:815-819`.

## Mutants round 2 (each: an unmutated control with ran > 0 and failed 0, then a failing ASSERTION; the panic lines in the logs sit on `assert!`/`assert_eq!` lines)

Specs in `mutants-3.json`. The predictions below were made before the runs but only the `m7402` re-spec carries a committed `predict` field; the others are recorded here after the fact.

| id | mutant | predicted | result |
|---|---|---|---|
| m7398 | L1: `StoreRecorder::record_exit_failed` as two writes, the failure last | killed by the production-chain test (banner overwritten) | KILLED ran=1: whole-banner assertion, `tests/session_recorder.rs:503` (`lastError` is the spawn failure text) |
| m7399 | L1: `RunEndRecorder` hands the inner recorder a plain exit | killed at the event kinds, the banner stays right | KILLED ran=1: `tests/session_recorder.rs:512`, kinds `["manager_exited_with_live_workers"]` against `[spawn_failed_no_pid, manager_exited_with_live_workers]` |
| m7400 | L2: `ROLLBACK TO` dropped (RELEASE only) | killed by both partial-archive tests | KILLED ran=9, failed=2: `a_refused_banner_...` (:236, the event survives) and `a_refused_board_read_purge_...` (:248, the stamp survives) |
| m7401 | L2: no savepoint around the archive, the error only logged | the same two | KILLED ran=9, failed=2: the same two assertions |
| m7402 | L5: lastError first, the archive, then the failure's event (banner last, only the event order swapped) | exactly the events-order test | KILLED ran=3, failed=1: `a_kept_visible_manager_whose_spawn_failed_files_the_failure_event_before_...` (:181) alone, the banner test and the worker test stay green. **The first spec of this id also dropped the `lastError` write**, so `an_archived_session_whose_spawn_failed_...` fell too (`box8-mutants-store.txt`); that run is kept as written and the spec was corrected |
| m7403 | L6 (the spare id): only the `lastError` write back under `?` | exactly the refused-`lastError` test | KILLED ran=9, failed=1: `a_refused_last_error_leaves_the_event_the_exit_row_and_the_archive` (session_exit.rs:201) |
| m7405 | L6: the whole spawn-failure write back under `?` | both refused-write tests | KILLED ran=9, failed=2: `a_refused_last_error_...` (:201) and `a_refused_spawn_failure_event_...` (:187) |
| m7406 | L9: an exited, unarchived worker is published to the hub as a remove | killed at the new `stuck` frame, earlier frames pass | KILLED ran=1: `tests/boot_order.rs:1958` (`session:remove` against `session:upsert` of `stuck`) |
| m7369 | F1 re-spec as a true MOVE: with a failure the archive runs BEFORE the failure write, no second archive | both order tests | KILLED ran=3, failed=2: the whole-banner test (`lastError` is `spawn failed`, :170) and the events-order test (:181). The `:170` assertion is now proven by a mutant that moves the archive. |

Round 1's `m7344`, `m7363`-`m7368`, `m7370` (`box5-mutants*.txt`) were killed at `0dd157033` and were NOT re-run at this tip. The `m7370` spec's `old` text no longer exists (the savepoint code moved into `repo::best_effort`); `m7400` and `m7401` replace it.

What the new tests do NOT cover, by name:
- `a_kept_visible...` whole event detail (`projectId`, L9): no assigned mutant removes the stamp, so it is a strengthening checked only by reading (round 1's `box3-test.txt:4955` shows the store does stamp it).
- `spawn::run_end::tests::the_failed_exit_is_forwarded_as_one_write_and_skipped_exactly_when_the_exit_row_is` (the unit twin of m7399) and the three converted `session_recorder.rs` tests (spawn-failure signal, failed write signals nothing, failure row text) have no mutant of their own in this round.
- In `a_refused_board_read_purge_leaves_the_worker_unarchived_and_its_board_read` the `archived_at` assertion is the discriminating one (m7400 and m7401 fall on it). The last assertion, that the board read survives, is a precondition and cannot fail: the trigger refuses the delete whatever the rollback does. It is kept as documentation and is labelled so in the test.
- No new test was run red against `ebd72854c`; each new check is shown by the mutant named above instead (several cannot compile against that tip: the trait default is gone).

## Windows

- **Round 1 evidence (NOT the round 2 tip)**: collected from staged downloads, the `windows-round1-*` folders, logs `collect-round1-cargo.txt`, `collect-round1-scn.txt`. `judge-run/b9aa2-cargo` (snapshot `7e18b5ded3d3b2732303287c152ab0e77eab173f`, run 49101663712): `windows-cargo EXIT=0`, 33 passed, 0 failed, symlink/junction probes ok. `judge-run/b9aa2-scn` (snapshot `7b616ebe4e7344f64c1d1ae8fd0697412ad092c5`, run 49101724893): `windows-scenarios EXIT=0`. They cover the round 1 tip, not the round 2 code.
- **Pre-fix evidence** (`cb544f3e6` only): `windows-prefix-cargo/` (run 49093342273, EXIT 0, 17 passed) and `windows-prefix-scn/` (run 49093407750, EXIT 0, 43 checks).
- **Round 2 (Windows, GREEN)**: collected through gated-run with `--snapshot` (`collect-round2-cargo.txt`, `collect-round2-scn.txt`; folders `windows-round2-cargo`, `windows-round2-scn`). The snapshots are trial `a9c1a838cc4b86fb157064f90b49dfe21ac07d8a` (`0a7df4700` onto `rust-port` `dac66d82f`, so these runs carry the round 2 code but not the final-round crate edits below):
  - `judge-run/b9aa3-cargo`, snapshot `a5b3bc1b3d11113bb1b16d313db6df65f0e9ab18`, run 49111280406: `windows-cargo EXIT=0`, 39 passed, 0 failed, all 16 expected tests present (`complete=yes`), symlink/junction probes ok. The request is `request-cargo.json` (loom-store, loom-session, loom).
  - `judge-run/b9aa3-scn`, snapshot `35ab41578cacdd3bbcc263f007e0fec7241c87ec`, run 49111344211: `windows-scenarios EXIT=0`, r13 x2 + r11-3 3/3 green, 43 checks, 0 skipped.
- **Final round (P4-P6 crate edits, comments and test messages in `exit_archive`, `repo::best_effort(name: &'static str)`)**: Windows is NOT run on the final tip. `request-cargo-3.json` (loom-store; 15 expected tests: `exit_archive::tests` and `session_exit::tests`) validates, with the other two requests (`validate-requests-5.txt`; earlier outputs kept: `-3` refused a 20-name request, `-4` is the round 2 one). The Lead pushes the snapshot.

## Not done

- `reconcileNeverStartedRecycleSuccessor`: card e8ab03b2.
- Windows for the final tip (`request-cargo-3.json`), the full judge, the TS reference, macOS.
- The leftovers `b9aa738d-mutants2-18334`, `b9aa738d-scen-rust-14143` and `b9aa738d-tmp` under `~/loom-judge` on the box are from the earlier worker's runs (11:11 and 11:29), not removed; this round removed its own aborted `b9aa738d-clippy-29197`.
