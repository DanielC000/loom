# ec926dbf evidence

Card ec926dbf: the Rust real-home refusal fails closed on a home a symlink makes ambiguous (`docs/decisions/ec926dbf-*.md`). Round 2.

## Box legs (judgebox, Linux), commit `b90e64b9219a9c3779fe70b0f6fbe573bd662ba4` (the tree after merging rust-port `637e32a20`)

Run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh`: a fresh `git archive` per leg, `--locked`, `LOOM_TEST_NO_SKIP=1`, a non-root user (the EACCES test ran and did not skip). The logs below are the scrubbed `gated-run` logs, committed as written.

| leg | log | result |
|---|---|---|
| `cargo fmt --all -- --check` | `fmt-at-b90e64b92.txt` | `EXIT=0` |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `clippy-at-b90e64b92.txt` | `EXIT=0` |
| `cargo test -p loom -- real_home` (the whole family, incl. the new tests) | `real-home-tests-at-b90e64b92.txt` | `EXIT=0` |
| `cargo test --workspace --locked --no-fail-fast`, run 1 | `test-at-b90e64b92.txt` | `EXIT=101`: ONE failure, `resume::tests::recycle_settle::halted::finish::a_boot_finish_started_before_the_recovery_pass_resumed_the_predecessor_files_no_died_alert`, "timed out waiting for the finishers to end" (recycle_settle.rs:82), 1013 passed |
| the same test alone | `flake-rerun-at-b90e64b92.txt` | `EXIT=0`, ok in 1.01 s |
| `cargo test --workspace --locked --no-fail-fast`, run 2 (same commit) | `test-rerun-at-b90e64b92.txt` | `EXIT=0` |
| `cargo xtask ci` | `xtask-at-b90e64b92.txt` | `EXIT=0` |

The run-1 failure is a timing wait in a `resume` test this card does not touch (no `resume` file is in the diff of the card's own commits or of the merge); it passed alone and in run 2. It was NOT shown red at the parent commit: it is reported as a one-off timing failure under box load, not as "pre-existing".

## Mutants (`mutants/`, applied to the uploaded tree by `mutant-run.sh`)

A mutant counts as killed only when the run failed AND the log shows the NAMED test as `FAILED`; a patch that does not apply or a build error reads `NOT KILLED`. Each log shows the assertion message.

| mutant | named test | log |
|---|---|---|
| m1 mismatch compare dropped | `a_symlink_then_dotdot_spelling_of_the_real_home_is_ambiguous_under_a_marker` | `mutant-m1-at-b90e64b92.txt` |
| m2 tail-`..` check dropped | `a_dotdot_in_the_missing_tail_is_refused` | `mutant-m2-at-b90e64b92.txt` |
| m3 an unresolvable walk fails open | `a_home_the_kernel_cannot_resolve_is_refused_not_compared_as_a_string` | `mutant-m3-at-b90e64b92.txt` |
| m4 ambiguity checked after the string compare | `a_symlink_then_dotdot_spelling_of_the_real_home_is_ambiguous_under_a_marker` | `mutant-m4-at-b90e64b92.txt` |
| m5 mismatch compares against the injected canonicaliser | `an_injected_canonicaliser_cannot_hide_a_mismatch` | `mutant-m5-at-b90e64b92.txt` |

## Windows

- Round 1: GitHub run 49690687813, snapshot `7749a9b1274ceab56514f88173c6e955c0b300e2` (trial `1538f847` = rust-port `637e32a20` + tip `6674d9fbe`), collected under `windows-r1/` (`SUMMARY.txt`): 35 passed, 0 failed, the 11 expected tests all ran, junction ok.
- Round 2: GitHub run 49707243077, snapshot `73eea3d321a86f4352ae89e5696503c5d953b84d` (`request-windows-r2.json`, source tip `d8da3e478`), collected under `windows-r2/` (`SUMMARY.txt`): 12/12 expected tests ran, 36 passed, 0 failed, 0 ignored, junction ok.

## Verdicts

| item | verdict |
|---|---|
| Windows r1 | green, 35 passed (`windows-r1/`) |
| Windows r2 | green, 12/12 expected tests, 36 passed (`windows-r2/`) |
| Full-workspace run 1 failure (`recycle_settle`, a timing wait) | unrelated: a known flake class (card 241f9da0); passes alone and in the second full run |
| Lead self-review of round 2 | the production diff of round 2 is doc comments only (no behaviour change after the round-1 review and Windows r1) |

## Earlier logs

The round-1 box logs lived only in a scratch directory and are not committed; the round-2 logs above replace them.

## Not covered

- The cross-check uses `HomeLock` and `ProjectDirs` in-process, not a spawned daemon.
- macOS is not run.
- The check and the home claim are two steps (see the decision record's residual).
