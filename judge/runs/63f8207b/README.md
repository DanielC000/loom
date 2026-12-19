# 63f8207b: the per-start MCP token (evidence)

Record: `docs/decisions/63f8207b-per-start-mcp-token.md`; cutover notes: `docs/cutover-notes.md`, "a per-start MCP token for every claude start". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout). This Windows host ran only RAM-gated `cargo check -j 2 -p loom --all-targets` (EXIT 0). The Windows cargo leg is the Lead's: `request-cargo-1.json` (14 full test paths, `expectOses: ["windows"]`, `validateRequest` returned no problems). **The Windows evidence of the final code is in `win-w3-1/` and `win-w3-ws/` (below); on Linux the resume test ran the POSIX branch (literal header, no `LOOM_MCP_TOKEN` in the environment), on Windows the placeholder-plus-environment branch.**

## Legs on the final code tip `294a17bf71f6866664c6fb8001d1c6a464667353`

| File | Result |
| --- | --- |
| `fmt-r2.txt` | EXIT=0, `cargo fmt --all -- --check` |
| `clippy-r2.txt` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` |
| `test-r2.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: 49 `test result: ok`, none FAILED, 3730 passed; every one of the 14 `expectTests` of the request shows `... ok` |
| `xtask-r2.txt` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-r2.txt` | m6716 against its second filter, KILLED (see below) |
| `slice-before.txt`, `slice-after.txt` | `slice-compare` (both drive paths: `drive()` and `driveGitBacked()`), EXIT=0 each, 105 of 105 raw-equal, GIT-BACKED OK: before = the parent `6e0c1869e9744b0a0504e4ea40cad7fbf3676795`, after = the final tip |

The first set of legs ran on the earlier tip `067c85eabe06616ced235bdf38cff44ec5d2c2a9` (`fmt-2.txt`, `clippy-1.txt`, `test-1.txt`, `xtask-1.txt`, `mutants-1.txt`, all EXIT=0 except the mutants run, below); the final tip differs from it only by one test assertion (`spawn/run_end.rs`) and judge files. A first fmt run on `d34cb2a0b` was red (three import-order and line-break hunks, applied by hand); its log is not committed.

## The mutants (`mutants.json`, `mutate.mjs`: a control run of the unmutated tree first, `timeout -k 20 1200` per cargo run)

| Id | Edit | Killed by |
| --- | --- | --- |
| m6712 | the resume mounts get no token | `resume::tests::a_resumed_session_carries_a_token_its_mounts_verify_until_its_exit_is_recorded` |
| m6713 | the offer drops the MCP token | `start::tests::a_start_mints_one_token_per_run_and_the_exit_ends_it` |
| m6714 | verify ignores the session id | `spawn::runs::tests::an_mcp_token_verifies_for_its_own_session_only_and_not_as_the_hook_token` |
| m6715 | the exit keeps the offer, so the token | `start::tests::a_start_mints_one_token_per_run_and_the_exit_ends_it` |
| m6716 | the by-id end of a shutdown ends nothing | first run (`mutants-1.txt`, filter `a_stop_of_the_daemon_ends_every_runs_token`): **SURVIVED** (that test's registry still names the run, so it takes the by-run path). Recorded, not hidden. The by-id path is reached only when the registry is gone, so `mutants-2.json` re-ran it against `spawn::run_end::tests::a_slow_kill_that_outlives_the_registry_still_ends_the_run_and_writes_no_row`: KILLED (`mutants-r2.txt`), **by the pre-existing hook-token assertion (`run_end.rs`, `assert!(!runs.verify_hook_token(...))`, which fails first: the mutant leaves the whole offer in place)**. The MCP-token assertion added after it was not the one that failed, so it is not independently proven by this mutant |
| m6717 | a failed start does not withdraw its offer | `start::tests::a_failed_start_and_a_refused_duplicate_leave_the_token_of_no_run_but_the_live_one` |
| m6718 | every start mints the same token | `start::tests::a_start_mints_one_token_per_run_and_the_exit_ends_it` |
| m6719 | the fixed file is read outside test mode | `mcp_tokens::tests::the_fixed_file_is_read_in_test_mode_only` |
| m6720 | a fixed entry shadows a live run | `mcp_tokens::tests::a_fixed_entry_never_answers_for_a_session_with_a_run_offer` |
| m6721 | an input carrying another token is not refused | `start::tests::an_input_that_does_not_carry_the_minted_token_is_refused_before_anything_starts` |

## Fix round 3 (tip `0e30e6213c248456a28ee48edd3489ed45ed7229`)

Changes: the start's guard also checks that every first-party mount carries the authorization written for the minted token (`first_party_auth_matches`), `assemble` returns a `Result` so a mount build failure is `ClaudeStartError::Mounts` (the resume assembler's `unwrap_or(tokenless)` is gone), `SessionRuns::check_mcp_token` answers "is there an offer, and does it match" in one lock (`has_offer` and `verify_mcp_token` are gone, one empty-token guard remains: `tokens_match`'s), the production wiring is pinned through `start::build`, and the records label the exit window (same behaviour, different mechanism), the fixed file and the start refusal as deviations. Legs on this tip, all through `gated-run --remote judgebox`: `fmt-r3.txt`, `clippy-r3.txt`, `test-r3.txt` (`LOOM_TEST_NO_SKIP=1`, 49 `test result: ok`, 3733 passed, none FAILED, all 15 expectTests of `request-cargo-1.json` `... ok`), `xtask-r3.txt`, `slice-after-r3.txt` (105 of 105 equal, both drive paths), all EXIT=0. A first fmt run on the previous commit was red (one hunk, applied by hand; log not committed).

| Id | Edit | Killed by (`mutants-3.json`, `mutants-r3.txt`, control first) |
| --- | --- | --- |
| m6722 | `start::build` passes `true` for `env.test` | `start::tests::the_boot_built_token_check_reads_the_fixed_file_in_test_mode_only` |
| m6723 | the start does not check the mounts for the token | `start::tests::an_input_whose_mounts_were_built_for_no_token_is_refused_though_its_field_carries_the_token` |
| m6724 | the MCP-token check compares the hook token | `spawn::runs::tests::an_mcp_token_verifies_for_its_own_session_only_and_not_as_the_hook_token` |

Earlier-round evidence (`*-1.txt`, `*-2.txt`, `*-r2.txt`, `mutants.json` results) judged earlier tips; the m6712-m6721 mutants were not re-run on this tip: m6714 and m6720 edited `verify_mcp_token` and `has_offer`, which no longer exist (m6724 and the `mcp_tokens` tests replace them), and the other eight edit code this round did not change. The Windows request now lists 15 tests, including the three new `start::tests`.

## Final round 4 (tip `ee74d8c231e0a8886c5a1480fe88545a82a4723b`)

`first_party_auth_matches` now decides which mounts are Loom's own by the reserved server ids `build_mcp_servers` inserts (`FIRST_PARTY_SERVER_IDS`), not by URL shape: the codescape mount the builder itself emits (an http `/mcp/{scope}` URL without headers) would otherwise have refused every codescape start. Three pure unit tests in `spawn/mcp_servers/tests.rs` (right token on POSIX and the Windows placeholder, another literal, a literal where the placeholder is expected and the reverse; a mixed map; an empty map and a codescape-only map; a real codescape mount plus a third-party http `/mcp` mount still passing). Legs on this tip, all through `gated-run --remote judgebox`, all EXIT=0: `fmt-r4.txt`, `clippy-r4.txt`, `test-r4.txt` (`LOOM_TEST_NO_SKIP=1`, 49 `test result: ok`, 3736 passed, none FAILED), `xtask-r4.txt`. slice-compare was not re-run (the change reaches only the start's guard through `first_party_auth_matches`, and `slice-after-r3.txt` ran the previous tip).

| Id | Edit | Killed by (`mutants-4.json`, `mutants-r4.txt`, control first) |
| --- | --- | --- |
| m6725 | `.all` becomes `.any` | `spawn::mcp_servers::tests::a_map_with_one_wrong_first_party_mount_or_no_first_party_mount_is_refused` |
| m6726 | the `!first_party.is_empty() &&` guard dropped | the same test (its empty-map assertion; the mixed-map assertion cannot fail on this mutant) |
| m6727 | the first-party filter becomes `true` | `spawn::mcp_servers::tests::a_codescape_mount_and_a_third_party_http_mcp_mount_are_not_first_party` |

The Windows request is at its cap of 16 `expectTests`; the three new `mcp_servers` tests are not named there, but the filter `spawn::mcp_servers::tests::` runs them on both OSes (their results are in the run's log, not asserted by `expectTests`).

## Windows evidence of the final code

Collected by the Lead's w3 runs on the trial merge `c722f824fa2255de094b5471f7f2b39948102cf8` (rust-port `fa69788f0` plus this branch's code tip `e955dc9e8`; source tree `d66780507bbd1f40ee1ec288db6d7c255b014aee`) with `collect.mjs ... --tree d66780507bbd1f40ee1ec288db6d7c255b014aee`, and `cmp`-identical to the Lead's downloads (the two `judge-windows-cargo/` files of each; `SUMMARY.txt` is written by `collect`). They judge that merged tree, not this branch's own tip alone.

- `win-w3-1/` (run 48471538559, `request-cargo-1.json`: 16 `expectTests` plus the filter `spawn::mcp_servers::tests::`): EXIT=0, 107 passed, 0 failed. All 16 `expectTests` show `... ok`, and so do the three `spawn::mcp_servers::tests` first-party guard tests, `start::tests::the_boot_built_token_check_reads_the_fixed_file_in_test_mode_only` and `start::tests::an_input_whose_mounts_were_built_for_no_token_is_refused_though_its_field_carries_the_token`.
- `win-w3-ws/` (run 48471608624, the whole workspace on Windows): EXIT=0, 3707 passed, 0 failed.
- **The Windows branch of `resume::tests::a_resumed_session_carries_a_token_its_mounts_verify_until_its_exit_is_recorded` is now proven:** it shows `... ok` in `win-w3-1`, where it asserts the `Bearer ${LOOM_MCP_TOKEN}` header placeholder and the `LOOM_MCP_TOKEN` value in the child's environment.

## What these checks do not cover

- **Windows:** this host ran no cargo test; the Windows runs below are the Lead's, on the trial merge, not on this branch's own tip. Windows-only paths outside the tests named there are not covered.
- **The judge probes** `slice-real-claude.mjs` and `slice-codex-provider-probe.mjs` need real engines and were not run; they now set `LOOM_TEST=1` (the file is read in test mode only) and nothing proves they still pass. `slice-compare`'s two drive paths ran.
- **A mutant of the `LOOM_TEST=1` edits in the judge tools** was not made: removing it from `driveGitBacked` would make the candidate's MCP calls answer 401, which was not run.
- **No test goes through `/mcp/:sessionId` over HTTP with a real minted token:** the check is `McpTokens::verify` over a real resume or start, and the existing gateway tests cover `authorize` over a `TokenCheck`.
- **Codex** has no Rust start path; **fork and recycle** have no Rust caller; `NODE_ENV=test` also enables the file (the same trust class as `/internal/test/seed`).
- m6716's first survivor is a test-design miss of mine, not an equivalent mutant; the shutdown test (`a_stop_of_the_daemon_ends_every_runs_token`) still pins the `end_all` path by-run.
