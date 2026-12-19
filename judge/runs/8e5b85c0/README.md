# 8e5b85c0: the Rust boot warnings for unsafe deny roots

Code tip `0fafe62e668c43a68b6dd10b6a9eef42afe0b099` after the fix round (later commits change only this folder). Round 1 ran at `9dd90133a` (logs `*-r1/r2/r3`, `box-m880*.txt` without `-r6`); the final legs are the `-r6` logs, run on the fix round below. Every leg ran on judgebox (Linux) from a `git archive` of a commit through `box.sh` and `legs.sh` (gated-run, scrubbed, `--min-kb 524288`, `LOOM_TEST_NO_SKIP=1`); `cargo check --tests -p loom-engine -p loom -j 2` ran on the Windows host. No test ran on Windows: the request below is the Windows leg, a NAMED UNRUN GAP until it is pushed and collected.

| Leg | Log | Result |
|---|---|---|
| df, RAM | `box-df-r1.txt` | 116 GB free, MemAvailable 11.3 GB |
| `cargo test -p loom-engine` | `box-tests-engine-r1.txt` | 570 passed (6 new) |
| `cargo test -p loom` boot tests | `box-tests-loom-boot-r2.txt` | 84 passed (4 new `deny_roots`); `-r1` is the first run, red on two tests whose config-dir name did not start a path segment with `#` (a test defect, fixed) |
| `cargo test -p loom` whole | `box-tests-loom-whole-r2.txt` | every binary ok, EXIT 0 (includes `boot_order.rs`, `BOOT_ORDER` now 36) |
| `cargo fmt --all --check` | `box-fmt-r3.txt` | EXIT 0 (`-r2` red: three hunks, applied) |
| clippy `--workspace --all-targets -D warnings` | `box-clippy-r3.txt` | EXIT 0 |
| `cargo xtask check` | `box-xtask-r3.txt` | `xtask check: ok` |

## Mutants m8802-m8805

One run each on a fresh tree with its own mutant target (`*.patch`, `box-m88NN.txt`). Killed means a test FAILED at an assertion.

| Id | Mutation | Killed by |
|---|---|---|
| m8802 | the home line's opt-out wording is swapped (`if !allow_unsafe`) | `the_home_line_is_the_references_text_with_the_opt_out_off`, `the_home_line_says_sessions_will_spawn_with_the_opt_out_on`, `the_home_line_names_the_first_unsafe_path_and_is_silent_when_all_are_safe` (`box-m8802-r2.txt`; `box-m8802.txt` is superseded by it: it ran a filter that matched no test, kept as history) |
| m8803 | the home line names the LAST unsafe path (`.rev()`) | `the_home_line_names_the_first_unsafe_path_and_is_silent_when_all_are_safe` |
| m8804 | the config-dir line is built for a safe dir (`unwrap_or_default` on the reason) | `the_config_dir_line_is_silent_when_unset_empty_or_safe` |
| m8805 | the boot never warns the lines (the loop is dropped, the step still runs) | the three `deny_roots` tests that expect a line |

## Not covered

The config-dir line checks only the raw value (TS parity; the spawn refusal also checks the projects root). The wiring tests assert the line and its place in the trace on the Rust boot, not that a spawn is refused. No test on Windows (`request-windows.json`, validated by `request-validate.txt`).

## Fix round (RPR f2cd0c63)

The home line with the opt-out OFF dropped "then" from "(the deny may then fail open)"; both OFF lines now carry it. `the_four_boot_templates_are_the_reference_copys_text` renders the four templates of the in-repo reference copy of `pty/loom-home-deny.ts` and compares them with the Rust lines, so the wording is no longer hand-copied twice. A new boot scene (`a_safe_home_that_is_a_link_to_an_unsafe_directory_names_its_realpath`) puts the glob character only in the realpath of a link.

| Leg | Log | Result |
|---|---|---|
| df, RAM | `box-df-r4.txt` | 107 GB free, MemAvailable 11.3 GB |
| `cargo test -p loom-engine` | `box-tests-engine-r6.txt` | 571 passed (`-r5` red: the reference's OFF templates end in `;`, which the extractor did not strip, fixed) |
| `cargo test -p loom` boot tests | `box-tests-loom-boot-r6.txt` | 85 passed |
| `cargo test -p loom` whole | `box-tests-loom-whole-r6.txt` | EXIT 0 |
| fmt | `box-fmt-r6.txt` | EXIT 0 (`-r4` red: one hunk, applied) |
| clippy `-D warnings` | `box-clippy-r6.txt` | EXIT 0 |
| `cargo xtask check` | `box-xtask-r6.txt` | ok |

Mutants are re-run at `-r6` with patches regenerated on the corrected text (m8802 to m8804 and m8805 killed as before; `box-m8802-r6.txt`, `box-m8803-r6.txt`, `box-m8804-r6.txt`, `box-m8805-r6.txt`). The round-1 logs and patch context before the fix are historical.

| Id | Mutation | Killed by |
|---|---|---|
| m8814 | the boot passes only the raw home (`&[&raw]`) | `a_safe_home_that_is_a_link_to_an_unsafe_directory_names_its_realpath` (`box-m8814.txt`, assertion at `deny_roots.rs:121`) |
| revert-proof (no id) | "then" dropped from both OFF lines again (`revert-proof-then-dropped-from-the-home-line.patch`) | `the_four_boot_templates_are_the_reference_copys_text`, `the_home_line_is_the_references_text_with_the_opt_out_off`, `the_config_dir_line_is_the_references_text_in_both_polarities`, `the_home_line_names_the_first_unsafe_path_and_is_silent_when_all_are_safe` (`box-revert-proof-then.txt`) |

The link scene returns early when a link cannot be made (the repo's pattern for link tests); on the box it ran, which m8814 proves. On Windows it depends on junction creation.
