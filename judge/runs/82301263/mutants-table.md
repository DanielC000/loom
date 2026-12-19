The failing-test column shows only the first 3 FAILED names the runner printed per mutant (`mutate.mjs` prints no more); the log has the count (`failed=N`). For `m5671` and `m5672` the 3 shown are race tests that fail incidentally, so `mutants-10.txt` reruns both filtered to `setup_tools::tests::project_update::the_vault_checks_run_in_the_references_order_and_a_refusal_writes_nothing`: each is KILLED by that one direct test (`ran=1 failed=1`).

| id | mutant | verdict | failing test(s), first 3 shown |
| --- | --- | --- | --- |
| m5642 | config-refusal-text-changed | KILLED | `project_create::a_valid_config_is_stored_and_no_session_env_key_ever_reaches_the_reply`, `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing`, `project_init::the_config_is_judged_before_the_target_and_a_refused_target_makes_nothing` |
| m5643 | create-empty-vault-path-validated | KILLED | `project_create::an_empty_vault_path_binds_no_vault_and_is_not_validated` |
| m5644 | create-git-repo-check-dropped | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5645 | create-repo-not-git-text-changed | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5646 | create-code-triple-skipped | KILLED | `project_create::a_vault_equal_to_the_repo_of_a_code_project_is_refused`, `project_create::a_vault_inside_another_projects_repo_is_refused_on_both_branches`, `project_create::a_vault_inside_the_repo_is_refused_and_no_vault_root_is_made` |
| m5647 | create-code-pairing-made-intentional | KILLED | `project_create::a_vault_equal_to_the_repo_of_a_code_project_is_refused` |
| m5648 | create-vault-root-never-made | KILLED | `project_create::a_vault_beside_the_repo_is_bound_and_its_root_is_made` |
| m5649 | create-vault-root-made-before-the-triple-check | KILLED | `project_create::a_vault_inside_the_repo_is_refused_and_no_vault_root_is_made` |
| m5650 | create-vault-defaults-to-the-repo | KILLED | `project_create::a_code_project_binds_with_the_references_row_and_no_vault_unless_one_is_given`, `project_create::a_leading_tilde_is_expanded_before_the_repo_is_looked_at_and_before_it_is_stored`, `project_create::a_pin_that_appears_between_the_walk_and_the_insert_is_refused_by_the_insert_itself` |
| m5651 | create-neither-path-text-changed | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5652 | create-vault-not-a-directory-text-changed | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5653 | create-vault-only-triple-skipped | KILLED | `project_create::a_vault_inside_another_projects_repo_is_refused_on_both_branches` |
| m5654 | create-vault-only-pairing-not-intentional | KILLED | `project_create::a_vault_only_project_binds_the_folder_as_repo_and_vault_and_runs_no_git` |
| m5655 | create-vault-only-flag-not-set | KILLED | `project_create::a_vault_only_project_binds_the_folder_as_repo_and_vault_and_runs_no_git` |
| m5656 | create-insert-pin-conflict-ignored | KILLED | `project_create::a_pin_that_appears_between_the_walk_and_the_insert_is_refused_by_the_insert_itself`, `project_create::a_repo_another_project_pins_elsewhere_is_refused_with_the_pin_text_and_writes_nothing` |
| m5657 | create-identity-read-for-a-vault-only-project | KILLED | `project_create::a_vault_only_project_binds_the_folder_as_repo_and_vault_and_runs_no_git` |
| m5658 | create-identity-advisory-dropped | KILLED | `project_create::an_identity_the_repository_lacks_rides_the_reply_last_and_never_blocks_the_bind`, `project_create::an_identity_wrong_for_the_origin_host_is_the_hosts_advisory` |
| m5659 | reply-advisory-key-renamed | KILLED | `project_create::an_identity_the_repository_lacks_rides_the_reply_last_and_never_blocks_the_bind`, `project_create::an_identity_wrong_for_the_origin_host_is_the_hosts_advisory`, `project_init::an_explicit_directory_name_names_the_directory_and_a_missing_identity_is_the_advisory_last` |
| m5660 | new-project-without-the-default-deny-globs | KILLED | `project_create::a_code_project_binds_with_the_references_row_and_no_vault_unless_one_is_given` |
| m5661 | create-tilde-not-expanded | KILLED | `project_create::a_leading_tilde_is_expanded_before_the_repo_is_looked_at_and_before_it_is_stored` |
| m5662 | init-default-kind-is-vault | KILLED | `project_init::a_failed_git_init_is_its_text_and_leaves_no_directory_and_no_project`, `project_init::a_git_project_gets_a_new_directory_a_git_init_the_decision_store_and_no_vault`, `project_init::a_fault_while_the_directory_is_being_made_removes_what_was_made` |
| m5663 | init-vault-kind-binds-no-vault | KILLED | `project_init::a_vault_project_is_a_plain_folder_that_is_its_own_vault_and_runs_no_git` |
| m5664 | init-pin-preflight-dropped | KILLED | `project_init::a_pin_held_on_the_predicted_directory_is_refused_before_anything_is_made` |
| m5665 | init-directory-kept-when-making-it-faults | KILLED | `project_init::a_fault_while_the_directory_is_being_made_removes_what_was_made` |
| m5666 | init-directory-kept-when-the-insert-faults | KILLED | `project_init::a_fault_after_the_directory_is_made_removes_it_and_creates_no_project`, `project_init::a_store_fault_on_the_insert_is_a_tool_error_with_no_store_text_and_removes_the_directory` |
| m5667 | init-directory-removed-on-an-insert-pin-conflict | KILLED | `project_init::a_pin_that_appears_after_the_directory_is_made_is_refused_and_the_directory_stays` |
| m5668 | init-identity-read-for-a-vault-project | KILLED | `project_init::a_vault_project_is_a_plain_folder_that_is_its_own_vault_and_runs_no_git` |
| m5669 | init-git-never-run | KILLED | `project_init::a_failed_git_init_is_its_text_and_leaves_no_directory_and_no_project`, `project_init::a_fault_while_the_directory_is_being_made_removes_what_was_made`, `project_init::a_git_project_gets_a_new_directory_a_git_init_the_decision_store_and_no_vault` |
| m5670 | update-project-found-by-exact-id-only | KILLED | `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal`, `project_update::a_prefix_resolves_and_a_reserved_project_is_refused_before_any_path_is_judged` |
| m5671 | update-vault-path-check-dropped | KILLED | `project_update::a_project_deleted_between_the_checks_and_the_write_is_not_found`, `project_update::a_project_that_moves_on_a_fact_the_checks_never_read_is_updated`, `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5672 | update-triple-check-dropped | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written`, `project_update::a_project_deleted_between_the_checks_and_the_write_is_not_found`, `project_update::a_project_that_moves_on_a_fact_the_checks_never_read_is_updated` |
| m5673 | update-pairing-not-intentional | KILLED | `project_update::a_vault_only_project_may_keep_its_vault_on_its_own_repo_even_when_that_folder_is_a_git_repo` |
| m5674 | update-own-project-counted-as-foreign | KILLED | `project_update::a_stored_vault_that_does_not_change_is_not_judged_against_other_projects_again`, `project_update::a_vault_only_project_may_keep_its_vault_on_its_own_repo_even_when_that_folder_is_a_git_repo`, `project_update::the_vault_checks_run_in_the_references_order_and_a_refusal_writes_nothing` |
| m5675 | update-vault-only-unpair-guard-dropped | KILLED | `project_update::the_vault_checks_run_in_the_references_order_and_a_refusal_writes_nothing` |
| m5676 | update-fresh-row-recheck-dropped | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5677 | recheck-ignores-the-repo-path | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5678 | recheck-ignores-the-vault-path | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5679 | recheck-ignores-the-vault-only-flag | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5680 | recheck-ignores-the-repo-registry | KILLED | `project_update::a_project_that_moves_on_a_judged_fact_between_the_checks_and_the_write_is_refused_and_nothing_is_written` |
| m5681 | update-config-replaces-instead-of-merging | KILLED | `project_update::a_human_set_permission_mode_is_never_changed_through_an_update`, `project_update::the_config_is_judged_by_the_agent_validator_merged_into_the_stored_one_and_never_loosens_a_human_mode` |
| m5690 | template-applied-as-a-human | KILLED | `templates::a_manager_profile_is_never_bound_in_a_project_no_manager_session_can_start_in` |
| m5691 | template-home-guard-ignored | KILLED | `templates::a_manager_profile_is_never_bound_in_a_project_no_manager_session_can_start_in` |
| m5692 | template-list-keeps-the-board-seed | KILLED | `templates::the_list_is_every_template_with_its_roster_and_no_board_seed_or_prompt` |
| m5693 | pre-check-judges-the-first-profile-of-a-name | KILLED | `workflow_template::tests::the_assignable_pre_check_names_the_first_offending_agent_without_the_apply_prefix_and_leaves_an_unknown_profile_to_the_plan` |
| m5694 | pre-check-text-carries-the-apply-prefix | KILLED | `workflow_template::tests::the_assignable_pre_check_names_the_first_offending_agent_without_the_apply_prefix_and_leaves_an_unknown_profile_to_the_plan` |
| m5695 | pre-check-judged-as-a-human | KILLED | `workflow_template::tests::the_assignable_pre_check_names_the_first_offending_agent_without_the_apply_prefix_and_leaves_an_unknown_profile_to_the_plan` |
| m5696 | edit-refusal-reported-as-not-found | KILLED | `project_config_safe::tests::an_edit_reads_the_row_it_decides_on_and_an_unknown_project_never_reaches_the_decision` |
| m5697 | edit-fields-not-written-with-the-config | KILLED | `project_config_safe::tests::an_edit_writes_the_config_and_the_fields_together_or_neither_and_records_one_history_row` |
| m5698 | edit-fields-not-written-without-a-config | KILLED | `project_config_safe::tests::an_edit_writes_the_config_and_the_fields_together_or_neither_and_records_one_history_row` |
| m5699 | edit-refused-config-reported-as-corrupt | KILLED | `project_config_safe::tests::an_edit_writes_the_config_and_the_fields_together_or_neither_and_records_one_history_row` |
| m5700 | create-config-judged-after-the-vault-path | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5701 | create-vault-path-not-validated-for-a-code-project | KILLED | `project_create::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5702 | init-config-never-judged | KILLED | `project_init::the_config_is_judged_before_the_target_and_a_refused_target_makes_nothing` |
| m5703 | template-unknown-template-judged-before-the-reserved-project | KILLED | `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else`, `templates::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5704 | update-history-actor-not-the-session | KILLED | `project_update::a_config_and_a_name_land_together_with_one_history_row` |
| m5705 | update-reply-is-the-raw-project | KILLED | `project_update::a_rename_answers_the_project_fields_with_the_session_env_masked_and_stores_only_the_name` |
| m5706 | update-not-found-text-changed | KILLED | `project_update::a_project_deleted_between_the_checks_and_the_write_is_not_found` |
| m5707 | update-name-never-written | KILLED | `project_update::a_config_and_a_name_land_together_with_one_history_row`, `project_update::a_project_that_moves_on_a_fact_the_checks_never_read_is_updated`, `project_update::a_rename_answers_the_project_fields_with_the_session_env_masked_and_stores_only_the_name` |
| m5708 | template-project-not-found-text-changed | KILLED | `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else`, `templates::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5709 | template-reserved-project-allowed | KILLED | `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else`, `templates::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5710 | template-unknown-text-changed | KILLED | `templates::the_refusals_run_in_the_references_order_and_each_writes_nothing` |
| m5711 | template-profile-pre-check-dropped | KILLED | `templates::every_agents_profile_is_judged_before_any_is_planned_with_the_pre_checks_own_text` |
| m5712 | create-fault-propagates-as-a-protocol-error | KILLED | `project_create::a_store_fault_is_a_tool_error_with_no_store_text_and_binds_nothing` |
| m5713 | init-fault-propagates-as-a-protocol-error | KILLED | `project_init::a_fault_after_the_directory_is_made_removes_it_and_creates_no_project`, `project_init::a_fault_while_the_directory_is_being_made_removes_what_was_made`, `project_init::a_store_fault_on_the_insert_is_a_tool_error_with_no_store_text_and_removes_the_directory` |
| m5714 | update-fault-propagates-as-a-protocol-error | KILLED | `project_update::a_store_fault_is_an_ordinary_error_result_with_no_store_text_and_writes_nothing` |
| m5715 | apply-fault-propagates-as-a-protocol-error | KILLED | `templates::a_store_fault_is_an_ordinary_error_result_with_no_store_text_and_stands_up_nothing` |
| m5716 | origin-host-not-lower-cased | KILLED | `git::tests::an_origin_host_is_read_from_the_scheme_and_scp_forms_and_lower_cased` |
| m5717 | a-github-subdomain-is-not-github | KILLED | `git::tests::the_host_rule_warns_for_a_noreply_identity_off_github_and_a_real_one_on_it_and_for_nothing_else` |
| m5718 | noreply-test-inverted | KILLED | `git::tests::a_resolved_identity_is_judged_against_the_origin_host_and_an_unreadable_origin_adds_nothing`, `git::tests::the_host_rule_warns_for_a_noreply_identity_off_github_and_a_real_one_on_it_and_for_nothing_else` |
| m5719 | scp-form-needs-no-colon | KILLED | `git::tests::an_origin_host_is_read_from_the_scheme_and_scp_forms_and_lower_cased` |

70 mutants, 70 KILLED.
