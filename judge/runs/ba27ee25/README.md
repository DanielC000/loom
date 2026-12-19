# ba27ee25: the session wakes and orchestration events reads (evidence)

Contract, verdicts and named gaps: `docs/decisions/ba27ee25-session-wakes-and-orchestration-events-reads.md`.

Every box log below is a judgebox (Linux) run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of the named commit), log written straight into this folder. The tested code is commit `aed3e9bdf` (the first commit, `24f32976b`, plus a rustfmt wrap; later commits add only logs, docs and the request). Landing checks (`land-*`) ran on this host through `gated-run`.

| Log | EXIT | What it shows |
|---|---|---|
| `fmt-1.txt` | 1 | RED, kept: two rustfmt hunks at `24f32976b` (a test array and the `json!` let), fixed in `aed3e9bdf` |
| `fmt-2.txt` | 0 | `cargo fmt --all -- --check` at `aed3e9bdf` |
| `clippy-1.txt` | 0 | `cargo clippy --workspace --all-targets --locked -- -D warnings` |
| `test-1.txt` | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast`, 4341 tests ok, 0 failed; includes the 9 `event_routes::tests::`, the 2 new `wakes::tests::`, `event_kinds::tests::` and `remote_tier::tests::` |
| `xtask-1.txt` | 0 | `cargo xtask ci` |
| `mutants-1.txt` | 0 | m7203-m7206 each KILLED by an assertion, each control green first, restored by sha (`mutants.json`) |
| `scen-rust-1.txt` | 1 | the four inventory sweeps on the Rust target at `aed3e9bdf`: 0/4 green |
| `scen-rust-parent.txt` | 1 | the same four at the parent `90d5001ac`: 0/4 green, the same four FAIL lines |
| `check-request-1.txt` | 0 | `request-cargo-1.json` (5 filters, 13 expectTests): each expected test is a passing test in `test-1.txt` selected by a filter, and all 12 tests of the card are selected |
| `../ba27ee25-win/` | 0 | the Windows and Linux cargo run 49026904766, collected with `--snapshot c2e342bd0c4bff42e0afa6cc17d18eab9e0cf3ad` (`SUMMARY.txt`): both OSes `EXIT=0`, 17 passed, 0 failed, 0 ignored, `sourceTip=b8b354b23`; the 13 `expectTests` of `request-cargo-1.json` ran on both |
| `land-*.txt` | 0 | `map-b1 --check`, `build-matrix --check`, `check-row-notes`, `scenario-step --check`, `check-port-steps`, `modes-selftest`, `check-label-length`, `judge/ci/selftests.mjs`: all EXIT 0 (no scenario or inventory file changed) |

## Mutants

| Id | What it does | Killed by |
|---|---|---|
| m7203 | a `kinds` read asks for every kind | `event_routes::tests::the_kinds_filter_reads_across_every_manager_newest_first_and_only_the_named_kinds` |
| m7204 | the wakes route reads session `s1` whatever the path says | `event_routes::tests::a_session_with_no_wakes_and_an_unknown_session_both_answer_an_empty_list` |
| m7205 | the wake wire shape swaps `wakeAt` and `note` | `wakes::tests::the_wire_shape_is_camel_case_in_order_with_the_route_parsed_and_left_out_when_absent_or_empty` |
| m7206 | an events read with no filter returns every event | `event_routes::tests::an_unfiltered_read_returns_nothing_by_construction_whatever_the_log_holds` |

## The sweeps are red at the parent too

The four sweeps (`rest-remote-tier-wall-classifies-every-route`, `rest-parameterless-reads-answer`, `rest-write-tier-sweep`, `internal-routes-need-loopback-secret`) fail on the Rust target because routes such as `/api/orchestration/status`, `/api/usage/*`, `/api/gates/*`, `/api/audit/*`, `/internal/update` and the orchestration writes are not ported. `scen-rust-parent.txt` shows the same four FAIL at `90d5001ac`. The one difference between the two logs (apart from pids and timings) is that `GET /api/orchestration/events -> 403` is in the parent's failure lists and not in this tip's: the route now answers behind the wall. `GET /api/sessions/:id/wakes` is not named in either log's visible failure text (the lists are cut at 260 characters in the log), so its effect on the wall is shown only by the cargo tests.

## Not covered

- Windows cargo tests ran on a hosted runner, not from this host (run 49026904766, see the `ba27ee25-win` row above). The Windows RUST-target judge scenarios were not run.
- No judge scenario was added, so `b1-db-r18-strand` (card `1a3ce834`'s acceptance, the consumer of both reads) was not run here: it needs that card's recycle work too.
- A repeated `kinds` or `managerId` parameter (the reference answers 500), the bulk `GET /api/sessions/wakes?ids=` and a wake whose stored route is malformed over REST (a different 500 body, follow-up card `fb27d1ee`): see the decision record.
- The event rows' `detail` is served by the store's existing reader, which the store's own tests pin; this card's tests assert the REST bytes over rows written by SQL, not rows written by the running daemon.
