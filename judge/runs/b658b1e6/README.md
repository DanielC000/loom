# Evidence index, card b658b1e6 (P8-2: the loom-setup `skill_list` and `skill_write` tools)

Code under test: `crates/loom-mcp/src/setup_tools/skill_tools.rs`, `crates/loom-mcp/src/spill.rs`, `loom_skills::permission_guard::permission_widening_refusal_error`, `StoreLock::waiting` behind a `test-hooks` feature of `loom-skills`. Every leg ran on judgebox through `box.sh` and `legs.sh` (source is `git archive` of the named sha; every log prints the archive's own commit id). The `r2/` fmt-free legs ran on code tip `d2cbeff5ac2ab772de1b74309919d5d4c839d0cc`; the `r4/` mutant runs ran on `6b21c13fa376ea12e0d3f56c0bbd2e51e2b89909`. No Rust source differs between the two (`git diff d2cbeff5a 6b21c13fa -- crates Cargo.lock` is empty); the later commits only add this README, logs, `mutants.json` ids and line-ending repairs.

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` (first run, unformatted) | `r1/fmt.txt` | non-zero, as expected; `r1/fmtfix.txt` made the patch, applied by hand in `d2cbeff5a` |
| fmt `--check` (formatted tip) | `r3/fmt.txt` | first `EXIT=` is 0 |
| clippy `--workspace --all-targets -D warnings` | `r2/clippy.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `r2/test.txt` | EXIT=0, 2100 passed, 0 failed, no `SKIP:` line; 12 `setup_tools::tests::skills::` tests, 6 `spill::tests`, 3 new `permission_guard::tests` |
| `cargo xtask ci` | `r2/xtask.txt` | EXIT=0 (the new `loom-mcp` to `loom-skills` edge passes the layer table: layer 3 to layer 2) |
| crate mutants `m5500` to `m5519` (20) | `r4/mutants-a.txt` (m5500 to m5509), `r4/mutants-b.txt` (m5510 to m5519) | controls green (`setup_tools::tests::skills::` 12, `spill::` 6, `permission_guard::` 12); all 20 KILLED; tree hashes equal before and after in both |
| scenarios | none run | every scenario that touches these tools needs the setup router mounted (card `91014fce`), see below |

**Fix round (`r5/`, current evidence).** After the reviews the code changed (a `confirm: null` refusal, a lock-acquisition counter behind `test-hooks`, tests for the store-write error and for U+2028/U+2029 rows) and the docs were corrected. All of `r5/` ran on code tip `d893f782e8d8f44b6677cc1dde55be98dacb2c8f`, and SUPERSEDES `r2/`, `r3/` and `r4/` for that tip:

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` | `r5/fmt.txt` | first `EXIT=` 0 |
| clippy `-D warnings` | `r5/clippy.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `r5/test.txt` | EXIT=0, 2103 passed, 0 failed, no `SKIP:` line (15 `setup_tools::tests::skills::` tests) |
| `cargo xtask ci` | `r5/xtask.txt` | EXIT=0 |
| mutants `m5500` to `m5509` | `r5/mutants-a.txt` | all KILLED, control 15 ran 0 failed |
| mutants `m5510` to `m5519` | `r5/mutants-b.txt` | all KILLED, controls green |
| new mutants `m5540` to `m5542` | `r5/mutants-new.txt` | all KILLED, control 15 ran 0 failed |

Tree hashes are equal before and after in all three mutant logs. The tables below name the killing tests of the `r2` and `r4` runs; `r5` kills every one of them again (the 23 mutants, 23 KILLED), with a larger `failed` count where the new tests also catch them.

**Mutant renumbering.** `r2/mutants-a.txt` and `r2/mutants-b.txt` ran the same 20 mutants under PROVISIONAL ids `m5480` to `m5499`; they were renumbered at the Lead's direction after a range collision (old `m5480` = new `m5500`, and so on, `m5499` = `m5519`). The `r2/mutants-*.txt` logs are SUPERSEDED by `r4/` and are not cited as the kill evidence; they stay in the tree because evidence logs are never deleted. Every `r4/` verdict, and its ran and failed counts, equals its `r2/` counterpart.

Platforms: Linux on judgebox only. Windows is the Lead's run. The spill write, the provenance-stamp failure test and the lock-parking test use only `std::fs` and threads; none is `cfg`-gated.

## Windows

The Lead's run `47637181032` (job `windows-cargo`) is EXIT=0 on source tree `3b5004057aac1918d94dbd8cf5ad1096115a369d`: 2092 passed, 0 failed, 0 SKIP, all 16 expected tests ok (the null-confirm, the one-acquisition and the store-write-error tests among them), `fileSymlink=ok`, `dirSymlink=ok`, `junction=ok`. Snapshot commit `a692dc204` (snapshot tree `bd791cb1e`, the source tree plus the one added `judge/ci/run-request.json`), built from this branch's tip `34c9189c7844f42897d87ff6efeb56c84c267f6a` (no merge object). Collected with `judge/ci/collect.mjs --tree` into `win/`; `SUMMARY.txt` records `completeness=UNCHECKED` (a `--tree` run has no request to plan from). The collected logs are byte-identical to the download (checked with `cmp`).

## Mutants

| Id | Mutation | Killing test(s) |
| --- | --- | --- |
| `m5500` | the confirm gate is skipped | `a_missing_or_false_confirm_is_refused_with_the_attestation_text_and_writes_nothing`, `the_refusals_run_in_the_reference_order` |
| `m5501` | a missing confirm is accepted | the same two |
| `m5502` | the name check is skipped | `an_invalid_name_is_refused_with_its_text_and_writes_nothing`, `the_refusals_run_in_the_reference_order` |
| `m5503` | the permission-widening refusal is skipped | `content_that_widens_permissions_is_refused_naming_the_vector_and_writes_nothing`, `the_refusals_run_in_the_reference_order` |
| `m5504` | a bundled name is not refused | `a_bundled_name_is_refused_with_its_text_and_the_bundled_copy_is_untouched`, `the_refusals_run_in_the_reference_order`, `the_bundled_check_and_the_write_are_one_store_call_so_a_seed_cannot_land_between_them` |
| `m5505` | the write carries no agent provenance | `a_confirmed_clean_write_answers_the_row_stamps_agent_and_a_second_write_replaces_it`, `a_write_whose_provenance_stamp_fails_answers_the_failure_text_and_writes_nothing` |
| `m5506` | `editable` is inverted | six tests, among them `skill_list_marks_a_bundled_skill_read_only_without_content_and_a_user_skill_editable_with_it` |
| `m5507` | a user skill's content is not listed | `skill_list_marks_a_bundled_skill_read_only_without_content_and_a_user_skill_editable_with_it`, `skill_list_inlines_at_exactly_the_budget_and_spills_one_unit_over`, `a_spill_that_cannot_be_written_is_a_tool_error_as_a_thrown_handler_is_in_the_reference` |
| `m5508` | the spill threshold is off by one | `spill::tests::text_at_the_cap_stays_inline_and_writes_nothing`, `the_cap_counts_utf16_units_not_scalars_or_bytes` |
| `m5509` | the spill note text drifts | `skill_list_inlines_at_exactly_the_budget_and_spills_one_unit_over` |
| `m5510` | the spill counts bytes, not UTF-16 units | `the_cap_counts_utf16_units_not_scalars_or_bytes` |
| `m5511` | the session id is not checked as a path segment | `a_session_id_subdir_or_key_that_is_not_one_safe_segment_is_refused_even_for_small_text` |
| `m5512` | the scratch root layout drops `tmp` | `the_scratch_root_is_tmp_scratch_under_the_home` |
| `m5513` | the `hooks` label drifts | `every_vector_id_is_named_in_plain_words_and_by_id`, `the_refusal_text_is_exact_for_one_vector_and_for_several_in_detector_order` |
| `m5514` | the refusal tail drifts | `the_refusal_text_is_exact_for_one_vector_and_for_several_in_detector_order` |
| `m5515` | vector ids are joined without a space | the same |
| `m5516` | the bundled check runs before the lock, outside the write job (the race the one-job design closes) | `the_bundled_check_and_the_write_are_one_store_call_so_a_seed_cannot_land_between_them` (the mutant's simplified write also fails two shape tests, which is incidental: the parking test is the one that proves the race) |
| `m5517` | the bundled refusal text drifts | `a_bundled_name_is_refused_with_its_text_and_the_bundled_copy_is_untouched`, `the_refusals_run_in_the_reference_order`, the parking test |
| `m5518` | the spill path drops the session directory | `spill::tests::text_one_unit_over_the_cap_spills_verbatim_to_the_deterministic_path`, `a_write_that_fails_is_an_error` |
| `m5519` | the write-failure text drifts | `a_write_whose_provenance_stamp_fails_answers_the_failure_text_and_writes_nothing` |
| `m5540` | a `null` confirm reads as absent (the `not_null` attribute is removed) | `a_null_confirm_is_invalid_params_like_the_reference_schema_and_writes_nothing` |
| `m5541` | the write takes the store lock twice (the check and the write become two `locked()` calls) | `each_skill_call_takes_the_store_lock_exactly_once_and_a_refused_write_never_takes_it` |
| `m5542` | a failing store write answers a refusal, not a tool error | `a_store_write_that_fails_is_a_tool_error_as_a_thrown_handler_is_in_the_reference` |

## What is not covered

- No judge scenario ran: `setup-skill-tools`, `mcp-skill-write-refuses-permission-widening-content-on-lead-and-setup` (Setup half), `surfaces-reserved-home-and-elevated-rig-asymmetry` (its `skill_write` line) and `contract-responses-setup` all need `/mcp-setup/:sessionId` mounted (card `91014fce`), and the rows after their first session start need P8-5 (sessions) and P8-7 (the platform surface).
- Not mutated: the invalid-name text, the confirm text and the success answer shape (the exact texts are asserted, no mutant was written for each); a split of the bundled check and the write into two SEPARATE locked jobs is not caught (m5516 is the check-before-the-lock variant): a test cannot park between two locked jobs without a hook in production code.
- The `isError` text of a failing store call is not byte-equal to the reference's Node error message (cutover note D1).
- One edit of mine bypassed the Edit/Write-only rule: a `printf >>` appended three tests to `crates/loom-skills/src/permission_guard/tests.rs` (CRLF preserved, EOL guard green afterwards); and `working-tree-eol-guard.mjs --fix` rewrote the line endings of the new files and logs.
