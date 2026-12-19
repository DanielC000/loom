# 579bb935 (P8-5 3c-4b-3, P2b): recover the crash-orphaned workers and managers at the Rust boot

Scope, verdicts and deviations: `docs/decisions/579bb935-crash-recovery-executor.md`. Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of a committed tip, `LOOM_TEST_NO_SKIP=1` on the test legs). This Windows host ran only RAM-gated `cargo check -j 2 --locked --workspace --all-targets` (EXIT=0, scratch output). **No Windows `cargo test` result exists and none is claimed**: the Lead's request is `request-cargo-1.json` (16 full expectTests, `loom` and `loom-gateway`, both OSes).

## Box legs

Two tips. `1f8a957b2` carried the first full set; `7c6d24794` added one test-only commit (the task test now also pins that a stop before the gateway is up files nothing, because m6808 survived the first one) and re-ran clippy, test, xtask, m6808 and the scenarios. `git diff 1f8a957b2 7c6d24794 -- crates` is that one test file.

| Log | Tip | Result |
|---|---|---|
| `fmt-1.txt` | `19798238e` | EXIT=1, 18 rustfmt hunks; applied by hand. Kept (red) |
| `fmt-2.txt` | `1f8a957b2` | EXIT=0 |
| `clippy-1.txt`, `test-1.txt`, `xtask-1.txt` | `1f8a957b2` | EXIT=0 each; test: 3843 passed, 0 failed |
| `fmt-3-red.txt` | `3530b514b` | EXIT=1, one hunk in the new task test; applied by hand. Kept (red) |
| `fmt-4.txt` | `7c6d24794` | EXIT=0 |
| `clippy-2.txt`, `test-2.txt`, `xtask-2.txt` | `7c6d24794` | EXIT=0 each; `cargo test --workspace`: 3843 passed, 0 failed (summed from the `test result:` lines) |
| `fmt-5.txt`, `clippy-3.txt`, `test-3.txt`, `xtask-3.txt` | `bdf29c796` (forward merge, below) | EXIT=0 each; `cargo test --workspace`: 3939 passed, 0 failed (summed from the `test result:` lines) |
| `mutants-1.txt` | `1f8a957b2` | m6809-m6817 KILLED, each with a green control; **m6808 SURVIVED** (see below) |
| `mutants-2.txt` | `7c6d24794` | m6808 KILLED, with a green control |

Counted per name in `test-2.txt` (`... ok`): `recover::execute::tests` 18, `recover::task::tests` 5, `recover::nudge_text::tests` 7, `recover::nul_scan::tests` 3, plus the three single tests named in the request (`a_crash_recovery_over_the_real_service_...`, `a_codex_row_is_refused_by_name_never_retried_...`, `the_crash_recovery_runs_after_the_serve_is_accepting_and_not_in_prepare`) and `resume::error::tests::only_the_identity_free_resume_refusals_survive_the_reason_redaction`.

## Forward merge of rust-port `d8276c32d` (cards eae46e99, 5e19f155)

