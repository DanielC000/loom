| id | mutant | verdict | log | killed by |
| --- | --- | --- | --- | --- |
| p01 | create-key-check-dropped | KILLED | mutants-1.txt | `profile_create_checks_the_forbidden_keys_before_anything_else` |
| p02 | create-locked-skills-leg-dropped | SURVIVED (equivalent) | mutants-5.txt |  |
| p03 | create-role-leg-dropped | KILLED | mutants-1.txt | `profile_create_refuses_every_role_but_manager_worker_and_none_and_creates_nothing` |
| p04 | create-reply-names-wrong-id | KILLED | mutants-5.txt | `profile_create_answers_the_stored_row_under_the_id_it_minted` |
| p05 | update-locked-current-role-check-dropped | KILLED | mutants-1.txt | `profile_update_refuses_a_locked_profile_and_an_unknown_one`, `profile_update_checks_the_current_role_before_the_patch_and_the_keys_before_validation` |
| p06 | update-patch-id-kept | KILLED | mutants-1.txt | `profile_update_drops_the_id_from_the_patch_and_never_touches_a_human_only_field` |
| p07 | update-key-check-dropped | KILLED | mutants-2.txt | `profile_update_checks_the_current_role_before_the_patch_and_the_keys_before_validation` |
| p08 | update-merged-id-kept | KILLED | mutants-2.txt | `a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first`, `profile_update_refuses_a_locked_profile_and_an_unknown_one`, `a_manager_profile_already_bound_in_a_reserved_home_stays_editable_for_other_fields` |
| p09 | update-patch-not-merged | KILLED | mutants-2.txt | `a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first`, `a_manager_profile_already_bound_in_a_reserved_home_stays_editable_for_other_fields`, `profile_update_refuses_a_locked_profile_and_an_unknown_one` |
| p10 | update-previous-role-not-passed-to-validator | SURVIVED (equivalent) | mutants-5.txt |  |
| p11 | update-patch-not-passed-to-validator | KILLED | mutants-5.txt | `a_patch_that_would_make_a_profile_assistant_is_refused_by_the_validator_before_the_setup_role_rule` |
| p12 | update-bound-agents-unfiltered | KILLED | mutants-5.txt | `only_agents_bound_to_the_edited_profile_count_against_a_role_change` |
| p13 | update-capability-carryover-leg-dropped | KILLED | mutants-2.txt | `a_role_change_is_refused_while_the_stored_profile_carries_a_human_set_capability` |
| p14 | update-bound-grant-leg-dropped | KILLED | mutants-2.txt | `a_role_change_or_a_relaxed_restriction_is_refused_while_a_bound_agent_carries_its_own_grant` |
| p15 | update-locked-skills-leg-dropped | KILLED | mutants-2.txt | `a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first` |
| p16 | update-skills-carryover-leg-dropped | KILLED | mutants-2.txt | `a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first` |
| p17 | update-resulting-role-leg-dropped | KILLED | mutants-2.txt | `a_locked_resulting_role_is_refused_and_a_skills_subset_on_one_names_the_skills_rule_first` |
| p18 | update-manager-flip-check-never-runs | KILLED | mutants-2.txt | `flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start`, `profile_update_is_one_database_job_so_no_agent_can_be_bound_between_its_checks_and_its_write` |
| p19 | update-manager-flip-check-runs-for-a-profile-already-manager | KILLED | mutants-2.txt | `a_manager_profile_already_bound_in_a_reserved_home_stays_editable_for_other_fields` |
| p20 | update-checks-split-from-the-write-by-an-extra-job | KILLED | mutants-2.txt | `profile_update_is_one_database_job_so_no_agent_can_be_bound_between_its_checks_and_its_write` |
| p21 | update-reach-event-not-filed | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| p22 | update-reach-event-source-wrong | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| p23 | update-reply-omits-the-reach | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| p24 | update-reply-reach-not-narrowed-to-live-projects | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| p25 | update-live-list-includes-an-archived-project | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| p26 | stranded-home-leg-dropped | KILLED | mutants-2.txt | `flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start` |
| p27 | stranded-reserved-leg-dropped | KILLED | mutants-2.txt | `flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start`, `profile_update_is_one_database_job_so_no_agent_can_be_bound_between_its_checks_and_its_write` |
| p28 | stranded-names-the-first-agent-not-the-bound-one | KILLED | mutants-2.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count`, `flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start` |
| p29 | assign-untouchable-check-dropped | KILLED | mutants-2.txt | `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| p30 | assign-unknown-profile-message-changed | KILLED | mutants-2.txt | `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| p31 | assign-assignable-check-dropped | KILLED | mutants-2.txt | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable` |
| p32 | untouchable-rig-role-ignored | KILLED | mutants-2.txt | `a_locked_agent_is_refused_before_its_prompt_edit_is_judged`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| p33 | untouchable-project-ignored | KILLED | mutants-2.txt | `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| p34 | rebind-old-profile-unread | KILLED | mutants-2.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise`, `profile_assign_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant` |
| p35 | rebind-new-profile-unread | KILLED | mutants-2.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `profile_assign_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant` |
| p36 | rebind-grant-refusal-dropped | KILLED | mutants-2.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise`, `profile_assign_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant` |
| p37 | rebind-audit-source-wrong | KILLED | mutants-2.txt | `profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules` |
| p38 | rebind-event-dropped-from-the-plan | KILLED | mutants-2.txt | `profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules` |
| p39 | rebind-reach-dropped-from-the-reply | KILLED | mutants-2.txt | `agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise`, `profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules` |
| p40 | rebind-leaves-the-human-schedules | KILLED | mutants-2.txt | `agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders`, `profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules` |
| p41 | rebind-reach-not-inserted-in-the-reply | KILLED | mutants-2.txt | `agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise`, `profile_assign_reports_a_widening_rebind_files_its_event_and_demotes_the_agents_human_schedules` |
| p42 | rename-scope-forgets-the-agents-own-name | KILLED | mutants-5.txt | `agent_update_may_rename_an_agent_to_a_casing_of_its_own_name` |
| g01 | agent-create-unknown-project-message-changed | KILLED | mutants-3.txt | `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else` |
| g02 | agent-create-reserved-project-check-dropped | KILLED | mutants-3.txt | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable`, `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else` |
| g03 | agent-create-unknown-profile-message-changed | KILLED | mutants-3.txt | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable` |
| g04 | agent-create-assignable-check-dropped | KILLED | mutants-3.txt | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable` |
| g05 | agent-create-name-not-resolved | KILLED | mutants-3.txt | `agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position`, `agent_create_refuses_an_empty_name_and_a_name_twin_and_writes_nothing` |
| g06 | agent-create-position-zero | KILLED | mutants-3.txt | `agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position` |
| g07 | agent-create-prompt-dropped | KILLED | mutants-3.txt | `agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position` |
| g08 | agent-create-profile-unbound | KILLED | mutants-3.txt | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable` |
| g09 | agent-create-mints-an-endpoint | KILLED | mutants-3.txt | `agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position` |
| g10 | agent-create-mints-a-connection-grant | KILLED | mutants-3.txt | `agent_create_answers_the_reference_row_in_key_order_and_numbers_the_position` |
| g11 | agent-update-untouchable-check-dropped | KILLED | mutants-3.txt | `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal`, `a_locked_agent_is_refused_before_its_prompt_edit_is_judged`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| g12 | agent-update-prompt-edit-ignored | KILLED | mutants-3.txt | `a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing`, `agent_update_edits_the_prompt_in_exactly_one_of_three_ways`, `agent_update_never_writes_a_prompt_too_large_to_answer_inline` |
| g13 | agent-update-name-not-sent-to-the-validator | KILLED | mutants-3.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `agent_update_refuses_what_the_agent_patch_validator_refuses_before_any_rebind_check`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| g14 | agent-update-prompt-not-sent-to-the-validator | KILLED | mutants-3.txt | `a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing`, `agent_update_edits_the_prompt_in_exactly_one_of_three_ways`, `agent_update_never_writes_a_prompt_too_large_to_answer_inline` |
| g15 | agent-update-profile-clear-ignored | KILLED | mutants-3.txt | `agent_update_refuses_a_rebind_that_would_widen_an_agent_carrying_its_own_grant_and_reports_the_reach_otherwise`, `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| g16 | agent-update-profile-existence-not-checked | KILLED | mutants-3.txt | `agent_update_refuses_what_the_agent_patch_validator_refuses_before_any_rebind_check` |
| g17 | agent-update-assignable-check-dropped | KILLED | mutants-3.txt | `agent_update_refuses_a_profile_that_is_locked_or_carries_a_human_only_field` |
| g18 | agent-update-size-check-reads-an-empty-prompt | KILLED | mutants-3.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `agent_update_never_writes_a_prompt_too_large_to_answer_inline` |
| g19 | agent-update-plain-edit-takes-the-rebind-path | KILLED | mutants-3.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline`, `agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders` |
| k01 | configure-permission-mode-guard-never-refuses | KILLED | mutants-3.txt | `a_human_set_permission_mode_is_never_loosened_or_removed_by_a_patch` |
| k02 | configure-rotation-guard-off | KILLED | mutants-3.txt | `the_rotation_guard_lets_markers_grow_and_the_floor_rise_and_the_reply_shows_the_stored_result` |
| k03 | configure-deny-guard-off | KILLED | mutants-3.txt | `permission_deny_only_ever_grows_through_the_tool` |
| k04 | configure-reply-keeps-the-session-env | KILLED | mutants-3.txt | `the_reply_never_echoes_a_session_env_value_and_masks_the_alert_webhook_url` |
| k05 | configure-reply-leaves-the-webhook-unmasked | KILLED | mutants-3.txt | `the_reply_never_echoes_a_session_env_value_and_masks_the_alert_webhook_url` |
| k06 | configure-session-env-lengths-in-code-points | KILLED | mutants-3.txt | `the_reply_never_echoes_a_session_env_value_and_masks_the_alert_webhook_url` |
| k07 | configure-history-actor-loses-the-session | KILLED | mutants-3.txt | `the_write_is_recorded_in_the_config_history_as_the_setup_session` |
| k08 | configure-reply-ok-false | KILLED | mutants-3.txt | `a_patch_is_deep_merged_into_the_stored_override_and_the_reply_names_the_project` |
| k09 | configure-refusal-lists-no-valid-keys | KILLED | mutants-3.txt | `a_rotation_marker_the_validator_refuses_reaches_the_reply_and_writes_nothing`, `every_human_only_or_unknown_key_is_refused_with_the_valid_key_list_and_nothing_is_written` |
| k10 | configure-refusal-loses-its-prefix | KILLED | mutants-3.txt | `a_rotation_marker_the_validator_refuses_reaches_the_reply_and_writes_nothing`, `every_human_only_or_unknown_key_is_refused_with_the_valid_key_list_and_nothing_is_written` |
| r01 | rebind-role-axis-never-moves | KILLED | mutants-4.txt | `a_rebind_under_a_carried_grant_is_refused_with_the_reference_text`, `a_profile_edit_is_refused_while_any_bound_agent_carries_a_grant`, `the_axes_are_a_role_change_and_a_restriction_removed` |
| r02 | rebind-restriction-axis-moves-on-any-change | KILLED | mutants-4.txt | `the_axes_are_a_role_change_and_a_restriction_removed` |
| r03 | rebind-null-role-spelled-differently | KILLED | mutants-4.txt | `a_rebind_under_a_carried_grant_is_refused_with_the_reference_text` |
| r04 | rebind-axes-joined-with-a-comma | KILLED | mutants-4.txt | `a_rebind_under_a_carried_grant_is_refused_with_the_reference_text` |
| r05 | rebind-connections-grant-inverted | KILLED | mutants-4.txt | `a_profile_edit_is_free_when_no_bound_agent_carries_a_grant_or_nothing_widens`, `a_rebind_under_a_carried_grant_is_refused_with_the_reference_text`, `a_rebind_is_free_without_a_grant_or_without_a_widening_axis` |
| r06 | rebind-capabilities-grant-inverted | KILLED | mutants-4.txt | `a_profile_edit_is_free_when_no_bound_agent_carries_a_grant_or_nothing_widens`, `a_rebind_is_free_without_a_grant_or_without_a_widening_axis`, `a_rebind_under_a_carried_grant_is_refused_with_the_reference_text` |
| r07 | rebind-refuses-an-agent-with-no-grant | KILLED | mutants-4.txt | `a_rebind_is_free_without_a_grant_or_without_a_widening_axis` |
| r08 | rebind-no-widening-still-refuses | KILLED | mutants-4.txt | `a_rebind_is_free_without_a_grant_or_without_a_widening_axis` |
| r09 | bound-refuses-when-any-agent-has-no-grant | KILLED | mutants-4.txt | `a_profile_edit_is_free_when_no_bound_agent_carries_a_grant_or_nothing_widens`, `a_profile_edit_is_refused_while_any_bound_agent_carries_a_grant` |
| r10 | bound-names-the-wrong-verb | KILLED | mutants-4.txt | `a_profile_edit_is_refused_while_any_bound_agent_carries_a_grant` |
| e01 | prompt-edit-allows-two-modes | KILLED | mutants-4.txt | `more_than_one_mode_is_refused` |
| e02 | prompt-append-to-empty-keeps-the-separator | KILLED | mutants-4.txt | `append_joins_with_a_blank_line_unless_the_current_prompt_is_empty` |
| e03 | prompt-replace-accepts-an-empty-old | KILLED | mutants-4.txt | `a_replace_that_matches_nothing_or_names_nothing_is_refused_with_the_reference_text` |
| e04 | prompt-replace-accepts-a-repeated-old | KILLED | mutants-4.txt | `a_replace_edits_exactly_one_clause` |
| e05 | prompt-replace-drops-the-surrounding-text | KILLED | mutants-4.txt | `a_replace_edits_exactly_one_clause` |
| s01 | setup-reach-keeps-agents-of-archived-projects | KILLED | mutants-4.txt | `the_setup_view_narrows_the_listed_agents_to_live_projects_and_keeps_the_true_count` |
| s02 | store-plan-demotes-only-when-not-asked | KILLED | mutants-4.txt | `a_rebind_plan_demotes_the_agents_human_schedules_and_no_one_elses_before_the_patch_lands`, `an_edit_that_is_not_a_rebind_leaves_a_human_schedule_human` |
| s03 | store-rebind-audit-fires-on-an-untouched-binding | KILLED | mutants-5.txt | `a_patch_that_leaves_the_binding_alone_audits_nothing_whatever_the_agent_is_bound_to` |
| s04 | store-profile-patch-never-clears-restricted-tools | KILLED | mutants-5.txt | `a_valid_profile_patches_every_flag_and_leaves_an_unset_harness_alone` |
| s05 | store-profile-patch-moves-the-harness-when-none | KILLED | mutants-5.txt | `a_valid_profile_patches_every_flag_and_leaves_an_unset_harness_alone` |
| s06 | store-reach-event-kind-wrong | KILLED | mutants-5.txt | `a_role_change_files_a_setup_reach_event_and_the_reply_lists_only_live_projects_with_the_true_count` |
| s07 | store-profile-edit-never-written | KILLED | mutants-4.txt | `profile_update_refuses_a_locked_profile_and_an_unknown_one`, `a_manager_profile_already_bound_in_a_reserved_home_stays_editable_for_other_fields`, `flipping_a_profile_to_manager_is_refused_while_an_agent_of_it_lives_where_no_manager_can_start` |
| g20 | agent-update-too-large-answered-before-the-refusals | KILLED | mutants-3.txt | `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline` |
| g21 | agent-update-prompt-edit-judged-before-the-lock | KILLED | mutants-3.txt | `a_locked_agent_is_refused_before_its_prompt_edit_is_judged` |
| g22 | agent-update-plain-edit-takes-the-rebind-path-schedule-test | KILLED | mutants-3.txt | `agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders` |
| g23 | agent-update-rebind-leaves-the-schedules-schedule-test | KILLED | mutants-3.txt | `agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders` |
| e06 | prompt-replace-accepts-an-empty-old-through-the-tool | KILLED | mutants-4.txt | `a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing` |
| e07 | prompt-replace-accepts-a-repeated-old-through-the-tool | KILLED | mutants-4.txt | `a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing` |
| k11 | configure-validator-refusal-lists-no-keys-rotation-test | KILLED | mutants-3.txt | `a_rotation_marker_the_validator_refuses_reaches_the_reply_and_writes_nothing` |
| k12 | configure-rotation-guard-off-rotation-test | KILLED | mutants-3.txt | `the_rotation_guard_lets_markers_grow_and_the_floor_rise_and_the_reply_shows_the_stored_result` |
