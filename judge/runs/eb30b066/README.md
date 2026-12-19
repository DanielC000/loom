# Card eb30b066: a number too large for a double reaches the validators as `Infinity`

Mechanism: `crates/loom-gateway/src/fastify_json.rs` (`parse_with_infinities`) keeps `null` in the parsed value and returns `Infinities` (`loom_contract::number`), the paths of the overflowing members; `api.rs` `typed_body`/`object_body_with_infinities` write the largest finite number of the same sign there, and `JsNum::of` is the one question a validator asks. Config validation takes the record through `validate_with`. The cutover-notes section for this card lists each route, what the reference answers and what changed.

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`. Every cargo step is `--locked`. The Windows leg is the Lead's.

| Log | What it shows |
| --- | --- |
| `fmt-1.txt`, `fmt-2.txt` | RED: the formatting diffs applied by hand (no cargo on the Windows host). |
| `clippy-1.txt` | `cargo clippy --workspace --all-targets --locked -- -D warnings`, EXIT=0. |
| `test-1.txt` | RED: two of my new tests (a stored-key order, and a finite-position write before the unchanged check); fixed in the tests, not the code. |
| `test-2.txt`, `test-3.txt` | `cargo test --workspace --locked`, EXIT=0 (`test-3` after the schema, stand-in and project-create tests). |
| `slice-keys-1.txt` | The 198a3e33 slice against the TS daemon: 88 rows raw-equal, 18 of them the new `1e400` rows (all three caps, both signs, create and edit, and key names); perturbed control exit 1. |
| `slice-connections-1.txt` | The ff6a862a slice, first run: the PATCH rows were 404 because an earlier row had deleted the connection (equal, but vacuous); moved before the delete. |
| `slice-connections-2.txt` | The same slice after the move: 93 rows raw-equal, the `1e400` rows (projectId and apiKeyHeader on create, apiKeyHeader on edit, both signs) all 400 in both daemons; perturbed control exit 1. |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt` | fmt, clippy `-D warnings`, `cargo test --workspace --locked` (2091 passed, 0 failed) and `cargo xtask ci`, all EXIT=0 on `80b50010d`. |
| `slice-others-1.txt` | The new `slice-compare.mjs`: 29 rows raw-equal (preset position, skill name and content, hook, both config PATCHes, in both signs) and 4 `EXPECTED-DIFF` rows that differ; perturbed control exit 1. SUPERSEDED by `slice-others-2.txt`: its name rows used a directory that is no git repository, so the reference answered 400 `repoPath is not an existing git repository` there, not the 500 this row once claimed. |
| `mutants-1.txt` to `mutants-4.txt` | `m5600` to `m5619`, each with a green control first. |
| `fmt-3.txt`, `test-4.txt`, `clippy-3.txt`, `slice-others-2.txt`, `mutants-5.txt` | The fix round (code tip `e2a5845ea`). `fmt-3` RED (one rustfmt diff in the new pin test, fixed in `e2a5845ea`); `test-4` `cargo test --workspace --locked` EXIT=0; `clippy-3` EXIT=0; `slice-others-2`: the slice now also holds the agent, suggestion and project-create `config` rows: 42 rows raw-equal to the TS daemon (the agent `startupPrompt`, `profileId`, `ioSchema` nested and root, the suggestion `rationale`, and the project-create `config` rows in both signs) and 6 `EXPECTED-DIFF` rows (project create with a numeric `name` or `repoPath`: `5`, `1e400`, `-1e400`, each on a real git repository), perturbed control exit 1; `mutants-5` `m5620` to `m5627`, each with a green control first. The earlier logs stay as cited. |
| `fmt-4.txt`, `clippy-4.txt`, `xtask-4.txt` | Docs round, code tip `07256316e` (the only `.rs` change is a docstring): fmt, clippy `-D warnings` and `cargo xtask ci`, all EXIT=0. |
| `fmt-5.txt`, `clippy-5.txt`, `test-5.txt` | Negative-gap round, code tip `02025a732`: fmt, clippy `-D warnings` and `cargo test --workspace --locked` (every block ok), all EXIT=0. The pin `an_integral_value_between_u64_max_and_1e21_is_the_one_gap_with_javascript_text` now also pins `-1e19` as serde_json's text and `-9e18` as the digits (a characterization pin, no mutant). |
| `fmt-6.txt`, `test-6.txt` | Boundary round, code tip `6f30642ad`: the pin also asserts that `-2^63` itself is in the negative gap (the text JavaScript writes for it, `-9223372036854776000`, is above `i64::MAX` in magnitude, so it does not parse as an `i64`). fmt and `cargo test --workspace --locked` EXIT=0. |

## Mutants and the test that kills each

