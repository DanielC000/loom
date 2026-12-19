# 717db802 (P8-5 3c-4b-3, P2a): derive the crash-orphaned sessions at the Rust boot

Scope and verdicts: `docs/decisions/717db802-derive-crash-orphaned-sessions-at-boot.md`. Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of a committed tip). This Windows host ran only RAM-gated `cargo check -j 2 -p loom -p loom-store --all-targets` (EXIT=0, scratch output). The Windows `cargo test` leg is the Lead's: `request-cargo-1.json` (16 full expectTests, `loom` and `loom-store`, both OSes), committed here for the Lead to push; NO Windows result exists yet and none is claimed.

## Box legs (fmt, clippy, test and xtask at commit `e01ee14c7`; `mutants-1.txt` at `7efa8ceb2`; `mutants-2.txt` and the scenario legs at `b3003670c`; `git diff e01ee14c7 b3003670c -- crates` is empty, only judge files and docs differ)

| Log | Result |
|---|---|
| `fmt-1.txt` | EXIT=0. The FIRST fmt run (EXIT=1, 14 rustfmt hunks in `recover/halted.rs`, `recover/settle.rs` and `tests/boot_order.rs`) was written to scratch and is not committed; the hunks were applied by hand and this is the re-run |
| `clippy-1.txt` | EXIT=0, `cargo clippy --workspace --all-targets --locked -- -D warnings` |
| `test-1.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`: 3782 passed, 0 failed. The new tests (`recovery::*` 8, `recover::awaiting::tests` 6, `lineage::tests` 6, `session_parked::tests` +3) are in it; counting them per name is the Lead's step |
| `xtask-1.txt` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-1.txt` | m6754, m6756, m6757, m6758, m6759 KILLED, each with a green control; m6752, m6753, m6755 BAD-SPEC (their multi-line `old` used LF, but the box's `git archive` is CRLF). Kept as the first run |
| `mutants-2.txt` | m6752, m6753, m6755 KILLED with `\r\n` specs (`mutants.json` at the tip) |
| `scen-rust-1.txt`, `scen-ts-1.txt` | the four scenarios below |

## Mutants (m6752-m6759, `mutants.json`; `judge/runs/cc7649ae/mutate.mjs`)

| Id | Mutant | Killing test (all in `crates/loom/tests/boot_order.rs` unless stated) |
|---|---|---|
| m6752 | the early recycle reconciles run after `session_recover_stale` | `recovery::the_early_settle_reconcile_runs_before_the_stale_reconcile_so_the_derivation_sees_the_corrected_lineage` |
| m6753 | the backfills run after `session_recover_stale` | `recovery::the_archive_backstop_spares_a_parked_worker_and_a_run_and_the_backfill_never_touches_a_session_about_to_be_recovered` |
| m6754 | the derivation keeps a worker whose task is on the terminal lane | `recovery::the_derivation_keeps_exactly_the_workers_and_managers_a_crash_recovery_may_resume` |
| m6755 | `is_durably_resumable` ignores a missing working directory | `recovery::each_pending_settle_lands_in_its_own_bucket_and_a_row_that_fails_aborts_nothing` |
| m6756 | the derivation keeps a parked worker | `recovery::the_derivation_keeps_exactly_the_workers_and_managers_a_crash_recovery_may_resume` |
| m6757 | the derivation keeps a worker with a recycle successor | same |
| m6758 | a `blocked` report does not await review | `recover::awaiting::tests::the_latest_done_or_blocked_report_awaits_review` (lib) |
| m6759 | the archive backstop archives a parked worker | `recovery::the_archive_backstop_spares_a_parked_worker_and_a_run_and_the_backfill_never_touches_a_session_about_to_be_recovered` |

All eight ids were used; none returned. NOT mutated: `store::lineage` (covered by its own six unit tests, never mutated), the halted early pass, the held backfill. Those are claims of the tests, not of a mutant.

## Judge scenarios on the code this card touches (`scen-rust-1.txt`, `scen-ts-1.txt`, commit `b3003670c`)

| Scenario (id prefix) | TS | Rust | Why Rust cannot pass yet |
|---|---|---|---|
| `worker-crash-inside-the-parks-stop-window-resumes-...` (b1-park-r3-crash) | PASS | FAIL in setup | no session-start route (`session start failed 404`); the twin's resume is the executor, card 579bb935 |
| `db-recycle-boot-a-silent-successor-with-a-resumable-predecessor-hands-the-fleet-back-...` (b1-db-r18-strand) | PASS | FAIL in setup | same; its assertions need the late phase, card e004f55a |
| `db-recycle-boot-a-silent-successor-and-a-predecessor-without-a-transcript-leaves-the-fleet-stranded-...` (b1-db-r18-strand) | PASS | FAIL in setup | same; the `[loom:orphaned-fleet]` banner is stamped by the late phase, card e004f55a |
| `db-recycle-resolved-a-halted-successor-resumed-after-a-crash-with-its-alert-still-open-...` (b1-db-r17-resolved) | PASS | FAIL in setup | same; files `recycle_fleet_resolved` from the late phase's observer, card e004f55a |

TS 4/4 green (34 checks); Rust 0/4, every failure in the scenario's own setup, before anything of this card runs. So the Rust result is NOT coverage of P2a: **no judge scenario exercises P2a's code on Rust today**, and the halted scenarios (`b1-db-r11/r13/r14/r17-halted`) also need a session-start route, the recycle service and the late phase; they were not run. The boot behaviour of this card is covered by the `boot_order::recovery::*` tests through the real `boot::prepare`.

## Not covered by any check here

- Windows: no run. The new tests plant rows by SQL and a transcript file under the home; the code is path-agnostic (`Probes`), but that is an argument, not a run.
- The executor, the nudges and the late phases (cards 579bb935, e004f55a): not built, so not tested.
- A real engine, a real session start, a real crash: none (the Rust daemon starts no session yet).

## Process notes

Edit/Write only for files, except: one `rm -f` of a scratch marker chained with `&&` in a command (before the mutants-2 run); `cat`/`ls`/`grep`/`sed -n` reads. No git network command.

## Fix round (RPR 72b781e7), tip `0a7a1891f` for every box leg below

Changes: the halted boot rules are planted and pinned (stale marker by successor with the event pass still acting; stale by a newer halt naming another successor; no alert / another successor's alert / a newer resolved event never reach `pending_resolution`); a lineage test for a halt filed by the session for another seat; a refused (codex) dead-stamped worker keeps its stamp and stays derived; the archive backstop now snapshots the transcript (parked worker included, a failed copy aborts nothing); `short` reuses `loom_session::short`; docs state the exact marker clears. NOT done: `parked_session_for_task` through `is_worker_parked` (refused, see the record: `claim_builder` needs the unreadable-events read to fail).

| Log | Result |
|---|---|
| `fmt-2.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt` | EXIT=0 each, same commands as round 1, fresh `git archive` of `0a7a1891f`. An earlier attempt ran two chains at once by my mistake, on commit `3bab7662b` (before the fmt hunks and the `parked_session_for_task` revert); its logs, restored byte-identically from the commit that held them, are `*-superseded-3bab7662b.txt`: `fmt` EXIT=1 (the hunks were applied in `0a7a1891f`), `test` EXIT=101 with `claim_builder::a_store_that_cannot_answer_refuses_the_start_instead_of_passing_it ... FAILED` (the red that made me revert the `parked_session_for_task` refactor), and each file holds two interleaved runs of the doubled chain. The `-2` logs are the single clean run on `0a7a1891f` |
| `mutants-3.txt` | m6780 (stale marker needs the second shape), m6781 (alert check), m6782 (stale marker not in `handled`), m6783 (lineage halt filter), m6784 (codex dead-stamp not re-verified), m6785 (no snapshot): all KILLED, each with a green control. m6752-m6759 not re-run: none of their `old` texts is touched |
| `ci-r1/` | the Lead's Windows + Linux `cargo` run on tree `f6825aea` (downloaded run collected byte-identically with `collect.mjs --tree`): both OS EXIT=0, 33 passed. It predates this round's tests |
| `request-cargo-2.json` | the Windows request for the new and changed tests (14 expected); to be pushed by the Lead |

Not covered: Windows has not run the new tests (the snapshot test copies a file and renames over a missing target, with a file standing where a directory is wanted; that last shape is the one to watch on Windows). The 8 original judge scenarios are unchanged and still red on Rust for the reasons above.

## Final round: snapshot confinement, mtime guard, shared park clause

Code tip for the legs is `dab24e5ec` (clippy-3, test-3, xtask-3, mutants-4). `fmt-3.txt` is EXIT=1 on it: one `pub use` line out of rustfmt order in `loom-gateway/src/lib.rs`; the move is the only code change since (`ff95297de`, `git diff dab24e5ec ff95297de -- crates` is that one line) and `fmt-4.txt` is EXIT=0 on it.

| Log | Result |
|---|---|
| `clippy-3.txt`, `test-3.txt`, `xtask-3.txt` | EXIT=0 on `dab24e5ec` (`LOOM_TEST_NO_SKIP=1 cargo test --workspace`) |
| `mutants-4.txt` | m6802 (mtime guard deleted) and m6803 (`>=` flipped to `<=`): KILLED by `the_archive_backstop_refreshes_an_older_snapshot_and_leaves_a_newer_one`, green control |
| `ci-r2/` | the Lead's Windows + Linux run 48517899632 of tree `8f27da05`, collected with `--tree`: both OS EXIT=0, 28 passed |
| `request-cargo-3.json` | the Windows request for this round (15 expected tests) |
| `*-superseded-3bab7662b.txt` | restored logs of the doubled chain, see the fix-round table |

Changes: the snapshot writer and the archive reader share `loom_gateway::archive_snapshots::confined_path`; `snapshot_transcript` skips a codex row; `parked_session_for_task` and `is_worker_parked` share one `parked_clause` (the `claim_builder` fail-closed test stays green on both OS legs of the box).

Not covered: `the_archive_backstop_never_writes_through_a_link_out_of_the_archives` is `cfg(unix)` (ran in the box `test-3.txt`, not on Windows, so it is not in the Windows request). No mutant was run against the confined path itself or the codex skip; the link test and the existing gateway link tests are the claim, not a kill. `is_worker_parked` now answers false for an id with no session row (the reference answers from events alone).

## Combined-tree run (`ci-r3/`)

`ci-r3/` is the Lead's Windows + Linux `cargo` run 48521381378 of `request-cargo-3.json` on the trial merge `838311cf7` (this branch's `e23aa6192` plus rust-port `448223380`), tree `62546f24`, collected with `--tree`: 15/15 expected tests ok on both OS, 0 failed. This branch's final merge of `448223380` has tree `62546f24` too; `git diff 62546f24 HEAD -- crates Cargo.lock` is empty.