`e48957e62` merged `d8276c32d` into this branch as a merge (no rebase); the text merge was clean. The merged tree did not compile: `BOOT_ORDER: [(Step, Port); 31]` in `crates/loom/src/boot.rs` held 32 entries once 5e19f155's `ObserveSecretKeyHealth` and this card's `RecoverCrashOrphans` were both in it (E0308). `bdf29c796` sets the length to 32; the order was already right (`ObserveSecretKeyHealth` after `OpenStore`, `RecoverCrashOrphans` last, `Port::InServe`). `docs/boot-order.md` already labels the rows 8a and 23 and `docs/cutover-notes.md` carried one stale step count (the 5e19f155 section's "`BOOT_ORDER` has 31 steps", rewritten in the hardening round); `docs/boot-order.md` states none; the `boot_order.rs` tests (the ported-step trace, and the one pinning `RecoverCrashOrphans` last) pass unchanged on the merged tip. `build-matrix.mjs` regenerated `judge/TRACEABILITY.md`; its `--check`, `map-b1.mjs --check`, `scenario-step.mjs --check` and `check-port-steps.mjs` are clean.

**The Windows run on the first trial tree (the Lead's run 48535032657, E0308 on both OSes) was a compile failure caused by the `BOOT_ORDER` length, not a test result.** It says nothing about the code; the Windows request is to be re-pushed on the merged tip.

The mutants were not re-run: `--check-finds` as a read-only count of each `old` text in its file (CRLF folded) gave exactly 1 for all ten (m6808-m6817) on the merged tip, so `mutants-1.txt` and `mutants-2.txt` still stand for the same code shapes.

## Hardening round (Lead gen 549): per-attempt re-check, panic isolation, stop test

Code: `c9a18857e` (re-check, isolation, tests), `ec5173e47` (two fmt hunks and the seeded open task, below), `5a60829f4` (mutant spec). Decision record and `docs/cutover-notes.md` carry the new divergences. This host ran no cargo; the box compiled first.

| Log | Tip | Result |
|---|---|---|
| `check-1.txt` | `c9a18857e` | `cargo check --workspace --all-targets --locked` EXIT=0 (the first compile of the new code) |
| `fmt-6.txt` | `c9a18857e` | EXIT=1, two rustfmt hunks (an import order in `task/tests.rs`, one `match` arm in `task.rs`); applied by hand. Superseded, kept red |
| `clippy-4.txt`, `xtask-4.txt` | `c9a18857e` | EXIT=0; superseded by `-5` |
| `test-4.txt` | `c9a18857e` | **EXIT=101, 1 failed of 505 in the `loom` lib**: `a_crash_recovery_over_the_real_service_...`. The new re-check reads the worker's task and that fixture named task `t1` without a row, so the real recheck barred it ("task gone"). The fixture now inserts the open task; the check is right (the derivation never picks a worker whose task is missing). Superseded, kept red |
| `fmt-7.txt`, `clippy-5.txt`, `test-5.txt`, `xtask-5.txt` | `ec5173e47` | EXIT=0 each; `cargo test --workspace`: 3946 passed, 0 failed |

The `-4` logs came from two overlapping `gated-run` loops started by mistake (the first looked dead and I started a second); `fmt-6`, `clippy-4`, `test-4` and `xtask-4` may therefore hold output of both and are not cited for anything but the red above, which `-5` fixes.

### Mutants m6818-m6823 (`mutants-hardening.json`, `mutants-3.txt`, run on `5a60829f4`, code identical to `ec5173e47`)

The predicted killers were chosen before the run but not committed before it, so that column is a claim of the worker, not a record. All six KILLED, each control green (`recover::execute::tests::` ran=22 failed=0, the other four filters ran=1 failed=0).

| Id | Mutant | Predicted killer | Result |
|---|---|---|---|
| m6818 | `Guarded::bar` never asks the store | the task-landed and manager-stopped executor tests | KILLED, 3 failed (the retry test also depends on it) |
| m6819 | the bar is asked before attempt 1 only | `a_human_stop_between_an_attempt_and_its_retry_ends_the_retries` | KILLED, 1 failed |
| m6820 | the attempt runs inline, no `tokio::spawn` | `a_resume_that_panics_is_that_workers_failure_and_the_pass_goes_on` | KILLED |
| m6821 | `stop` discards a `JoinError` | `a_pass_that_ends_abnormally_is_logged_by_the_stop_and_not_discarded` | KILLED |
| m6822 | `stop` aborts the pass after its bound | `a_stop_never_cuts_an_attempt_in_progress_short` | KILLED |
| m6823 | the real recheck ignores `worker_retired` | `boot_order::the_recheck_reads_the_task_the_manager_and_the_stop_fresh` | KILLED |

NOT mutated: the real recheck's task and manager reads (the same real-store test asserts them, but no mutant removes them); the `Guarded` wiring covers them only through the fake store. The drop-guard in the held future cannot see an `abort()` any more, because the attempt now runs on its own task: the stop test therefore asserts the PASS survives (the manager summary appears after the held attempt is released), and the guard asserts the attempt is not dropped by the stop. Also in this round: the nine reference allowlist literals (`resume-nudge.ts:123-139`) are typed out in `the_nine_reference_reasons_pass_the_redaction_verbatim`; no mutant (the existing m6817 covers the allowlist).

## Fix round (fix-range RPR a2e35319: one MAJOR)

The MAJOR: the recheck barred a worker whose task has a `merged_sha`. `merged_sha` is sticky (TS never nulls it, and a card moved out of done gets a new worker), and TS decides by the terminal COLUMN only, as `orphans.rs` does; the clause is gone and `the_recheck_...` now asserts W4 (merged, open column) is NOT barred. Also: a missing session row has its own reason, the two copies of the resume-task-failed text share `RESUME_TASK_FAILED`, the vacuous drop-guard asserts are removed from the stop test, the PARKED and RECYCLED arms are tested through the real store (W5, W6), and the docs name the manager-resurrection residual, the restart-pass panic change (record 0a9c4778) and the corrected step-count sentence. `request-cargo-1.json` gains the filter `recovery::the_recheck` and seven expected tests (the five hardening tests, the real-store test and the nine-literal test); it is my best reading, since the card's t2 text does not list the filters, so the Lead's pushed 8-filter version stays authoritative.

| Log | Tip | Result |
|---|---|---|
| `check-2.txt`, `clippy-6.txt`, `test-6.txt`, `xtask-6.txt` | `9ac1d2f11` | EXIT=0 (test: the new tests pass) |
| `fmt-8.txt` | `9ac1d2f11` | EXIT=1, two rustfmt hunks in `boot_order.rs`; applied by hand. Superseded, kept red |
| `fmt-9.txt`, `clippy-7.txt`, `test-7.txt`, `xtask-7.txt` | `8ac1471e9` | EXIT=0 each; `cargo test --workspace`: 3946 passed, 0 failed |
| `mutants-4.txt` | `8ac1471e9` | m6851 (park arm removed), m6852 (successor arm removed), m6853 (the `merged_sha` clause re-added): all KILLED by `the_recheck_reads_...`, control green (ran=1, failed=0) |

The predicted killers (W5, W6, W4 asserts of that one test) were chosen before the run, not committed before it. `9ac1d2f11` differs from `8ac1471e9` only by the two formatting hunks.

## Hosted Windows and Linux runs (`request-cargo-1.json`, collected by the Lead's pushes)

| Folder | Run | Trial tree | Result |
|---|---|---|---|
| (t1, no folder) | 48535032657 | first trial merge | compile failure on both OSes (E0308, the `BOOT_ORDER` length), not a test result; see the forward-merge section |
| `remote-cargo-t2/` | 48547407547 | `1ba9ccb92fa9aa136daf3b5c61da7a3170cde3e1` | EXIT=0 on windows and linux, 60 passed 0 failed each, all 16 expectTests ok. **SUPERSEDED by t3**: the crates changed after it (the fix round) |
| `remote-cargo-t3/` | 48556110456 | `381fa82c6f81f08313deeba8412650122bd78587` (trial merge onto rust-port `469831616`) | EXIT=0 on windows and linux, 60 passed 0 failed each, all 16 expectTests ok |

`collect.mjs --tree` checked each folder against its trial tree. t3 is the Windows result that stands for this card's code.

## Mutants (m6808-m6817, `mutants.json`; `judge/runs/cc7649ae/mutate.mjs`)

All ten ids used; none returned. Every `old` is a single line (the box's archive is CRLF).

| Id | Mutant | Killed by |
|---|---|---|
| m6808 | a stop before the gateway is up no longer ends the task | `recover::task::tests::a_stop_before_the_gateway_is_up_ends_the_task_without_a_resume_even_if_it_opens_at_once`. The FIRST version of that test asserted only "no resume" and the mutant SURVIVED: the pass's own cancel check also refuses every resume, so the test could not tell the two apart. The fix asserts no `crash_recovery_nul_filled` event was filed either (that append runs before the pass's cancel check); `mutants-2.txt` kills it |
| m6809 | a manager's usage hold is ignored | the parked-manager tests (2 failed) |
| m6810 | a task-claim skip counts as a failure | `a_worker_refused_by_the_task_claim_is_counted_nowhere_and_a_real_failure_is_named` |
| m6811 | a parked worker is nudged | `a_parked_worker_is_resumed_and_listed_but_never_nudged` |
| m6812 | a done report awaiting review gets the continue-nudge | `a_done_report_awaiting_review_gets_no_continue_nudge_and_a_blocked_one_gets_its_own` |
| m6813 | a consolidated manager is resumed | `a_retired_manager_is_never_resumed_and_a_consolidated_one_is_not_attempted_...` |
| m6814 | a retired manager is resumed | same |
| m6815 | a clean stop files NUL findings | `a_clean_stop_neither_files_nor_names_a_nul_finding` |
| m6816 | a codex row is no longer refused by name | `resume::tests::fleet::a_codex_row_is_refused_by_name_...` and `recover::execute::tests::a_codex_row_is_refused_by_name_...` |
| m6817 | the reason allowlist passes everything | `resume::error::tests::only_the_identity_free_resume_refusals_survive_the_reason_redaction` |

NOT mutated (claims of the tests only): the manager-before-workers order, the guarded `manager_crash_resume_failed` append, the manager-park read BEFORE the resume (the test `the_park_is_read_before_the_resume_...` exists but no mutant moves the read), the nudge texts (byte literals), the cancel check after a failed attempt (that is `resume_fleet`'s, pinned by its card 0a9c4778 tests), `main.rs` wiring (no test builds `main`).

## Judge scenarios on the code this card touches (`scen-rust-1.txt`, `scen-ts-1.txt`, commit `7c6d24794`, the 20 scenarios of the six card files)

| Target | Result |
|---|---|
| ts | 20/20 green, 145 checks |
| rust | 0/20 green. **19 fail in the scenario's own setup with `session start failed 404: {"error":"not found"}`** (`Ctx._startOnce`, `judge/lib/runner.mjs:143`): the Rust daemon has no session-start route, so no scenario that needs a live session before the crash can reach P2b's code. The twentieth, `resume-doc-boot-snapshot-also-copies-every-platform-lead-resume-doc-...`, fails differently (the archive copy of the Lead resume docs: expected one copy, got none); it does not touch this card's code, and it is RED AT THE PARENT `45762741e` too (`scen-rust-parent.txt`), so it is not caused by this card |

So the Rust judge result is NOT coverage of P2b: **no judge scenario exercises the executor on Rust today.** Named gaps, failing setup line `session start failed 404` each: `worker-boot-recovery-after-a-crash-...` (b1-park-r2-boot), `worker-crash-inside-the-parks-stop-window-...` (b1-park-r3-crash), the six `db-recycle-resolved-*` (b1-db-r17-resolved; the resumed-after-a-crash one also needs the late phase, e004f55a), the two `db-recycle-boot-*` (b1-db-r18-strand; late phase, e004f55a), the five `db-task-claim-*` (b1-db-r19-task-claim), `crash-recovery-says-daemon-restarted-...` and the graceful-stop / periodic-snapshot scenarios (b1-fsgit-r12-lead-and-ticks). The executor's behaviour is covered by `recover::execute::tests` (scripted resumer) and `resume::tests::fleet::a_crash_recovery_over_the_real_service_...` (real service, registry, prepare step and store; the fake pty backend never delivers a hook, so a pass that waited on one would hit the 60 s bound). `judge/port-steps.json` is unchanged (no scenario was added or changed): `node judge/traceability/scenario-step.mjs --check` prints `port-steps.json and the per-step counts in port-order.md are current (1274 scenarios)`.

## Not covered by any check here

- Windows on this host: no run. The hosted Windows and Linux runs are under "Hosted Windows and Linux runs" above.
- `main.rs`: no test builds it. The wiring's two facts are pinned by neighbours: `serve_listening` fires `ready` with no await before the first accept (code-read in `crates/loom-gateway/src/listener/mod.rs`; the listener tests wait for `ready` and then use the ports, but none asserts that the loopback listener answers a request immediately after `ready`, so "ready means accepting" is argued from the code, not tested), and the pass waits on it (`recover::task::tests::nothing_is_resumed_until_the_gateway_is_accepting`). The join before the sessions end is code-read only.
- A real engine, a real crash, a real session start: none.
- The `ready` signal reaching the task from a real gateway: not tested end to end (the task tests send it by hand).

## Process notes

Edit/Write only for file changes. One `Write` created a file named `nul.rs` (a reserved device name on Windows; `git add` refused it), which I removed with a single `Remove-Item -LiteralPath` through the `\\?\` prefix and renamed the module `nul_scan`. `cp` copied the box logs here byte for byte; `node packages/daemon/test/working-tree-eol-guard.mjs --fix` only rewrote line endings. No git network command; no `rm` chained.
