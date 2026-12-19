# 3e11a790: a POSIX deny root whose realpath holds a backslash is compared and asserted unfolded

Code tip `4673d00298e7285d929a72a697a7223bc4f7b7fa` (later commits change only this folder). Every leg ran on judgebox from a `git archive` of that commit through `box.sh` and `legs.sh` (gated-run, scrubbed, `--min-kb 524288`, box RAM and disk floors read in the log), `LOOM_TEST_NO_SKIP=1`. Linux only; Windows is `request-windows.json` (validated: `request-validate.txt`), NOT run here (a named gap).

| Leg | Log | Result |
|---|---|---|
| df, RAM | `box-df-r1.txt` | 121 GB free, MemAvailable 11.3 GB |
| `cargo test -p loom-engine` | `box-tests-engine-r1.txt` | 564 passed (the 9 new tests included, the 3 `symlinked::` ones on real symlinks) |
| `cargo fmt --all --check` | `box-fmt-r1.txt` | EXIT 0 |
| clippy `--workspace --all-targets -D warnings` | `box-clippy-r1.txt` | EXIT 0 |
| `cargo test -p loom` (whole) | `box-tests-loom-r1.txt` | every test binary ok, EXIT 0 (lib 1373 passed) |
| `cargo xtask check` | `box-xtask-r1.txt` | `xtask check: ok` |

Landing checks on this host: `map-b1 --check`, `build-matrix --check`, `check-row-notes`, `scenario-step --check`, `check-port-steps`, `modes-selftest`, `check-label-length`, `check-mutant-finds`, `scrub-selftest` all exit 0.

## What changed

`comparison_key` folds `\` and case only on Windows. The rebound Platform root is compared with `LOOM_HOME` on their unfolded realpaths, and the settings-directory raw-vs-real comparison stays slash-folded on both platforms (parity with TS after its card 56285351 revert; round 1 had unfolded it, which only duplicated an identical rule). Rule text is still built from the folded twin. Every glob-safety assert already saw the unfolded text; the mutants m8786-m8789 pin that.

## Mutants m8782-m8789

One test run each on a fresh `tar -x -m` tree with its own mutant target (`*.patch`, `box-m87NN.txt`), filter `deny_rules`. Killed means a test FAILED at an assertion. `unsafe_roots.rs:22` is `label_of`'s `expect("refused")`: the call under test returned `Ok` where the test asserts a refusal.

| Id | Mutation | Killed by |
|---|---|---|
| m8782 | POSIX `comparison_key` folds `\` again | `a_posix_rebound_root_that_differs_from_the_home_only_by_a_backslash_is_still_checked`, `a_posix_settings_real_that_differs_only_by_a_backslash_is_a_second_spelling_under_the_opt_out`, `symlinked::a_rebound_root_symlinked_to_a_backslashed_twin_of_the_home_is_refused` |
| m8783 | the rebound side of the home comparison is the folded twin | the rebound-root test and the symlinked rebound test |
| m8784 | Windows `comparison_key` stops folding `\` | `on_windows_the_two_spellings_are_one_when_only_the_case_or_the_slashes_differ`, `on_windows_a_rebound_root_that_differs_from_the_home_only_in_case_or_slashes_adds_nothing` |
| m8785 | RETIRED (final round) | it was killed only by a duplicate-rule count in a test that asserted the unfolded settings compare, which the final round reverted; the id is not reused |
| m8795 | final round, revert-proof (id outside the retired m8785): the settings compare is unfolded again | `a_posix_settings_real_that_differs_only_by_a_backslash_adds_no_duplicate_rule_under_the_opt_out` (assert_eq at `unsafe_roots.rs:150`; round-2 logs `box-m8795.txt`, rest `*-r2.txt`, code tip `e25ff189c`) |
| m8786 | the rebound assert is fed the folded twin | the rebound-root test, the older `a_rebound_root_is_checked_as_the_filesystem_names_it...`, the symlinked rebound test |
| m8787 | the LOOM_HOME assert is fed the folded real home | `a_posix_home_real_with_a_backslash_...`, `symlinked::a_symlinked_home_whose_target_holds_a_backslash_is_refused` |
| m8788 | the settings assert is fed the folded real directory | `a_posix_settings_dir_real_with_a_backslash_...`, `symlinked::a_symlinked_settings_dir_whose_target_holds_a_backslash_is_refused` |
| m8789 | the CLAUDE_CONFIG_DIR assert is fed folded paths | `a_posix_config_dir_with_a_backslash_is_refused` |

Not a mutant: folding the home side of the rebound comparison (`equivalent-home-side-compared-folded.patch`, log `box-m8784-home-side-equivalent.txt`) SURVIVED, 38 passed. It is equivalent in output: the rebound side stays unfolded, so a home real that holds `\` still differs from a folded home; and a home real holding `\` is refused earlier at the LOOM_HOME assert unless the opt-out is on, where the extra assert only warns and the rule text is byte-identical. Its first id m8784 was therefore reassigned to the Windows verdict mutant above: `box-m8784-home-side-equivalent.txt` is the surviving home-side run (patch `equivalent-home-side-compared-folded.patch`, renamed from `m8784-home-side-compared-folded.patch`), `box-m8784.txt` and `m8784-windows-key-stops-folding-slashes.patch` the Windows mutant.

## Not covered

Windows is not run here: the Windows verdicts rest on the unchanged existing tests (`tests.rs` `on_windows_*`, which m8784 kills) and the request. The `symlinked::` tests are `cfg(unix)` and so run on Linux only. The rule-text twin (`home`, `rebound`) is not asserted on, by design.
