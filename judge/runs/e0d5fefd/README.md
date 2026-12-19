# e0d5fefd: a relocated CLAUDE_CONFIG_DIR's transcripts are denied by realpath

Code tip `c7d1677855ed47312b66b2ae026c8ae8b88f8586` (later commits change only this folder). Every leg ran on judgebox from a `git archive` of that commit through `box.sh` and `legs.sh` (gated-run, scrubbed, `--min-kb 524288`, box RAM and disk floors read in the log), `LOOM_TEST_NO_SKIP=1`. Linux only; Windows is `request-windows.json` (validated: `request-validate.txt`), NOT run here (a named gap). `box-fmt-r2.txt` and `box-tests-engine-r2.txt` are the round before the formatting commit (fmt red on the new test file, then fixed); `box-df-r2.txt` is its disk and RAM reading.

| Leg | Log | Result |
|---|---|---|
| df, RAM | `box-df-r3.txt` | floors read, ok |
| `cargo fmt --all --check` | `box-fmt-r3.txt` | EXIT 0 |
| clippy `--workspace --all-targets -D warnings` | `box-clippy-r3.txt` | EXIT 0 |
| `cargo test -p loom-engine` | `box-tests-engine-r3.txt` | 577 passed (13 new `relocated_root` tests on Linux; the 3 `real_links::` ones on real symlinks; the 14th, the trailing-dot test, is Windows-only) |
| `cargo test -p loom` (whole) | `box-tests-loom-r3.txt` | every test binary ok, EXIT 0 (lib 1373 passed) |
| `cargo xtask check` | `box-xtask-r3.txt` | `xtask check: ok` |

Landing checks on this host: `map-b1 --check`, `build-matrix --check`, `check-row-notes`, `check-port-steps`, `modes-selftest`, `check-label-length`, `check-mutant-finds`, `scrub-selftest`, `scenario-step-selftest` all exit 0. `cargo check -j 2 -p loom-engine -p loom --tests` passed on this Windows host (compiles the `cfg(windows)` tests; it ran none of them).

## What changed

When `CLAUDE_CONFIG_DIR` is set, the transcript-root and per-other-project `Read()` rules are built over the raw `projects` root plus each distinct realpath of (a) the `projects` dir and (b) the config dir joined with `projects`, de-duplicated within the batch. Glob safety is asserted on the raw value and both realpaths as the filesystem names them. `transcript_root_read_deny_rules`, `other_project_transcript_deny_rules` and `role_transcript_deny_rules` gained a `canonicalize` parameter; the callers changed are `spawn_deny_list` (forwards `SpawnDenyInputs::canonicalize`), `crates/loom/src/spawn/prepare.rs` `deny_list` (the per-other-project loop) and the tests. Record: `docs/decisions/e0d5fefd-relocated-config-dir-transcripts-denied-by-realpath.md`.

Measured on Windows 11 with Rust's `std::fs::canonicalize` (throwaway probe, not in the repo): junction at the config dir, junction at `projects`, and 8.3 names resolve to the long real path; a case variant resolves to the real case; a trailing dot RESOLVES to the real directory (Node: ENOENT, a TS residual), so Rust covers it; a trailing space is NotFound. A junction at a config dir whose `projects` is missing resolves at the config dir only, which is why the second realpath exists.

## Mutants m8797-m8801

One run each on a fresh `tar -x -m` tree with its own mutant target (`*.patch`, `box-m87NN.txt`), filter `relocated_root`. Killed means a test FAILED at an assertion; `relocated_root.rs:35` is `label_of`'s `expect("refused")` (the call returned `Ok` where a refusal is asserted).