| Id | Mutant | Killed by |
| --- | --- | --- |
| m5600 | the parser drops the record of an overflow | `every_overflowing_number_is_recorded_at_its_path_with_its_sign_and_nothing_else_is`, `a_string_that_looks_like_the_stand_in_is_never_read_as_an_infinity` |
| m5601 | a negative overflow is read as positive | `every_overflowing_number_is_recorded_at_its_path_with_its_sign_and_nothing_else_is` |
| m5602 | an array member is recorded at the next index | the same |
| m5603 | the nonce is not checked against the input | `a_nonce_that_the_input_contains_is_skipped_for_another` |
| m5604 | the nonce is the same on every parse | the same (`fresh_nonce` twice) |
| m5605 | `JsNum::of` never reports an infinity | `infinities_are_found_by_exact_path_and_a_member_is_read_as_one_number` |
| m5606 | key caps read the member without the record | `a_cap_too_large_for_a_double_is_refused_on_every_field_for_create_and_edit_and_writes_nothing` |
| m5607 | the typed body keeps the `null` | `a_number_too_large_for_a_double_is_a_number_not_a_null_for_project_id_and_api_key_header` |
| m5608 | a negative overflow stands in as the largest positive | `a_stand_in_is_the_largest_finite_number_of_the_same_sign_at_each_recorded_path_and_nowhere_else` |
| m5609 | the platform patch validator ignores the record | `a_number_too_large_for_a_double_is_refused_by_both_patches_and_never_taken_for_a_null` |
| m5610 | the project patch reads the wrapped config without its record | the same |
| m5611 | the schema never refuses an infinity | `a_number_too_large_for_a_double_is_refused_by_every_spec_and_is_never_a_null` |
| m5612 | a nullable member takes an infinity for `null` | the same |
| m5613 | the hook relay reads an infinity as falsy | `a_number_too_large_for_a_double_is_truthy_so_a_session_id_of_one_is_forbidden_not_ignored` |
| m5614 | a skill content error prints the stand-in for infinity | `a_number_too_large_for_a_double_is_infinity_as_a_skill_name_and_as_content` |
| m5615 | the preset position is read without the record | `an_update_answers_404_before_it_checks_the_bodys_members_and_then_checks_label_prompt_position_in_order` |
| m5616 | a key name is printed without the record | `a_name_too_large_for_a_double_is_the_text_infinity` |
| m5617 | project create validates its config without the record | `a_number_too_large_for_a_double_is_refused_as_any_other_number_is_for_name_and_paths` |
| m5618 | `under` keeps the infinities of every member | `infinities_are_found_by_exact_path_and_a_member_is_read_as_one_number` |
| m5619 | a root infinity is an empty body | `a_number_too_large_for_a_double_is_refused_by_every_spec_and_is_never_a_null` (`mutants-4.txt`: SURVIVED in `mutants-3.txt` until the `empty_if_null_with` assertions were added) |

The names are the tests each log reports FAILED for that mutant (read from `mutants-1.txt` to `mutants-4.txt`). Not mutated: the `JsNumber` text gap (a library behaviour, pinned by `an_integral_value_between_u64_max_and_1e21_is_the_one_gap_with_javascript_text`, which goes red if `serde_json` changes its text for those values).

Fix round (`m5620` to `m5627`; `m5625` is unused, by decision):

| Id | Mutant | Killed by |
| --- | --- | --- |
| m5620 | agent edit stores the stand-in in its `ioSchema` | `an_overflowing_number_in_an_io_schema_is_stored_and_answered_as_null` |
| m5621 | `null_out` writes the stand-in instead of `null` | `null_out_writes_null_at_each_recorded_path_and_at_the_root_when_the_root_is_one` |
| m5622 | the typed body keeps the `null` (row a, agent create `startupPrompt`) | `a_start_up_prompt_of_an_overflowing_number_is_the_same_500_as_any_other_number` |
| m5623 | the same edit (row b, agent edit `profileId`) | `a_profile_id_of_an_overflowing_number_is_refused_and_does_not_clear_the_binding` |
| m5624 | the same edit (row c, suggestion `rationale`) | `a_suggestion_rationale_of_an_overflowing_number_is_refused` |
| m5626 | the record matches a path by its prefix (the lookup is now a map) | `infinities_are_found_by_exact_path_and_a_member_is_read_as_one_number` |
| m5627 | `under` keeps the whole path | the same |

Not mutated, by decision: the `JsNumber` fraction pin `a_fraction_below_1e_5_prints_as_javascript_does_except_in_the_1e_6_decade` (pin test, no mutant: it characterizes a dependency, `serde_json`/`zmij`). The duplicate-key test `the_infinity_record_follows_the_last_of_a_duplicate_key` has no mutant either: the record is derived from the FINAL parsed value (`take_infinities` runs after serde resolved the duplicates, so the last duplicate decides), and no one-line edit of that structure keeps the other tests green; case two (`{"a":5,"a":1e400}`) is also covered by `m5600`.

Forward-merge round (rust-port merged in; code tip `34931eca9`): the two routes that landed with a number read are migrated, `POST /api/setup/templates/apply` (`templateName` printed as `Infinity`, a `projectId` of it a 404) and `POST /api/setup/project-init` (the `config` record, and `dirName` printed as `Infinity`). The setup skill tools of `b658b1e6` (`loom-mcp`) read MCP arguments, not a request body through this parser, and `home_routes` reads no body: nothing to migrate. Logs: `fmt-7.txt` (RED, one rustfmt diff in the new template test), `fmt-8.txt`, `clippy-6.txt` (on the commit before that formatting-only fix), `test-7.txt` (`cargo test --workspace --locked`, every block ok), `xtask-5.txt` (`cargo xtask ci`), `mutants-6.txt` and `slice-others-3.txt` (48 rows raw-equal to the TS daemon, 6 `EXPECTED-DIFF` rows plus 2 new ones: project-init `dirName` is a 500 in the reference and the leaf refusal here, as for a finite number; perturbed control exit 1), all EXIT=0 except `fmt-7`.

| Id | Mutant | Killed by |
| --- | --- | --- |
| m5682 | template apply prints a template name without the record | `a_number_too_large_for_a_double_is_infinity_as_a_template_name_and_a_project_id` |
| m5683 | project-init prints a directory name without the record | `a_number_too_large_for_a_double_is_infinity_as_a_dir_name_and_in_the_config` |
| m5684 | project-init validates its config without the record | the same |

`m5685` to `m5689` are unused.
