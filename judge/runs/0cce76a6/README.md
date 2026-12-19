# Card 0cce76a6: the schedule and wake tickers with the real pause and usage gates

All logs are judgebox (Linux) runs through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (a fresh `git archive` of a named commit, `--locked`, `nice 10`), one leg at a time, scrubbed. Windows is the request `request-cargo.json` (16 expectTests), pushed by the Lead; not run. Record: `docs/decisions/0cce76a6-orchestration-wiring.md`.

## Code tip

Code tip `43932fe1168434500cf7bb01c85343382b8466d8`; the commit after it (`d77467a46`) changes only `mutants.json`. Rust sources are identical between the two.

| Evidence at the code tip | Log |
| --- | --- |
| `cargo check --workspace --all-targets` (first compile, at `9d9289a3b`) | `check-1.txt` |
| `cargo fmt --check`, EXIT=0 | `fmt-2.txt` |
| `cargo clippy --workspace --all-targets -D warnings`, EXIT=0 | `clippy-3.txt` |
| `cargo test --workspace --no-fail-fast`, 5180 ok, 0 failed, EXIT=0 | `test-2.txt` |
| `cargo xtask ci`, EXIT=0 | `xtask-1.txt` |

Failure records kept, not evidence of the tip: `fmt-1.txt` (rustfmt hunks in the first version of the new tests and `main.rs` imports, fixed), `clippy-1.txt` (`new_without_default` on `PauseLatch::new`, fixed with an `#[expect]` that keeps `new` the only constructor), `test-1.txt` (see below).

## Mutants (`mutants.json`, run by `judge/runs/cc7649ae/mutate.mjs`)

`mutants-1.txt` (w01-w04), `mutants-2.txt` (w06-w09; its w05 was BAD-SPEC: the box checkout is CRLF, so a multi-line `old` needs `\r\n`), `mutants-3.txt` (w11, w12; its w10 and w13 BAD-SPEC for the same reason), `mutants-4.txt` (w05, w10, w13, w14), `mutants-5.txt` (w15-w17). Every mutant is KILLED with its control green:

| Mutant | Killed by |
| --- | --- |
| w01 scheduler started without gates | `orchestration::tests::an_enabled_runner_with_the_gates_starts_fires_...` |
| w02 wake ticker never runs | `a_due_wake_resumes_its_session_and_is_delivered_through_the_wiring` |
| w03 status says running whatever the runner | `a_disabled_runner_starts_nothing_while_the_wake_ticker_still_runs_and_the_status_says_so` |
| w04 status says not running | `an_enabled_runner_with_the_gates_starts_fires_...` |
| w05 wake ticker stopped before the runner | `the_wake_ticker_ends_after_the_schedule_runner` |
| w06 the stop never cancels the wake ticker | `an_enabled_runner_with_the_gates_starts_fires_...` (host still held after the stop) |
| w07 wake ticker starts before the recovery ends | `the_wake_ticker_waits_for_the_recovery_to_end` |
| w08 private latch for the scheduler's gates | `a_pause_holds_a_due_schedule_and_the_resume_releases_it` |
| w09 private latch for the gateway context | `the_latch_the_gateway_mutates_is_the_one_every_other_consumer_reads` |
| w10 private latch for the recycler and the watcher | same test |
| w11 usage hold dropped from the wake path | `a_usage_limit_holds_a_due_wake_and_clearing_it_releases_it` |
| w12 an exiting session treated as running | `wake::tests::a_due_wake_for_a_session_whose_exit_is_being_written_waits_...` |
| w13 a pause check added to a plain wake | `park_wake::a_plain_wake_resumes_while_orchestration_is_paused` |
| w14, w16 the unconditional put-back (store op bypassed, or the plain insert) | `wake::tests::a_deferred_park_wake_is_not_resurrected_when_a_resume_ended_the_park_after_the_claim` |
| w15 the store's put-back ignores an ended park | `wakes::tests::a_parks_own_wake_is_not_resurrected_once_a_resume_has_ended_the_park` |
| w17 the registry never reports an exiting session | `an_id_whose_exit_row_is_pending_refuses_a_restart_as_exit_pending_on_both_paths` |
| private latch in `main.rs` (the recoverer) | `clippy -D warnings`: `use of a disallowed method loom_gateway::PauseLatch::new` (`clippy-private-latch.txt`) |

w01, w02, w05 and w07 are killed by a 30 s timeout of a test's own wait (a runner that never started never reconciles; a wake that is never delivered), not by a value assertion.

## Findings