| Id | Mutation | Killed by |
|---|---|---|
| m8797 | the realpath loop iterates nothing (API kept) | 8 tests: the link-at-projects, link-at-config-dir, both-realpaths, other-project, blanket-role, short-name and the 2 real-link tests |
| m8798 | the skip-equal-realpath guard never skips | `a_case_variant_realpath_gets_no_separate_rule_on_windows_and_a_short_name_alias_does` (assert_eq at `:98`) |
| m8799 | only the `projects` realpath, not the config dir's | 5 tests incl. `a_link_at_the_config_dir_is_denied_even_while_its_projects_does_not_exist_yet` |
| m8800 | the realpaths are not fed to the glob-safety assert | `a_clean_alias_of_a_bracketed_real_dir_is_refused`, `a_posix_realpath_differing_only_by_a_backslash_is_refused_and_emits_no_duplicate_under_the_opt_out` (both at `:35`) |
| m8801 | the per-other-project rules use the raw root alone | `another_projects_rules_follow_every_base` (`:76`) and `a_clean_alias_of_a_bracketed_real_dir_is_refused` (`:35`) |

The within-batch dedupe in `rules_over_bases` (a realpath differing from the raw root only by `\` against `/` makes a byte-identical rule) is asserted by `a_posix_realpath_differing_only_by_a_backslash_is_refused_and_emits_no_duplicate_under_the_opt_out` (exact rule lists), but no mutant of it was run: m8797-m8801 were the approved ids. That test is a named gap, not shown red.

## Not covered

Windows is not run here: the real junction and the trailing-dot test rest on the Windows request. The boot warning for an unsafe `CLAUDE_CONFIG_DIR` (card 8e5b85c0) checks only the raw value; it is not in this change. A case-variant alias gets no separate rule (residual, pinned). The per-other-project builder now calls realpath once per other project per spawn.

## Fix round 2 (after the Windows run and the RPR)

Code tip `7a6560d6dc69ab0cbd00956fa71add6ac9ea6dce` (later commits change only this folder); box round r5, logs `box-fmt-r5.txt` (EXIT 0; `box-fmt-r4.txt` is the red round before the formatting commit), `box-clippy-r5.txt` (EXIT 0), `box-tests-engine-r5.txt` (578 passed), `box-xtask-r5.txt` (`xtask check: ok`). Landing checks on this host: the same nine, all exit 0. Linux only; Windows is the updated `request-windows.json` (15 expected tests, validated by `request-validate.txt`), NOT run here.

- Windows red 1: `real_links` built `cfg/projects` with one `join`, so `mklink /J` read `/projects` as a switch. `Tree::path` now joins component by component for `dir` and `link`.
- Windows red 2: the expected encoded repo dir was hand-written, but `encode_project_dir` absolutizes its argument on the host. The test now builds it with the same encoder.
- The skip-equal check keys by `resolved_text(root)` (TS `path.resolve(root)`), so a relative `CLAUDE_CONFIG_DIR` with no alias adds no base. A root already absolute by the platform's text rules is not run through a host path API. New test `a_relative_config_dir_with_no_alias_gets_the_raw_rules_alone`; the two relative rows of the POSIX folding test in `tests.rs` (they passed an identity realpath) moved into it, because a relative dir needs a realistic realpath to be tested at all (under identity the extra base is the same text and `rules_over_bases` dedupes it, so those rows never asserted an over-emission), with the host platform and the host's `resolve` standing in for the realpath of a missing directory.
- The real-link tests refuse to run with a clear message when the temp dir holds a glob character.
- Record: a glob-unsafe trailing-dot target is refused in Rust where TS spawns.
- m8810 (the skip-equal check keyed by the unresolved root again; `m8810-seen-keyed-by-unresolved-root.patch`, `box-m8810.txt`): killed by `a_relative_config_dir_with_no_alias_gets_the_raw_rules_alone` at `relocated_root.rs:110`, an assert_eq that shows the extra absolute rule.

## Fix round 3 (Code Review 315290a3 additions)

Code tip `27b590d7cd2929ff4c45ceaaa29850a3f691b3c1` (later commits change only this folder, incl. the new `mutant-loom` leg in `legs.sh`); logs `box-fmt-r7.txt` (EXIT 0; `box-fmt-r6.txt` is the red round before the formatting commit), `box-clippy-r7.txt` (EXIT 0), `box-tests-engine-r7.txt` (578 passed), `box-tests-loom-r7.txt` (whole package, EXIT 0, the new prepare test ok), `box-xtask-r7.txt` (`xtask check: ok`). The nine landing checks exit 0 on this host. Linux only; Windows is the updated `request-windows.json` (packages `loom-engine` and `loom`, 16 expected tests, validated `[]`), NOT run here.

- B (once per spawn): `spawn_transcript_bases` resolves the bases once, only when a rule of the spawn splices them (a blanket-set role, or another project exists), and `deny_list` hands them to `other_project_transcript_deny_rules`, `role_transcript_deny_rules` and `spawn_deny_list` (`SpawnDenyInputs::transcript_bases` replaces `dirs`). The builders' rule output is unchanged; their signatures take the bases instead of `dirs`/`canonicalize`/`allow`. The existing tests go through shims that resolve the bases the same way. No test counts the realpath calls (`deny_list` uses `canonical_or_resolved` directly), so "once per spawn" is by construction, not shown red: a named gap.
- A: `spawn::prepare::tests::deny::a_relocated_config_dir_whose_projects_is_a_link_is_denied_under_its_real_target_for_a_worker_and_a_manager` runs the whole prepare step with a set `CLAUDE_CONFIG_DIR` whose `projects` is a real link (symlink on Linux, junction on Windows). m8815 (`m8815-prepare-realpath-is-identity.patch`, `box-m8815.txt`, leg `mutant-loom`): the call site's realpath is an identity closure; killed by that test at `deny.rs:157` (the `assert!` message names the missing realpath rule), the other 7 `deny::` tests pass. No m8816 was needed.
- C is recorded as residuals in the decision record (one-level realpath, Unicode lowercase fold, relative dir against the daemon's cwd).

## Fix round 4 (RPR 6fdecde1)

Code tip `3d08f98cf45e35f64f0aab17887055d475afb91e` (later commits change only this folder); box rounds r9 (fmt red on three wrap hunks, `box-fmt-r9.txt`) and r10: `box-fmt-r10.txt` (EXIT 0), `box-clippy-r10.txt` (EXIT 0), `box-tests-engine-r10.txt` (578 passed), `box-tests-loom-r10.txt` (whole package, `LOOM_TEST_NO_SKIP=1`, EXIT 0), `box-xtask-r10.txt` (`xtask check: ok`). The nine landing checks exit 0 on this host. Windows is the updated `request-windows.json` (3 filters, 16 expected tests, validated `[]`; `an_unset_config_dir_never_asks_for_a_realpath` left the expected list to make room, it still runs), NOT run here.

- The prepare test's manager leg now has a realistic world (the manager role, no other projects), so its blanket rule can only come from the role passed at `prepare.rs:196`. A new pair `a_glob_unsafe_config_dir_refuses_a_blanket_role_and_a_worker_with_another_project_but_spawns_a_worker_with_none` pins the refusal semantics at the prepare level. The prepare test also asserts its scratch dir is glob-safe.
- m8818 (`m8818-prepare-transcript-bases-role-none.patch`): `None` passed as the role at that call. Control `m8818-control-comment-only.patch` (a comment-only change through the same `mutant-loom` leg, filter `spawn::prepare::tests`): `box-m8818-control.txt` EXIT 0, 53 passed. The mutant, `box-m8818.txt`: 51 passed, 2 FAILED: the link test at `deny.rs:163` (`assert!`: the manager's raw rule is missing) and the refusal test at `unsafe_roots.rs:79` (the `let ... else { panic!("... not refused") }` the manager leg takes when it is not refused).
- Record: the "byte-identical" claim is narrowed; the Windows drive-less rooted and drive-relative dirs are a fail-closed residual; the opt-out warning fires once per spawn where TS fires once per builder call; the two last Do-nots are merged. `resolved_text`'s doc says what a relative path meets. The round-2 reason for moving the two relative rows is corrected above (README fix round 2): they never asserted an over-emission; they moved because a relative dir needs a realistic realpath to be tested.
