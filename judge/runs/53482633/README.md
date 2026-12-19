# Evidence index, card 53482633 (P8-2: the three `/api/projects/:id/skills/released*` routes)

Code under test: `crates/loom-gateway/src/released_skills_routes.rs` (+ `tests.rs`), `loom-skills` `fs_guard::read_text_unlinked`, `InjectEnv::for_home`, `SkillsContext::new` and `crates/loom/src/wiring.rs`. Every leg ran on judgebox through `box.sh` and `legs.sh` (source is `git archive` of the named sha, and every log prints the archive's own commit id). All logs below are on code tip `461936972ef98e3f3caf68ef7a81cca0de0e6471`, in `r6/`; the later commits only add this README and the logs.

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` | `r6/fmt.txt` | first `EXIT=` is 0 (a first `fmtfix` run produced the two formatting patches that are applied) |
| clippy `--workspace --all-targets -D warnings` | `r6/clippy.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `r6/test.txt` | EXIT=0, 2022 passed, 0 failed, no `SKIP:` line |
| `cargo xtask ci` | `r6/xtask.txt` | EXIT=0 |
| crate mutants `m5420` to `m5438` (19) | `r6/mutants.txt` | controls green (`inject::released::` 17, `released_skills_routes::` 19, `tier` 27, `inject::env::` 8); all 19 KILLED; tree hashes equal before and after |
| scenario mutant `m5439` | `r6/mutantsscn.txt` | control green, KILLED by `released-skills-views` |
| scenarios `released-skills-views`, `rest-released-skills-list-diff-and-...-a-junction-escape` | `r6/scen.txt` | `released-skills-views` PASS (6 checks); the b1 row FAILS at its first session start (`404 not found`: no session routes yet), see below |

Platforms: Linux on judgebox; Windows is the Lead's run below. **Windows is not run by me**: the link and junction tests (`a_file_symlink_in_the_copy_is_never_followed_by_a_diff_read`, `a_directory_link_inside_the_copy_is_never_followed_by_a_diff_read` in `loom-skills`, `a_file_symlink_inside_the_copy_is_never_served_by_the_diff`, `a_directory_link_inside_the_copy_is_never_served_by_the_diff` and `a_dot_claude_link_out_of_the_working_directory_...` in `loom-gateway`) are the Lead's run, with `LOOM_TEST_NO_SKIP=1` so a refused link fails.

## Windows

The Lead's run `47630723237` (job `windows-cargo`, `windows-2025`, snapshot commit `e567b4da1ebd372b99ac460e632ff475a4ff59a7` (snapshot tree `2a5affcc95e5ef9a94f082c812bc60d35ce3cb40`, the source tree plus the one added `judge/ci/run-request.json`), built from the merge object `8afdd12572ce4cf3955bba56f5591381027fba37` (rust-port `fcccf7112` + this branch's `210854e01`)) is EXIT=0 on source tree `04813f95439113662939b72589cb1adf94c1753d`: 2068 passed, 0 failed, 0 ignored, `fileSymlink=ok`, `dirSymlink=ok`, `junction=ok`. Collected with `judge/ci/collect.mjs --tree` into `win/`; `win/judge-windows-cargo/windows-cargo.txt` and `windows-cargo-provenance.txt` are byte-identical to the download (checked with `cmp`). `SUMMARY.txt` records `completeness=UNCHECKED` (a `--tree` run has no request to plan from).

## Mutants

| Id | Mutation | Killing test(s) |
| --- | --- | --- |
| `m5420` | the diff read follows every link | `inject::released::tests::a_directory_link_inside_the_copy_is_never_followed_by_a_diff_read`, `..a_file_symlink_in_the_copy_is_never_followed_by_a_diff_read` |
| `m5421` | the summary's `differs` read follows a link | the same two |
| `m5422` | the file diff's `onDisk` read follows a link | the same two |
| `m5423` | only the leaf is checked for a link | `a_directory_link_inside_the_copy_is_never_followed_by_a_diff_read` |
| `m5424` | a bad readopt body is read as empty | `a_malformed_or_mistyped_readopt_body_is_refused_first_even_for_an_unknown_project` |
| `m5425` | track-unknown is a 500, not a 409 | `a_copy_inside_a_repository_reads_unknown_under_the_fail_closed_check_and_its_readopt_is_a_409_that_says_so` |
| `m5426` | an empty fingerprint is accepted | `a_readopt_needs_a_non_empty_string_fingerprint_and_reads_any_other_body_as_none` |
| `m5427` | the Obsidian flag is always off | `the_projects_obsidian_setting_decides_whether_the_readopt_appends_the_preflight_fragment` |
| `m5428` | the project config is not resolved | the same |
| `m5429` | an empty `path` is a file diff | `an_empty_or_repeated_path_is_the_summary_not_a_file_diff` |
| `m5430` | a repeated `path` is a file diff | the same |
| `m5431` | the readopt is `Tier::Public` | `the_tiers_are_the_references_two_public_reads_and_a_human_readopt_and_none_is_reachable_remotely` and 18 more tier and remote-wall tests |
| `m5432` | `firstSeenAt` printed as a bare float | `the_list_and_the_diff_carry_the_reference_keys_in_the_reference_order` |
| `m5433` | the Obsidian fragment is looked up in the wrong directory | `inject::env::tests::the_production_wiring_finds_the_obsidian_fragment_beside_the_bundled_skills_and_scratches_under_the_home` |
| `m5434` | the released diff is `Tier::Human` | the tier test above and `tier::tests::the_table_is_exactly_the_routes_registered_and_the_test_routes_exist_only_when_asked_for` |
| `m5435` | an unknown tracked state reads `untracked` | `a_copy_inside_a_repository_reads_unknown_under_the_fail_closed_check_and_its_readopt_is_a_409_that_says_so` |
| `m5436` | a readopt of an unreleased skill is a 409 | `a_project_with_nothing_released_lists_none_and_a_diff_or_readopt_for_a_skill_that_is_not_released_is_a_404`, `a_readopt_refuses_a_wrong_fingerprint_with_the_disk_untouched_then_restores_the_store_copy_and_unlists_it` |
| `m5437` | the no-doctrine-dir text changes | `a_vault_only_project_lists_nothing_and_answers_the_no_doctrine_dir_refusal_after_the_name_check` |
| `m5438` | the name is checked after the directory | the same |
| `m5439` | the not-released diff text changes (scenario) | scenario `released-skills-views` |

## What is not covered

- `b1-rest-r8-released-skills` (the `skills-released-rest` B1 row) needs a manager session to claim and release the copy. It fails at its first `c.session`: no session routes exist, so its rows are unreached until `fcd0fa07` lands spawn-time injection; its git-tracked row (8) also needs P8-6's real `TrackedCheck`. The route tests build the released state through the injector directly and pin the same texts, statuses and key sets.
- `wiring.rs` handing `ProjectDirs.worktrees` to `SkillsContext::new` has no test that reaches a released-skill route.
- The leaf-swap window (cutover-notes D1) and the blocking-pool deadlock guard (D3, a code comment, no mutant) are named, not closed.
