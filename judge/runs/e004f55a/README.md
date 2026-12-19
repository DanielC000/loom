# e004f55a: the late recycle reconciles (evidence)

Every log is a box (judgebox, Linux) run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of the named commit). Windows has not run anything of this card: no cargo on this host. `request-cargo-1.json` is the Windows+Linux cargo request for the Lead to push.

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `fmt-1.txt` | 7c0063537 | 1 | RED record: 38 rustfmt hunks in the predecessor's code (cargo was never run before this) |
| `fmt-2.txt` | 107562e72 | 0 | hunks applied by hand |
| `clippy-1.txt` | 107562e72 | 101 | RED: `recycle_late.rs` helpers (`unwrap` on a lock, a blocking fs call) |
| `clippy-2.txt` | ab10be0e2 | 0 | |
| `test-1.txt` | ab10be0e2 | 101 | RED, two real failures: an unescaped quote in the test's own SQL helper, and the deferred settle hand-back calling resume on the predecessor twice, as TS does (the test expected one call; the second is a no-op in both daemons, so the port now makes one, see the cutover note) |
| `test-2.txt` | e6efffcc8 | 101 | one failure outside this card: `spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` ("the fixture never wrote its pid", a timing fixture). NOT shown red at the parent commit; `test-3.txt` is the same commit, green. Treat as a load flake until it recurs |
| `test-3.txt` | e6efffcc8 | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace`, 50 targets ok |
| `fmt-3.txt`, `clippy-3.txt`, `xtask-1.txt` | e6efffcc8 | 0 | |
| `fmt-4.txt`, `clippy-4.txt` | 5bafedee4 | 0 | the final code tip (it differs from e7f3ce3a9 only in docs and `judge/runs/`); `cargo test` was last run in full at e6efffcc8, and the one later code change, a test-only edit to `recycle_late.rs`, ran in `mutants-2.txt`'s controls |
| `mutants-1.txt` | ac978802e | 0 | m6854-m6856 BAD-SPEC (a multi-line `old` never matched in the archive, likely its line endings; respecified single-line); m6857-m6860 and m6862 KILLED; **m6861 SURVIVED**: no recovered test linked the dead successor to its predecessor |
| `mutants-2.txt` | e7f3ce3a9 | 0 | after the recovered test was given a linked successor and asserts the unlink: m6854-m6856, m6861, m6863-m6871 all KILLED, each control green first |

Fix round after the review (restored stranded banner text, one-call event+clear, retired-after-resume, role on the nudge intent, stop checks, `js_trim`):

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `fmt-5.txt` | 975d3689a | 1 | RED record: two hunks in the new tests |
| `clippy-5.txt` | 975d3689a | 0 | |
| `fmt-6.txt`, `test-4.txt`, `clippy-6.txt`, `xtask-2.txt` | 29770d197 (the code tip; `be4240561` adds only logs) | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace` green |
| `mutants-3.txt` | be4240561 | 0 | m6872-m6877 all KILLED, each control green first: the stranded banner text, the deferred successor retired right after the predecessor resumed, the settle marker clear inside the one-call finish, the platform role on the intent, the deferred loop's stop check, the stranded loop's stop check |

Records round (docs, a doc-comment move, and a private `append_and_clear` shared by the halted and settle finishes in `recycle.rs`): `fmt-7.txt`, `clippy-7.txt`, `test-5.txt` and `xtask-3.txt` at 57873fd71, all EXIT 0. m6874's `old` text (`tx.execute(CLEAR_SETTLE, ...)`) no longer exists after that dedupe, so the mutant was not re-run (its kill in `mutants-3.txt` was at the earlier shape).

`request-cargo-3.json` supersedes requests 1 and 2: 8 filters, 16 expected tests. `check-request.mjs` (output `check-request-1.txt`, against the tests `test-4.txt` shows passing) proves every expected test is selected and that every test the earlier requests expected, plus the tests the filters `the_settle_event`, `a_stop_before`, `a_deferred_` and `question_cancel::` select, stays selected. The filter STRINGS differ from the earlier requests' (8 cannot hold them all); the selection is what is a superset. Tests the earlier requests expected but this one does not list (for example the two `a_stop_after_the_deferred...` and stranded ones) are still selected and run, only not asserted by name.

`request-cargo-2.json` replaces `request-cargo-1.json` for Windows: its 8 filters select all 14 expected tests (request 1 never selected `a_store_failure_after_a_good_successor_resume_never_falls_through_to_the_predecessor`).

Final verdicts: m6854-m6877 all killed by an assertion (24 of 24). Not mutant-tested: the `js_trim` of the cancel reason (one new test pins U+FEFF) and the halted loops' stop checks (the tests `a_stop_after_the_halted_recovered_rows_...` and `a_stop_before_the_halted_recovered_rows_...` exercise them; no mutant was run on them in this round). Specs: `mutants.json`.

## Judge scenarios (`scen-ts-1.txt`, `scen-rust-1.txt`, `scen-rust-2.txt`, commit e5afbc49b)

| Scenarios | TS | Rust |
|---|---|---|
| `b1-db-r18-strand` (2: resumable predecessor, no-transcript predecessor), `b1-db-r17-resolved` (1) | PASS 3/3 | FAIL 0/3 in setup: `session start failed 404` |
| the eight `db-halted-recycle-*` (r11/r13/r14/r17 halted) | PASS 8/8 | FAIL 0/8 in setup: the same 404 |

The 404 is the fixture's own `POST /api/agents/:id/sessions`, which the Rust daemon does not serve yet, so the scenarios fail before anything of this card runs. **The card's stated acceptance (`b1-db-r18-strand` green except its nudge text) is therefore not reachable on Rust today; the card's code is covered by `crates/loom/tests/recycle_late.rs` (20 tests over a real store, a fake resumer and a recording sink) and the mutants above, not by the judge.** Windows scenario legs were not run (the Rust side cannot pass until that route exists; the TS side needs a TS build this host does not run).

Not covered by any check here: the pending-resolution observer (not ported), the settle `recovered` nudge delivery (card 8d661ee4), a real resume through `ResumeService` (the tests use a fake resumer), and anything on Windows.