- **`test-1.txt`: one failure in the first full workspace run**, `boot::tests::a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens` ("the refused boot released its claim", `boot.rs:504`). It passes alone at the parent (`parent-boot-test.txt`), alone at the tip (`mine-boot-test.txt`) and in the second full run (`test-2.txt`). Not shown red at the parent, so NOT called pre-existing: an unexplained flake under workspace load in code this card does not touch (`home_lock.rs`, card 4efe2dc4's area).
- **The judge scenarios cannot reach the wiring yet** (`scenarios-1.txt`, filter `db-scheduler-,pty-fired-schedule,pty-schedule-prompt`, 0 of 10 green): `POST /api/schedules` is 404 on the Rust binary (the schedule REST routes are not ported), a Platform session start is 501, and two scenarios fail in the judge's legacy-DB helper before any request. The parent commit gives the same 10 failures (`scenarios-parent.txt`), so the wiring changes none of them. They are the end-to-end check of this card once the schedule routes land; no scenario was edited or skipped.

## Not done

- The real `ParkWakeHost::presence` mapping of `Exiting` (`registry.is_exiting` then `Presence::Exiting`) is covered by the registry test and the scheduler-level test over a scripted host, not by a test of the real host over a real exit-pending registry. A mutant that makes the host never answer `Exiting` survives.
- Windows for the first round (`request-cargo.json`): run 49773355425 on snapshot `adc077a8c3bbc4aab644a4c4290aa348a45e6998`, GREEN on both OSes (`SUMMARY.txt`, `collect-win.txt`). That run predates round 2 below.
- Windows for round 2: `request-cargo-resumed.json`, run 49812901013 on snapshot `2622ea22e5fd0c93684c23bc52f2931a5910894f`, GREEN on both OSes (`r2/SUMMARY.txt`, `collect-win-r2.txt`, collected before round 3b).
- Weak kills (a 30 s event-wait deadline, not a value assertion): w02, and w05 (its wake is now inserted only after `scheduler_stopping` fires, so the kill is deterministic, but it still shows as a wake that never arrives). w07 is a value kill (`presences == 0`); w01r dies at `scheduler_running()` and w08 at `starts == 0`. w02 is a "never happens" mutant that an event-anchored wait can only see as the event not arriving.

## Round 3a box runs

- `test-6-VOID-disk-full.txt` is VOID: the box's disk was full (10 `Sqlite DiskFull` failures in `Store::boot`). It is not evidence of anything and is cited nowhere.
- The final-tip `test --workspace` runs and `xtask` are those of round 3b below (`test-10.txt`, `test-11.txt`, `xtask-4.txt`); the 3a tip's own were `test-8.txt`, `test-9.txt` and `xtask-3.txt`.

## Round 3a residuals, as they stand after round 3b

- The w05 anchor, the stop-order lift and the one-latch distribution are done (round 3b). What is left is named under "Not covered" in the round 3b section and in `docs/boot-order.md` row 20.
- The superseded-park-wake test anchors on a `cfg(test)` count of resumes that reached the resume gate (`gate_arrivals`), not on a sleep.

## Round 2: 15a obligation (a), `Started` vs `AlreadyLive`

Code tip `a745f2dc74d680b0a85e7144db95b5b9e41931c6` (after the forward-merge of rust-port at `94a430574`): `ResumeService::resume_outcome` returns `Resumed::{Started, AlreadyLive}` (`resume` is unchanged for every other caller), `WakeHost::resume` returns `WakeResume::{Resumed, Superseded}`, and a parked wake that lost the resume lock to another start queues no plan and sends no note (`Outcome::Superseded`, counted in `TickReport::lost`). A plain wake that finds its session already live still delivers its note.

| Evidence | Log |
| --- | --- |
| `cargo fmt --check` | `fmt-3.txt` |
| `cargo clippy --workspace --all-targets -D warnings` | `clippy-4.txt` |
| `cargo test --workspace --no-fail-fast`, run 1 and run 2, each 5196 passed, 0 failed | `test-3.txt`, `test-4.txt` |
| `cargo xtask ci` (at `1dde35e33`, which adds only `mutants.json` and logs) | `xtask-2.txt` |
| mutants w18 (resume reports `Started` for a live session), w19 (park wake still queues the plan), w20 (superseded wake still sends its note): all KILLED, controls green | `mutants-6.txt` |

Not covered: the real `ParkWakeHost::resume` is exercised for the lost-lock race with a held start; the same need in card 60b192b7's unpark is not touched.

## Round 3b

Code tip `f9626c259f898a48eaf5bfd606d8360bf034ef7d` (after the forward-merge of rust-port at `ed09d6766`, which carries 2f667dc3, 9b812231 and 478f1246). Later commits change only this folder.

What changed:

- **Forward-merge.** Three conflicts, resolved by reading both sides: `registry.rs` keeps both `is_exiting` and `held_ids`/`held_claim`; `resume.rs` keeps `resume_outcome` (returning `Resumed`) and the epoch the caller decided at (`decided_at`) beside it; `park.rs` keeps the `WakeResume` outcomes and threads `decided_at` into both resume paths (a halt on a plain wake is a `Deferred`, as is a start that waits). Two silent merge breaks found by `check-7.txt`/`check-8.txt` and fixed: `PauseLatch::new` lacked the new `kills` field, and `crash_surface.rs`'s `PauseControl` stand-in lacked `kill_epoch`.
- **One latch, handed out in one place.** `Orchestration::{claims, lifecycle, recoverer, wake_host}` are the only builders of the four latch consumers; `main` calls them. The resume rig's latch and claim builder come from an `Orchestration` too, so `wake_host(rig)` is the daemon's own wiring over the rig's latch (it used `PauseLatch::new` directly before; that was the non-discriminating control of RPR M2).
- **Plain wakes stay pause-exempt** (2f667dc3). `resume_plain` stamps `pause_exempt: true` and `decided_at`; only a kill-all refuses it.
- **Stop sequence lifted** out of `main` into `background.rs` (`ORDER`, `stop_in_order`, the real `Background`), pinned by `background::tests`. The three stop bounds moved with it.
- **n2:** `Tickers::scheduler_stopping()` is a token that fires when the schedule runner is told to end (the first step of the stop). The w05 test inserts its wake only after it fires, so a wake ticker stopped first has already ended and cannot deliver it.

New tests (`single-1.txt`: 68 passed over the families they sit in):

| Test | Covers |
| --- | --- |
| `park_wake::a_wake_decided_after_a_kill_all_that_was_lifted_resumes_a_parked_worker_and_a_plain_one` | the host decides at the epoch of the latch the claims read (RPR M2) |
| `park_wake::the_gateways_pause_latch_holds_a_parked_workers_wake_and_the_resume_releases_it` | now over the rig's own latch (it had a private one) |
| `park_wake::a_pause_that_lands_while_a_park_wake_waits_for_the_resume_lock_stops_it_spawning` | CR M1; the wait anchors on `gate_arrivals`, never a sleep |
| `orchestration::the_lifecycle_and_the_claim_builder_read_the_latch_a_kill_sets` | lifecycle and claims share the latch and its epoch |
| `orchestration::the_wake_ticker_ends_after_the_schedule_runner` | w05, anchored on `scheduler_stopping` |
| `background::the_background_ends_tickers_then_recovery_then_watcher_then_nudges_then_recycler` | the stop order |

| Evidence at the code tip | Log |
| --- | --- |
| `cargo check --workspace --all-targets` (at `7a728a71f`; `check-7.txt`, `check-8.txt` are the two red merge-break runs, kept, not evidence) | `check-9.txt` |
| `cargo fmt --check` (at `5d2ae839b`; `fmt-7.txt` is the red import order, fixed) | `fmt-8.txt` |
| `cargo clippy --workspace --all-targets -D warnings` (at `b2bfb2de1`, the final tip; `clippy-7.txt` is the same at `9b0533747`) | `clippy-8.txt` |
| `cargo test --workspace --no-fail-fast`, run 1 and run 2 with `LOOM_TEST_NO_SKIP=1` (the `test` leg now sets it on the box), each 5254 passed, 0 failed, EXIT=0 | `test-10.txt`, `test-11.txt` |
| `cargo xtask ci` | `xtask-4.txt` |

Mutants, each killed at the named assertion with its control green (`mutants-10.txt` .. `mutants-13.txt`; every line below was read at the panic site):

| Mutant | Killed at |
| --- | --- |
| w26 private latch for the wake host (production `Orchestration::wake_host`) | `park_wake.rs:289`, "the wake for w1 decided after the kill was refused" |
| w13r a pause check added to a plain wake at the host (w13 re-specified: its `old` text was the pre-merge signature) | `park_wake.rs:252`, "a plain wake for … was held by the pause" |
| w25 a plain wake loses its claim-level pause exemption | `kill_in_flight.rs:487`, "a plain wake resumes while orchestration is paused" |
| w27 a park wake's claim reads no pause | `park_wake.rs:164`, `expect_err("the pause landed before the wake's claim")` |
| w28 the stop order ends recovery before the tickers | `background/tests.rs:18`, the order `assert_eq` |
| w29 private latch for the claim builder | `orchestration/tests.rs:275`, epochs `(1, 0)` vs `(1, 1)` |
| w30 private latch for the recycler's lifecycle | `orchestration/tests.rs:274`, `is_globally_paused` |
| w05 wake ticker stopped before the runner (re-run) | `orchestration/tests.rs:82`, the wait for the wake's note (no longer racing the stop: the wake is inserted after `scheduler_stopping` fires) |
| w01r scheduler started without the gates (w01 re-specified for the stop-signal token; w01 reads BAD-SPEC in `mutants-11.txt`) | `orchestration/tests.rs:194`, `scheduler_running()` |
| w02-w04, w06-w12, w14-w24 re-run after the production changes (`mutants-11.txt`, `mutants-12.txt`) | all KILLED, controls green; their panic sites are as in the earlier rounds' logs |

Not covered, named:

- `Orchestration::recoverer` had no test at round 3b; round 3c closes it (below).
- The `Background` field-to-stage mapping in `background.rs` (which real part each stage ends) is not tested; only the order is. A mutant swapping what two stages end survives. Also unpinned: `main`'s `stop_in_order` call and its placement before `end_sessions_then_close_store`, and the `recovered:` argument of `Plan`.
- w13, w01 remain in `mutants.json` as superseded by w13r and w01r.
- The `test --workspace` runs on the box are Linux only; Windows for this round is `request-cargo-3b.json` (9 expectTests, both OSes), for the Lead to push.
- The 3a `test-N.txt` logs ran without `LOOM_TEST_NO_SKIP=1`; the two above did.

## Round 3c (RPR 833ae885 follow-ups)

Code tip `4ff61d6f1884c50c537a1e177f1cc7b5f2e92001`. The crash watcher's recoverer is the only pause gate on resuming a crashed manager (the claim's halt fact applies to workers only), so `kill_in_flight::the_crash_recoverer_is_held_by_the_latch_the_gateway_pauses` pauses through the gateway's latch (a manager's scope, then the global one) and asserts `Orchestration::recoverer(..).paused(..)` reads paused, then unpaused after each resume. `Background::tickers` now carries its `forced` signal with it (`Option<(Tickers, F)>`), so a stage can no longer skip the tickers for a missing signal. Docs: `docs/boot-order.md` row 20 now names the real residuals (the `stop_in_order` call and its placement, the `recovered:` argument, the stage-to-part mapping) and the plain-wake parity citations name the test that pins each level.

