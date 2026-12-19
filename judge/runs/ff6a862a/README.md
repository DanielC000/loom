# Card ff6a862a, sub-card E1: the api-key and bearer connection REST routes

Routes: `GET`/`POST /api/connections`, `PATCH`/`DELETE /api/connections/{id}` (`crates/loom-gateway/src/connection_routes.rs`, tests in `connection_routes/tests.rs`). TS: `gateway/server.ts` 2915 to 3050 and `connections/store.ts`. The pure rules (host, LAN classification, api-key header, create validation, the edit planner, the masked view) are in `crates/loom-contract/src/connection/`; the one-transaction edit (`Store::connection_edit`) is in `crates/loom-store/src/connections.rs`.

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`. Every cargo step is `--locked`.

| Log | What it shows |
| --- | --- |
| `clippy-red-1.txt` | RED on `977dc779f`: a borrow of a partly moved value in a test, and `result_large_err` on the scope refusal (fixed by boxing it). |
| `fmt-red-1.txt` | RED on `ddc4b2342`: rustfmt diffs in the new modules (fixed by `cargo fmt`). |
| `clippy-1.txt` | `cargo clippy --workspace --all-targets -D warnings`, EXIT=0, on `ddc4b2342` (the format commit changes only layout). |
| `fmt-final.txt`, `test-final.txt`, `xtask-final.txt` | fmt, `cargo test --workspace` (1346 ok, 0 failed, 1 ignored: `a_host_change_that_breaks_a_codex_provider_binding_is_refused_with_a_409`, which waits for card 77a5b637), `cargo xtask ci`, all EXIT=0 on `520e76bf2`. |

A first `cargo test` run on the tip before the store fixture fix was RED on one store test (`auto_provisioned_ids_are_the_distinct_provisioned_connection_ids`, a foreign-key failure in the fixture); that log was not kept.

Later legs (all `--locked`, the first `EXIT=` line read):

| Log | What it shows |
| --- | --- |
| `mutants-1.txt` | Crate-local mutants `k01` to `k35` on `9e5e4cf9f` (`k22`, the codex-binding mutant, waits for card `77a5b637`). 31 KILLED; `k23` (a view flag, killed only by a route test, so wrong crate in the spec), `k31` and `k35` (real test gaps) SURVIVED; `k30` BAD-SPEC (`remote_tier.rs` was not CR-stripped by the leg). |
| `mutants-2.txt` | `k23`, `k30`, `k31`, `k35` re-run on `1478644fb` after the spec, the leg and two new tests were fixed: all KILLED, controls green. |
| `slice-1.txt` | RED on `94bf9da59`: 85 of 86 rows equal; `PATCH` with a JSON array body is 400 in TS (the array's own key `0` is refused) and was 200 in Rust. Fixed by `keyed_members`. |
| `mutants-3.txt` | RED (`EXIT=4`, control failed) on `af38f6a58`: the new route test used the wrong scheme name, and a log-capture test failed when it ran first (the subscriber was installed after the faults it scans for). `routes-red-1.txt` is the same tree through the `routes` leg with the two failing test names. |
| `routes-1.txt` | `routes` leg on `97a9177df`, EXIT=0 (the capture is now installed in `world()`, before any test acts). |
| `mutants-4.txt` | `k36` (an array patch body reads as empty) KILLED by `an_array_or_text_body_has_the_own_key_zero_which_no_edit_may_name`, control green. |
| `slice-2.txt` | `slice` leg on `97a9177df`: `compared 86 rows ... all equal`, the one EXPECTED-DIFF row (card `eb30b066`, `projectId: 1e400`: TS 400, Rust 201) differs as required, `PERTURBED-CONTROL exit=1`. |
| `fmt-2.txt` | RED on the cutover-notes commit: rustfmt wanted one new test line wrapped (fixed). `clippy-2.txt`: EXIT=0 on the same tree. |
| `fmt-3.txt`, `clippy-3.txt`, `test-3.txt`, `xtask-3.txt` | The final tip `58cd60380`: fmt, clippy `-D warnings`, `cargo test --workspace` (1349 ok, 0 failed, 1 ignored: the codex-binding test), `cargo xtask ci`, all EXIT=0. |

`fmt-final.txt`, `test-final.txt`, `xtask-final.txt` above are the predecessor's runs on `520e76bf2`; the `-3` logs supersede them.

Codex binding (item d), after merging `rust-port` at `7c8656744` (card `77a5b637`):

| Log | What it shows |
| --- | --- |
| `routes-2.txt` | RED on `c8cccf1a0`: two store tests still called the name owner as a function (fixed). |
| `routes-3.txt` | `routes` leg, EXIT=0. |
| `mutants-5.txt` | `k22` (host change skips the binding check) KILLED by `a_host_change_that_breaks_a_codex_provider_binding_is_refused_with_a_409` (test un-ignored); `k37` (archived session blocks), `k38` (dead session blocks), `k39` (any binding counts) KILLED by `codex_users_are_the_profiles_and_the_live_unarchived_sessions_pinned_to_the_connection`; `k40` (the old host is judged) KILLED by the same 409 test. |
| `fmt-4.txt` | RED on `1bfb77166`: rustfmt layout in the new code (fixed). `clippy-4.txt`, `test-4.txt`, `xtask-4.txt`: EXIT=0 on the same tree. |
| `fmt-5.txt`, `clippy-5.txt`, `test-5.txt`, `xtask-5.txt` | The final code tip `4425d6a8a`: all EXIT=0; `cargo test --workspace` 1644 ok, 0 failed, 0 ignored (the merge brings card `77a5b637`'s tests). |
| `slice-3.txt` | `slice` leg on `4425d6a8a`: 86 rows all equal, the EXPECTED-DIFF row differs, perturbed control exit 1. |

The route test `a_host_change_that_would_break_a_profiles_codex_provider_is_a_409_and_changes_nothing` drives the 409 end to end through a real profile.

Mutants `k01` to `k43`, each killed by the named failing tests printed in its log; every row below is the mutant's current meaning from `mutants.json`:

| Mutant | Killed by (failing tests, up to three) | Log (the last run that killed it) |
| --- | --- | --- |
| `k01` the view carries the ciphertext | `a_header_and_the_plain_http_flag_show_only_on_the_schemes_that_use_them`, `an_api_key_view_is_the_six_base_keys_and_never_the_secret`, `an_oauth2_view_adds_its_non_secret_state` | `mutants-1.txt` |
| `k02` create drops the host check | `the_refusals_come_in_the_reference_order`, `allow_plain_http_must_be_a_boolean_even_null_and_it_selects_the_host_form` | `mutants-1.txt` |
| `k03` a plain http flip does not recheck the stored host | `flipping_the_plain_http_flag_revalidates_the_stored_host_under_the_new_form` | `mutants-1.txt` |
| `k04` an edited host shape refusal is dropped | `a_legacy_invalid_host_may_be_resent_unchanged_unless_the_flag_flips`, `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k05` a failed audit append is swallowed | `a_failing_event_append_rolls_the_patch_back` | `mutants-1.txt` |
| `k06` an unchanged edit is audited | `the_audit_detail_names_fields_only_and_a_no_op_has_none` | `mutants-1.txt` |
| `k07` the audit detail carries a value | `a_secret_only_edit_still_writes_and_is_audited`, `the_audit_detail_names_fields_only_and_a_no_op_has_none` | `mutants-1.txt` |
| `k08` an unknown auth scheme on edit is read as unchanged | `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k09` create does not look the scope project up | `a_create_is_refused_in_the_reference_order_with_the_reference_text` | `mutants-1.txt` |
| `k10` create answers a taken name as a fault | `a_duplicate_name_is_a_409_on_create_and_on_rename` | `mutants-7.txt` |
| `k11` rename has no name 409 | `a_rename_onto_another_connections_name_is_a_409_and_onto_its_own_is_fine`, `a_failed_read_or_encryption_is_a_fault_not_a_refusal` | `mutants-1.txt` |
| `k12` create stores the secret untrimmed | `a_valid_create_is_stored_trimmed` | `mutants-9.txt` |
| `k13` a blank secret on edit rotates | `an_empty_patch_or_one_that_repeats_the_stored_values_writes_nothing` | `mutants-1.txt` |
| `k14` edit encrypts the secret untrimmed | `a_change_names_its_fields_in_order_and_a_rotation_is_flagged_without_the_value` | `mutants-1.txt` |
| `k15` the forbidden header name list is dropped | `the_refusals_come_in_the_reference_order`, `a_header_name_is_trimmed_and_a_forbidden_one_is_refused_whatever_its_case`, `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k16` the forbidden header prefixes are dropped | `a_header_name_is_trimmed_and_a_forbidden_one_is_refused_whatever_its_case` | `mutants-1.txt` |
| `k17` a public ip is accepted for plain http | `flipping_the_plain_http_flag_revalidates_the_stored_host_under_the_new_form`, `the_plain_http_form_adds_the_lan_rules_and_the_https_form_does_not`, `a_plain_http_host_is_refused_for_a_public_ip_or_the_daemons_own_port_only` | `mutants-1.txt` |
| `k18` the daemon self port is not refused | `the_plain_http_form_adds_the_lan_rules_and_the_https_form_does_not`, `a_plain_http_host_is_refused_for_a_public_ip_or_the_daemons_own_port_only`, `allow_plain_http_must_be_a_boolean_even_null_and_it_selects_the_host_form` | `mutants-1.txt` |
| `k19` a 443 port is accepted | `every_refusal_has_its_reference_text_in_the_reference_order` | `mutants-1.txt` |
| `k20` the immutable key sweep is dropped | `an_oauth2_row_takes_name_and_host_only`, `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k21` an ssh row is editable here | `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k22` a host change skips the codex binding check | `a_host_change_that_breaks_a_codex_provider_binding_is_refused_with_a_409`, `a_failed_read_or_encryption_is_a_fault_not_a_refusal` | `mutants-5.txt` |
| `k23` auto provisioned is always false | `a_create_has_no_auto_provisioned_member_and_a_list_row_is_flagged_by_a_provisioning_question` | `mutants-2.txt` |
| `k24` delete 404s an unknown id | `a_connection_is_created_listed_edited_and_deleted_and_no_answer_carries_the_secret` | `mutants-1.txt` |
| `k25` a create fault logs the error text | `a_key_file_that_cannot_be_used_answers_the_fixed_500_and_neither_the_answer_nor_the_log_names_its_path` | `mutants-6.txt` |
| `k26` the invalid host flag is never set | `a_stored_host_is_judged_under_the_connections_own_form`, `the_optional_flags_are_present_only_when_set_and_in_the_reference_order` | `mutants-1.txt` |
| `k27` the view writes created at before project id | `a_header_and_the_plain_http_flag_show_only_on_the_schemes_that_use_them`, `an_api_key_view_is_the_six_base_keys_and_never_the_secret`, `the_optional_flags_are_present_only_when_set_and_in_the_reference_order` | `mutants-1.txt` |
| `k28` the delete route is a public route | `a_bad_body_is_the_frameworks_answer_on_every_write`, `a_create_has_no_auto_provisioned_member_and_a_list_row_is_flagged_by_a_provisioning_question`, `a_connection_is_created_listed_edited_and_deleted_and_no_answer_carries_the_secret` | `mutants-1.txt` |
| `k29` the create route is a public route | `a_bad_body_is_the_frameworks_answer_on_every_write`, `a_connection_is_created_listed_edited_and_deleted_and_no_answer_carries_the_secret`, `a_create_is_refused_in_the_reference_order_with_the_reference_text` | `mutants-1.txt` |
| `k30` the connection list joins the remote tier one list | `a_remote_caller_holding_a_valid_token_is_refused_all_four_routes_and_the_head_of_the_list` | `mutants-2.txt` |
| `k31` a patch echoing another scope is accepted | `a_scoped_connection_accepts_only_its_own_project_id_echoed_back` | `mutants-2.txt` |
| `k32` create accepts a non boolean plain http flag | `allow_plain_http_must_be_a_boolean_even_null_and_it_selects_the_host_form`, `the_refusals_come_in_the_reference_order` | `mutants-1.txt` |
| `k33` a bearer create may carry an api key header | `a_null_or_blank_header_is_none_a_non_string_one_is_refused_and_only_api_key_may_carry_one` | `mutants-1.txt` |
| `k34` a swap to bearer keeps the stored header | `the_api_key_header_is_set_cleared_and_dropped_with_a_swap_to_bearer` | `mutants-1.txt` |
| `k35` the remote access proxy port is not reserved | `a_plain_http_host_on_the_remote_access_proxy_port_is_refused_like_the_daemons_own` | `mutants-2.txt` |
| `k36` an array patch body reads as empty | `an_array_or_text_body_has_the_own_key_zero_which_no_edit_may_name` | `mutants-4.txt` |
| `k37` an archived session still blocks a host change | `codex_users_are_the_profiles_and_the_live_unarchived_sessions_pinned_to_the_connection` | `mutants-5.txt` |
| `k38` a dead session still blocks a host change | `codex_users_are_the_profiles_and_the_live_unarchived_sessions_pinned_to_the_connection` | `mutants-5.txt` |
| `k39` every codex binding counts whatever connection it names | `codex_users_are_the_profiles_and_the_live_unarchived_sessions_pinned_to_the_connection` | `mutants-5.txt` |
| `k40` the host change judges the old host | `a_host_change_that_breaks_a_codex_provider_binding_is_refused_with_a_409` | `mutants-5.txt` |
| `k41` create checks the name then seals then inserts in three store calls | `concurrent_creates_of_one_name_make_one_row_because_the_check_and_the_insert_are_one_transaction` | `mutants-8.txt` |
| `k42` create has no name check in the store | `a_taken_name_is_refused_before_the_seal_runs_and_a_seal_fault_stores_nothing`, `concurrent_creates_of_one_name_make_one_row_because_the_check_and_the_insert_are_one_transaction` | `mutants-6.txt` |
| `k43` create checks the scope project after the field validation | `a_create_is_refused_in_the_reference_order_with_the_reference_text` | `mutants-9.txt` |

Test names are read from the logs, not written by hand. No survivor remains and none was left as equivalent.

What the checks do not cover: the slice cannot reach a store or key-file fault (cutover-notes deviations 1 and 2 are pinned by route tests only) nor `autoProvisioned: true` (a route test pins it); the Windows run is the Lead's.


Fix round 1 (Code Reviewer 26549f11; first Windows run `win-269f14104/`: EXIT=0, 1632 ok, 16 of 16 expected tests):

| Log | What it shows |
| --- | --- |
| `routes-4.txt` | `routes` leg on the atomic create, EXIT=0. |
| `mutants-6.txt`, `mutants-7.txt`, `mutants-8.txt` | `k25` (a create's key-file fault logs its text) KILLED by `a_key_file_that_cannot_be_used_answers_the_fixed_500_and_neither_the_answer_nor_the_log_names_its_path`; `k10` (a taken name answered as a fault; its spec followed the new create answer) KILLED by `a_duplicate_name_is_a_409_on_create_and_on_rename`; `k41` (the name check, the sealing and the insert as three store calls) KILLED by `concurrent_creates_of_one_name_make_one_row_because_the_check_and_the_insert_are_one_transaction` (twelve concurrent creates of one name: exactly one row; under `k41` every check is answered before any insert, so the run is deterministic and needs no sleep); `k42` (no name check in the store) KILLED by that test and `a_taken_name_is_refused_before_the_seal_runs_and_a_seal_fault_stores_nothing`. `mutants-6.txt` has `k10` as a BAD-SPEC (its old text moved). |
| `fmt-6.txt`, `clippy-6.txt`, `xtask-6.txt` | RED on the first fix-round tip: layout, and clippy `large_enum_variant` on `CreateOutcome` (the row is now boxed). `test-6.txt` is EXIT=0 on that tree. |
| `fmt-7.txt`, `clippy-7.txt`, `test-7.txt`, `xtask-7.txt` | The final code tip `cdb2b9111`: all EXIT=0; `cargo test --workspace` 1647 ok, 0 failed, 0 ignored. |
| `slice-4.txt` | `slice` leg on `cdb2b9111`: 86 rows all equal, the EXPECTED-DIFF row differs, perturbed control exit 1 (the create 409 and its order before a key-file fault are unchanged). |

Final round (Windows run of `823f966b2`: `win-823f966b2/`, EXIT=0, 1635 ok, 16 of 16 expected tests):

| Log | What it shows |
| --- | --- |
| `mutants-9.txt` | `k12` (its spec followed the `Secret` change) KILLED by `a_valid_create_is_stored_trimmed`; `k43` (the scope check after the field validation) KILLED by `a_create_is_refused_in_the_reference_order_with_the_reference_text`, which now has the two-fault row. Controls green, so the new punycode test passes unmutated. |
| `fmt-8.txt`, `clippy-8.txt`, `test-8.txt`, `xtask-8.txt` | The final code tip `39e523c97`: all EXIT=0; `cargo test --workspace` 1648 ok, 0 failed, 0 ignored. |

Windows run of the final tip `f8c2f9c35` (`win-f8c2f9c35/`, run 47617030607): EXIT=0, 1636 ok, 0 failed, 16 of 16 expected tests; the box legs above ran on its code tip `39e523c97`.
