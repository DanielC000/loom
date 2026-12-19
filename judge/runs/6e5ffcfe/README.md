# Evidence index, card 6e5ffcfe (P8-2 round B: loom-skills session injection, the dead-claim reclaim, the released-skill functions, the permission strip)

Source: `crates/loom-skills/src/inject*` and `permission_guard*`. TS: `skills/inject.ts`, `skills/permissionGuard.ts` (strip half). Every box leg ran on judgebox through `box.sh` and `legs.sh` (source = `git archive` of the named sha; every log prints the archive's own commit id; mutants print the tree hashes before and after). No sub-agent wrote any file of this card.

## Final legs of fix round 2 on tip `3cc145a3c89e8da253b2c1c1de8a85a4fc9d39ce`, logs in `r18/`

fmt, clippy `-D warnings`, `xtask ci` EXIT=0; `cargo test --workspace` EXIT=0 (1944 ok lines, 0 failed); `-p loom-skills` 238 passed. Mutants `sk121` (new) and `sk70` KILLED, control green (`inject::` 128, 0 failed), tree hashes equal before and after (`r18/mutants-3cc145a3c.txt`); `sk121` is killed by the one new test on the file-content assertion. The gate file `inject.rs` is unchanged, so the rest of `sk60` to `sk120` was not re-run; `r15/` stands for them. The first two legs of this round (`r16`, `r17`) found an unformatted line and a wrong `claimed_names` assertion in the new test (`claimed_names` includes names another live session claims, as in TS); both were fixed in new commits and their logs are not kept.

## Final legs of fix round 1 on the merged tip `22e1a87b54f238f3329c85e57027bc6e728e15cf` (`rust-port` at `da8855ece` merged in, no conflicts), logs in `r15/`: fmt, clippy `-D warnings`, `xtask ci` EXIT=0; `cargo test --workspace` EXIT=0, 1943 passed, 0 failed; mutants `sk60` to `sk120` all 59 KILLED (controls green, `r15/mutants-22e1a87b5.txt`). `r14/` is the same legs on the earlier merge `5c3fabf1c` (`rust-port` at `d821b34c5`, 1892 passed). The tables below are the pre-merge tip.

Code tip `83f1c5d8ad320ae155a5dde25b6a86207d95a099`, logs in `r12/`; the mutant run is on the later docs-only commit `c3466bb3c` (it only changed `mutate.mjs` to print every failing test), the crates are byte-identical.

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `r12/fmt-83f1c5d8a.txt` | EXIT=0 |
| clippy `--workspace --all-targets -D warnings` | `r12/clippy-83f1c5d8a.txt` | EXIT=0 |
| `cargo test --workspace --no-fail-fast` | `r12/test-83f1c5d8a.txt` | EXIT=0, 1730 passed, 0 failed |
| `cargo xtask ci` | `r12/xtask-83f1c5d8a.txt` | EXIT=0 |
| crate-local mutants `sk60` to `sk120` (59) | `r12/mutants-c3466bb3c.txt` | seven controls green (`inject::` 127, `permission_guard::` 9, `fs_guard::` 18, and four narrow filters), tree hashes equal before and after, all 59 KILLED |
| `loom-skills` crate tests (history) | `r7/`, `r8/`, `r9/` | EXIT=0 at `1b8e1cc90` (227), `63180dd03` (233), `51c0a4452` (235) |
| the Lead's Windows run `47612991802` on `8795b50ac` (before this round) | `win-8795b50ac/` | EXIT=0, 1700 passed, 0 failed; it ran before `LOOM_TEST_NO_SKIP` governed the link helper, so it cannot show that the link and junction cases ran (the runner reported `junction=ok`) |
| the Lead's Windows run `47621393362` on `3f6a401ad` (source tree `930f3995eb9693f4a19068026ce88cb6fac478e1`) | `win-final-3f6a401ad/` | EXIT=0, 1932 passed, 0 failed, 0 skipped; covers the 16 link and junction tests (`fileSymlink`, `dirSymlink`, `junction` all `ok`) |
| the Lead's Windows run `47623539902` on `c674752c4` (source tree `55d50591d8505f1df5a93fa1e4d686c05ec072ec`) | `win-fix2-c674752c4/` | EXIT=0, 1933 passed, 0 failed, 0 skipped; the 16 link tests plus the new two-session hand-edit test |

History, not cited as a pass: the first clippy run of this round (`r10`, on `c52f97273`, not committed) was RED, EXIT=101: the shared skip helper, once moved into `loom-contract`, read `std::env::var` in non-test code, which `clippy.toml` disallows (rulebook 14). Fixed in `a8375dee7` and `83f1c5d8a`: `test_support` is compiled only for tests (feature `test-support`, turned on by the two dev-dependencies), with one `#![allow(clippy::disallowed_methods, reason = ...)]` because the opt-in must be read where the skip happens. Before that, the round-A history of earlier clippy and test failures is in the earlier README text of this card (`r4` to `r6`, kept in git history).

Platforms: Linux on judgebox. **Windows is not run by me**: the junction, link-leaf and drive-letter tests below are the Lead's run, an unrun platform until then. Every link and junction test now fails under `LOOM_TEST_NO_SKIP=1` when the host refuses the link, instead of returning early.

## Mutants (spec `mutants.json`, built by `build-spec.mjs`; `sk64` and `sk90` of the checkpoint are not built: see cutover-notes D33 and D34)

"Failed" is the number of tests that failed under the mutation. A failure counts as a kill only when it is the mutation's own effect: the four mutants whose failing assertion is a `read` of a file the mutation removed or misplaced (`sk61`, `sk63`, `sk65`, `sk92`) are that effect (the deleted copy, the exclude written to the wrong directory). Where a fixture itself needs the guarded behaviour (the `released_a` helper needs the fingerprint gate to release a hand-edited copy), the other failures are fixture-precondition failures and are not cited as kills.

| Id | Mutation | Failed | Killing test(s) |
| --- | --- | --- | --- |
| `sk60` | prune strips a name another live session claims | 1 | `inject::tests::a_name_another_live_session_still_claims_is_never_pruned` |
| `sk61` | prune ignores the recorded fingerprint | 2 | `inject::tests::a_legacy_claim_with_no_recorded_fingerprint_is_pruned_only_when_identical_to_what_placement_would_write`, `inject::tests::a_name_dropped_from_the_session_is_pruned_while_unedited_and_kept_and_released_once_edited` |
| `sk62` | a legacy claim prunes without the would place check | 1 | `inject::tests::a_legacy_claim_with_no_recorded_fingerprint_is_pruned_only_when_identical_to_what_placement_would_write` |
| `sk63` | worktree dead claim delete ignores the fingerprint | 1 | `inject::reclaim::tests::a_worktree_keeps_a_dead_sessions_copy_that_was_edited_or_that_a_live_session_claims_or_that_has_no_recorded_fingerprint` |
| `sk65` | shared cwd dead claim deleted inline | 11 | `inject::reclaim::tests::a_shared_cwd_never_deletes_a_dead_claim_inline_and_replaces_it_by_a_recopy_once_the_check_says_untracked`, `inject::reclaim::tests::a_dead_claim_edited_since_is_released_as_modified_and_its_pending_record_dropped`, `inject::reclaim::tests::an_edit_landing_after_the_orphan_was_remembered_is_released_as_modified_and_never_replaced` (the other eight are in the log) |
| `sk66` | a stale untracked verdict is never rechecked | 2 | `inject::reclaim::tests::a_dead_claim_in_a_tracked_directory_backs_off_for_an_hour_and_is_never_reclaimed`, `inject::reclaim::tests::an_untracked_verdict_expires_after_a_minute_and_is_then_checked_again` |
| `sk67` | a negative backoff is ignored | 3 | `inject::reclaim::tests::a_dead_claim_in_a_tracked_directory_backs_off_for_an_hour_and_is_never_reclaimed`, `inject::reclaim::tests::a_tracked_check_that_fails_backs_off_for_an_hour_and_leaves_the_orphan_pending`, `inject::reclaim::tests::the_fail_closed_default_never_reclaims_and_leaves_the_orphan_pending` |
| `sk68` | the fail closed default answers untracked | 3 | `inject::env::tests::the_fail_closed_check_answers_unknown_for_everything`, `inject::reclaim::tests::the_fail_closed_default_never_reclaims_and_leaves_the_orphan_pending`, `inject::released::tests::the_fail_closed_default_refuses_every_readopt_inside_a_repository` |
| `sk69` | the repos own directory is overwritten | 7 | `inject::tests::a_directory_no_session_claims_is_the_repos_own_and_is_never_touched_or_claimed`, `inject::tests::a_hand_edited_copy_survives_a_resume_of_the_same_session_and_is_released_as_modified`, `inject::released::tests::a_readopted_copy_hand_edited_again_before_any_session_claims_it_is_never_overwritten_unseen` (the other four are in the log) |
| `sk70` | a claimed copy is overwritten without the fingerprint gate | 16 | `inject::tests::a_hand_edited_copy_survives_a_resume_of_the_same_session_and_is_released_as_modified`, `inject::tests::an_added_file_alone_makes_a_claimed_copy_hand_modified`, `inject::tests::a_link_at_a_claimed_skill_dir_is_kept_and_never_written_through_and_its_target_survives` (the 13 `inject::released::tests` failures are the `released_a` fixture precondition, not cited) |
| `sk71` | a readopted name skips the fingerprint gate | 1 | `inject::released::tests::a_readopted_copy_hand_edited_again_before_any_session_claims_it_is_never_overwritten_unseen` |
| `sk72` | a readopted name is the repos own | 2 | `inject::released::tests::a_readopt_overwrites_with_the_store_copy_clears_the_release_and_marks_it_for_the_next_session`, `inject::released::tests::a_readopted_copy_hand_edited_again_before_any_session_claims_it_is_never_overwritten_unseen` |
| `sk73` | readopt skips the expected fingerprint check | 1 | `inject::released::tests::a_readopt_refuses_a_name_that_is_not_released_an_invalid_name_and_a_stale_fingerprint` |
| `sk74` | readopt ignores the tracked check | 2 | `inject::released::tests::a_readopt_refuses_a_copy_with_a_tracked_file_and_one_whose_tracked_state_cannot_be_verified`, `inject::released::tests::the_fail_closed_default_refuses_every_readopt_inside_a_repository` |
| `sk75` | readopt never marks the name readopted | 2 | `inject::released::tests::a_readopt_overwrites_with_the_store_copy_clears_the_release_and_marks_it_for_the_next_session`, `inject::released::tests::a_readopted_copy_hand_edited_again_before_any_session_claims_it_is_never_overwritten_unseen` |
| `sk76` | the fingerprint follows a link child (the metadata read follows links) | 2 | `inject::fingerprint::tests::a_junction_or_symlink_child_is_excluded_from_the_fingerprint_and_never_followed`, `inject::tests::pruning_a_skill_dir_that_contains_a_nested_junction_leaves_the_target_untouched` |
| `sk77` | the fingerprint follows a link root | 2 | `inject::fingerprint::tests::a_junction_at_the_skill_dir_itself_cannot_be_fingerprinted`, `inject::tests::a_link_at_a_claimed_skill_dir_is_kept_and_never_written_through_and_its_target_survives` |
| `sk78` | a locked role trusts an agent stamped bundled name | 1 | `inject::tests::a_bundled_name_that_an_agent_stamped_is_withheld_from_a_locked_role_even_as_the_forced_doctrine_skill` |
| `sk79` | the forced doctrine skill bypasses locked role trust | 1 | `inject::tests::a_bundled_name_that_an_agent_stamped_is_withheld_from_a_locked_role_even_as_the_forced_doctrine_skill` |
| `sk80` | the capability gate drops the worktree requirement | 1 | `inject::tests::a_capability_bound_skill_needs_both_the_grant_and_a_worktree_cwd_unless_a_subset_names_it` |
| `sk81` | the escape check never fires | 3 | `inject::released::tests::a_dot_claude_that_escapes_the_working_directory_reads_as_nothing_released_and_refuses_a_readopt`, `inject::target::tests::a_directory_that_resolves_outside_the_cwd_is_refused_and_one_inside_is_not`, `inject::tests::a_dot_claude_that_resolves_outside_the_working_directory_receives_nothing` |
| `sk82` | the per skill escape check never fires | 3 | `inject::released::tests::a_released_skill_dir_that_is_a_link_out_of_the_working_directory_is_neither_read_nor_written`, `inject::target::tests::a_directory_that_resolves_outside_the_cwd_is_refused_and_one_inside_is_not`, `inject::target::tests::a_child_literally_named_with_two_leading_dots_counts_as_escaped_as_the_reference_reads_it` |
| `sk83` | the strip withholds nothing up front | 1 | `permission_guard::tests::a_quoted_key_or_an_unrecognised_frontmatter_shape_is_withheld_whole_and_never_surgically_stripped` |
| `sk84` | a strip failure delivers the skill | 2 | `inject::place::tests::the_would_place_probe_matches_a_real_placement_and_leaves_no_scratch_behind`, `inject::tests::a_skill_that_cannot_be_stripped_clean_is_withheld_and_quarantined_not_delivered` |
| `sk85` | a human stamped copy is stripped | 1 | `inject::tests::a_permission_widening_construct_is_stripped_from_an_agent_stamped_copy_and_never_from_a_human_one` |
| `sk86` | last placed accumulates instead of being replaced | 1 | `inject::tests::a_claimed_copy_is_refreshed_from_the_store_while_it_is_still_the_one_loom_placed` |
| `sk87` | a repeat release refreshes its first seen time | 1 | `inject::sidecar::tests::a_release_keeps_its_first_reason_and_time_and_a_clear_removes_it` |
| `sk88` | inject does not take the store lock | 1 | `inject::tests::inject_waits_while_a_rest_write_holds_the_store_lock_and_runs_once_it_is_released` |
| `sk89` | readopt does not take the store lock | 1 | `inject::released::tests::every_released_entry_point_waits_while_a_rest_write_holds_the_store_lock` |
| `sk91` | a panicking liveness check prunes the entry | 1 | `inject::tests::a_session_that_may_throw_for_one_id_keeps_that_entry_and_a_dead_one_is_pruned_from_the_manifest` |
| `sk92` | the exclude goes to the private git dir | 2 | `inject::env::tests::a_worktree_pointer_resolves_through_its_private_dir_to_the_shared_common_dir`, `inject::tests::the_exclude_entries_land_in_the_common_dir_of_a_linked_worktree_and_are_written_once` |
| `sk93` | manifest entries are not validated | 6 | `inject::manifest::tests::only_a_valid_kebab_slug_is_a_safe_entry`, `inject::manifest::tests::a_manifest_is_read_per_session_with_every_entry_validated`, `inject::tests::a_planted_manifest_cannot_name_a_path_outside_the_skills_directory` (and the legacy-array and sidecar parse tests) |
| `sk94` | fingerprint paths sort by byte order | 2 | `inject::fingerprint::tests::paths_sort_by_utf16_unit_so_an_astral_name_precedes_a_later_bmp_name`, `inject::fingerprint::tests::every_fingerprint_the_reference_computed_is_reproduced_byte_for_byte` |
| `sk95` | a transient rename failure is not retried | 2 | `fs_guard::tests::a_rename_that_fails_transiently_is_retried_until_it_lands`, `fs_guard::tests::a_rename_that_keeps_failing_or_fails_for_good_is_an_error_and_removes_its_temp_file` |
| `sk96` | append text follows a link | 1 | `fs_guard::tests::an_append_creates_the_parents_appends_and_refuses_a_link_in_the_path_or_as_the_file` |
| `sk97` | the unique atomic write follows a link | 1 | `fs_guard::tests::a_unique_atomic_write_through_a_link_component_is_refused` |
| `sk98` | the pending age bound is ignored | 1 | `inject::reclaim::tests::an_orphan_still_unresolved_after_thirty_days_is_released_as_abandoned` |
| `sk99` | the shared locked-role check drops setup | 1 | `inject::tests::the_locked_roles_are_exactly_the_five_profile_roles_other_than_manager_and_worker` |
| `sk100` | the worktrees directory itself is a worktree cwd | 2 | `inject::reclaim::tests::a_cwd_under_the_worktrees_directory_is_a_worktree_cwd_and_the_directory_itself_is_not`, `inject::target::tests::a_cwd_below_the_worktrees_directory_is_a_worktree_cwd_and_nothing_else_is` |
| `sk101` | the no repo reclaim ignores the want gate (decision f4e93dbf) | 1 | `inject::reclaim::tests::without_a_repository_a_dead_claim_no_call_wants_stays_pending_until_one_does` |
| `sk102` | a cached verdict is consumed by a call that does not want the name (decision f4e93dbf) | 1 | `inject::reclaim::tests::a_cached_untracked_verdict_is_consumed_only_by_a_call_that_wants_the_name` |
| `sk103` | a re placed name keeps its released record | 1 | `inject::tests::a_released_name_is_cleared_once_a_live_session_places_it_again` |
| `sk104` | a pruned name keeps its released record | 1 | `inject::tests::a_released_name_is_cleared_once_its_unwanted_copy_is_pruned` |
| `sk105` | the pending record cap is not enforced | 1 | `inject::reclaim::tests::pending_records_over_the_cap_are_dropped_oldest_first_and_recorded_as_abandoned` |
| `sk106` | a pending record over the cap is not recorded as abandoned | 1 | `inject::reclaim::tests::pending_records_over_the_cap_are_dropped_oldest_first_and_recorded_as_abandoned` |
| `sk107` | the released record cap is not enforced by an injection | 1 | `inject::tests::the_released_and_readopted_records_are_each_bounded_to_two_hundred_and_the_oldest_go_first` |
| `sk108` | the readopted record cap is not enforced by an injection | 1 | `inject::tests::the_released_and_readopted_records_are_each_bounded_to_two_hundred_and_the_oldest_go_first` |
| `sk109` | a readopt bounds the released records too | 1 | `inject::released::tests::a_readopt_bounds_only_the_readopted_records_never_the_released_ones` |
| `sk110` | the liveness check is asked about the calling session | 1 | `inject::tests::the_liveness_check_is_asked_about_every_other_session_and_never_about_the_calling_one` |
| `sk111` | a worktree keeps a pending reclaim record | 1 | `inject::reclaim::tests::a_worktree_never_keeps_a_pending_reclaim_record` |
| `sk112` | an in cwd child named with two leading dots is not escaped | 1 | `inject::target::tests::a_child_literally_named_with_two_leading_dots_counts_as_escaped_as_the_reference_reads_it` |
| `sk113` | a pending record keeps duplicate dead fingerprints | 1 | `inject::sidecar::tests::a_pending_records_dead_fingerprints_are_read_without_duplicates_as_the_reference_reads_them` |
| `sk114` | the would place probe is created into a directory already there | 3 | `inject::place::tests::the_probe_is_never_created_in_a_directory_that_already_sits_at_its_name`, `inject::place::tests::the_probe_is_never_created_through_a_link_planted_at_its_name`, `inject::place::tests::a_probe_whose_every_candidate_name_is_taken_is_not_created` |
| `sk115` | a walk follows a link | 1 | `fs_guard::tests::the_walk_lists_regular_files_with_slash_paths_and_never_follows_a_directory_link` |
| `sk116` | a users directory refuses any reparse point | 1 | `fs_guard::tests::a_users_directory_refuses_only_what_redirects_a_path_and_the_stores_refuse_any_reparse_point` |
| `sk117` | the sidecar and manifest are written compact | 1 | `inject::tests::a_real_shape_sidecar_and_manifest_read_and_written_back_equal_the_text_json_stringify_writes` |
| `sk121` | a name another session claims skips the fingerprint gate | 1 | `inject::tests::a_copy_another_session_hand_edited_survives_a_first_time_claimant_and_is_not_claimed_by_it` |
| `sk118` | a forbidden skip does not fail (`loom-contract`) | 1 | `test_support::tests::a_skip_passes_by_default_and_fails_when_skips_are_forbidden` |
| `sk119` | an edit after the orphan was remembered is replaced by the repair | 2 | `inject::reclaim::tests::an_edit_landing_after_the_orphan_was_remembered_is_released_as_modified_and_never_replaced`, `inject::reclaim::tests::a_dead_claim_edited_since_is_released_as_modified_and_its_pending_record_dropped` |
| `sk120` | a failed tracked check is not backed off | 1 | `inject::reclaim::tests::a_tracked_check_that_fails_backs_off_for_an_hour_and_leaves_the_orphan_pending` |

Not killable alone, named: the `waiting` wait in `finishes_while_store_locked` (`inject/testing.rs`). It only makes a missing lock observable without a timing band; skipping it leaves the correct code green and, with `sk88` or `sk89`, turns a kill into a race. `sk88` and `sk89` are the controls (both KILLED above). `L3`'s change to classify fingerprint children by `fs_guard::is_link` has no mutant of its own on Linux: a symlink child is skipped by `std` either way, and the extra branch only matters for a non-surrogate reparse point, which cannot be made on CI (cutover D19, D36); `sk76` pins the never-follow half.

## Named gaps

- **Judge mutants `m5240` to `m5259`: none, reserved and unused.** No judge scenario reaches round B until P8-5 (the session spawn) and the projects-routes card land.
- The shared-cwd dead-claim reclaim and every tracked-state refusal of the readopt are exercised against a fake `TrackedCheck` and the fail-closed default only. The real `git ls-files` is P8-6's hardened call (record `356538ef`).
- The quarantine fallbacks when a delete fails (rename aside, the stub `SKILL.md`) have no fault seam for a locked file: the rename-aside move is tested directly (`move_aside`), the stub step is not.
- A crash between a temp write and its rename; two processes on one working directory.
- A cloud placeholder or a deduplicated file in a user's directory (cutover D36): the rule is pinned over attribute values, no real file of that kind can be made on CI. Non-UTF-8 file names (Linux) are reasoned, not run (cutover D19).
- The B1 accounting (`judge/traceability/b1-fsgit-round15.tsv`) now names every TS assertion of the 13 rows; 19 of 72 assertions of `skills-inject-same-session-fingerprint.mjs` are asserted by Rust tests, and most of the multi-session variant cases are not. That is the largest open gap of the card.
- The park tests (`parks_on_the_store_lock` in `inject/tests.rs`, `parks` in `inject/released/tests.rs`) carry the `StoreLock` obligation of the race test the card deleted: each proves a call waits for the store lock rather than racing a store write.
- `loom_skills::inject` has no production caller yet (D-i of the checkpoint).
- Board check for an owner of the three `/api/projects/:id/skills/released*` routes: a `tasks_list` search by title `released` (all columns) found only the TS-era cards `8b38b920` and `75ea3f73` (done) and this card; `project` found none either. **No card owns the routes.**
- `wouldPlace`'s probe copy and the creation of `.claude/skills` are the only two writes outside `fs_guard` (cutover D28, D21); every other write, delete, rename and append in `inject*` is an `fs_guard` call. The probe directory is now made exclusively under an unpredictable name (`create_dir`, never `create_dir_all`).

## For the Lead's Windows run (full paths, `loom-skills`; set `LOOM_TEST_NO_SKIP=1`; the junction tests create their own junctions in a temp directory)

1. `inject::tests::a_dot_claude_link_that_resolves_inside_the_working_directory_still_gets_its_skills`
2. `inject::tests::a_skills_directory_link_that_resolves_inside_the_working_directory_still_gets_its_skills`
3. `inject::tests::a_dot_claude_that_resolves_outside_the_working_directory_receives_nothing`
4. `inject::tests::a_skills_directory_that_resolves_outside_the_working_directory_receives_nothing`
5. `inject::tests::a_link_at_a_claimed_skill_dir_is_kept_and_never_written_through_and_its_target_survives`
6. `inject::tests::pruning_a_skill_dir_that_contains_a_nested_junction_leaves_the_target_untouched`
7. `inject::fingerprint::tests::a_junction_or_symlink_child_is_excluded_from_the_fingerprint_and_never_followed`
8. `inject::fingerprint::tests::a_junction_at_the_skill_dir_itself_cannot_be_fingerprinted`
9. `inject::released::tests::a_released_skill_dir_that_is_a_link_out_of_the_working_directory_is_neither_read_nor_written`
10. `inject::released::tests::a_dot_claude_that_escapes_the_working_directory_reads_as_nothing_released_and_refuses_a_readopt`
11. `inject::target::tests::a_directory_that_resolves_outside_the_cwd_is_refused_and_one_inside_is_not`
12. `fs_guard::tests::a_users_directory_refuses_only_what_redirects_a_path_and_the_stores_refuse_any_reparse_point` (the reparse classifier, pure)
13. `fs_guard::tests::a_link_under_a_users_directory_is_still_refused_for_a_write` (a real junction under a user's directory)
14. `inject::place::tests::the_probe_is_never_created_through_a_link_planted_at_its_name` (the exclusive probe, a real junction)
15. `fs_guard::tests::the_walk_lists_regular_files_with_slash_paths_and_never_follows_a_directory_link`
16. `fs_guard::tests::a_unique_atomic_write_through_a_link_component_is_refused`

Fix round 2 adds one test to name in the Windows run (no link needed, so it is not one of the 16): `inject::tests::a_copy_another_session_hand_edited_survives_a_first_time_claimant_and_is_not_claimed_by_it`.

Under `LOOM_TEST_NO_SKIP=1` a test that cannot create its link fails instead of returning early, so a green run of these 16 means the junctions were made. Not in the 16 (Windows-only or Windows-folding, from the previous round): `inject::env::tests::a_worktree_dot_git_file_with_a_drive_letter_path_resolves_the_common_dir`, `inject::env::tests::the_cwd_comparison_key_folds_case_only_where_the_file_system_does`, `inject::target::tests::windows_compares_paths_case_insensitively_and_other_platforms_do_not`; the Lead's run of the whole crate covers them.