| Evidence | Log |
| --- | --- |
| `cargo fmt --check` | `fmt-9.txt` |
| `cargo clippy --workspace --all-targets -D warnings` | `clippy-9.txt` |
| filtered families (`park_wake::`, `kill_in_flight::`, `orchestration::tests`, `background::tests`, `wake::tests`), 69 passed | `single-2.txt` |
| `cargo test --workspace --no-fail-fast` with `LOOM_TEST_NO_SKIP=1`, one run, 5255 passed, 0 failed | `test-12.txt` |
| `cargo xtask ci` | `xtask-5.txt` |
| mutant w31 (private latch for the recoverer), control green, KILLED at `kill_in_flight.rs:502`, "the manager's own pause holds its resume" | `mutants-14.txt` |

## Windows runs of rounds 3b and 3c (both GREEN)

| Round | Request | Run | Snapshot | Source tip | Result | Collected |
| --- | --- | --- | --- | --- | --- | --- |
| 3b | `request-cargo-3b.json` | 49897503855 | `6b50456591489a89d406d8fdaa86cf80cdbb3e1f` | merge `391d14eaa` (rust-port `263f87e5a` + `963d07317`; crates equal `f9626c259`) | 9/9 expectTests ok on Windows and 9/9 on Linux; 68 tests passed, 0 failed on each | `r3b/`, `collect-win-r3b.txt` |
| 3c | `request-cargo-3c.json` | 49905163808 | `fc89a78b1283a8af8295ce4374f5c58cfc45fdeb` | merge `9a94ed8dd` (tree `6426c85a3`, rust-port tip `4e4706b1f`) | 10/10 expectTests ok on Windows and 10/10 on Linux; 69 tests passed, 0 failed on each | `r3c/`, `collect-win-r3c.txt` |

Both were collected with `collect.mjs --snapshot <sha>` through `gated-run`; the Lead's privacy grep was clean. The 3c Windows run is the Windows evidence for the code tip `4ff61d6f1` (the only commit after it in the 3c tip is this folder), including the recoverer test.
