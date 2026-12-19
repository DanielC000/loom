# Card 198a3e33, sub-card B: the API key REST routes

Routes: `GET`/`POST /api/projects/{id}/keys`, `POST`/`DELETE /api/keys/{key_id}`, `POST /api/keys/{key_id}/rotate` (`crates/loom-gateway/src/key_routes.rs`, tests in `key_routes/tests.rs`). TS: `gateway/server.ts` 6440 to 6523. `POST /api/keys/{key_id}/kill` is not ported (cutover-notes, needs the session service). The error order is the TS order exactly: `docs/cutover-notes.md` row "The REST order matches TS exactly".

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`. Every cargo step is `--locked`.

| Log | What it shows |
| --- | --- |
| `clippy-1.txt` | RED on the first tip: `result_large_err` on the three validators (fixed by boxing the refusal). |
| `fmt-1.txt` | RED: one rustfmt diff in `key_routes.rs` (fixed by `cargo fmt`). |
| `routes-1.txt` | Targeted run (`key_routes tier api_keys agents mask`): the 11 key route tests pass. |
| `slice-1.txt` | 73 rows against the TS daemon, all raw-equal (reads, every create and edit refusal in order, edits, rotate, delete, bad bodies, no-secret writes); the perturbed control exits 1. Commit `3aabcc761`, whose crate code equals the final tip's except the test helper rename below. |
| `mutants-1.txt`, `mutants-2.txt` | 24 crate-local mutants `k01` to `k24`. `mutants-1`: the 6 single-line ones are KILLED, the other 18 were BAD-SPEC (the box archive has CRLF line endings, so a multi-line `old` did not match). `leg.sh` now strips `\r` from the mutated files on the box; `mutants-2` is the rerun of those 18, all KILLED, controls green (11 tests in `key_routes::tests`, 13 in `api_keys::tests`). |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt` | fmt, clippy `-D warnings`, `cargo test --workspace` (1286 passed, 0 failed), `cargo xtask ci`, all EXIT=0, on `ae3b1e7ae`. The first `cargo xtask ci` was RED (nine `names mint` violations: the test helper was named `mint`, and the loom-gateway witness check allows only `Human::mint`; renamed `issue_key`); **that RED log was not kept**, only this description of it. |

## Fix round (reviews CR 46344309 and RPR 32b166a7; tip `b61bb414b`)

Changes: the shared `answer_write` (create and edit) and the `invalid`/`failed`/`mint_failed` helpers moved to `error.rs` (the mint fault now logs the credential kind); rotate checks the key exists before minting; `loom_contract::number::js_number_text` gives `JsNumber` and `js_string` the `Number.prototype.toString` text (the old `9007199254740992.0` pin is replaced by `9007199254740992`); the `1e400` divergence is pinned (test, cutover-notes row, slice `EXPECTED-DIFF` rows, card `eb30b066` owns the parser fix); the unreachable `is_finite()` guard on a cap is gone (a `serde_json::Number` is never non-finite, and the parser turns an overflowing literal into null before the route sees it).

| Log | What it shows |
| --- | --- |
| `win-38a8c6e88/` | The Lead's Windows run 47603009662 (windows-cargo, EXIT=0, 1034 passed, 0 failed), collected with `--tree d27f7a8a6bb55a04e57ff5cb53e3dfc6809dc082`. It verifies `38a8c6e88` merged onto `rust-port`, which is the code BEFORE this fix round. |
| `win-fix/` | The Lead's Windows run 47606346219 (windows-cargo, EXIT=0, 1038 passed, 0 failed, junction ok), collected with `--tree 0279c6903bd6704ce6122f5171b0059d027cccd7`. It verifies the fix tip `c7f04e144` (code `b61bb414b`) merged onto `rust-port` (trial merge `33b6096e7`), in `loom-contract`, `loom-gateway` and `loom-store`. All 7 expected tests ran ok (per the Lead's run report); the six this card named are `number::tests::number_text_is_javascripts_to_string`, `number::tests::a_js_string_of_a_json_value_is_what_javascript_prints`, `number::tests::values_at_and_past_two_to_the_53_print_their_javascript_digits_up_to_the_64_bit_range`, and in `key_routes::tests` the 1e400 pin (`a_cap_too_large_for_a_double_...`), `a_write_the_transaction_refused_...` and `a_remote_caller_holding_a_valid_token_...`. |
| `test-fix.txt`, `mutants-fix.txt` | RED on `a9696e13e`: one of my new tests (`values_at_and_past_two_to_the_53_...`) pinned a negative value below `i64::MIN`, which `JsNumber` writes through `serde_json` as an exponent. `mutants-fix` is that run's invalid result (its `number::tests` control was RED, so `k26` to `k30` did not run). |
| `slice-fix.txt` | Slice on `a9696e13e`: 73 rows raw-equal and the 2 `EXPECTED-DIFF` rows differ (400 against 201); perturbed control exit 1. |
| `fmt-fix2.txt`, `clippy-fix2.txt`, `test-fix2.txt`, `xtask-fix2.txt` | fmt, clippy `-D warnings`, `cargo test --workspace` (1290 passed, 0 failed), `cargo xtask ci`, all EXIT=0 on `b61bb414b`. (An `xtask` run on `a9696e13e` was green too; its log is not kept.) |
| `slice-fix2.txt` | The same slice on `b61bb414b`: 73 rows raw-equal, plaintext folded to `lrk_<id>.<secret len=43 base64url>` so its shape is compared, 2 `EXPECTED-DIFF` rows differ, perturbed control exit 1. |
| `mutants-fix2.txt` | `k11` (re-specified for the shared helper) and the new `k25` to `k30`, all KILLED with green controls (13 tests in `key_routes::tests`, 9 in `number::tests`). |

`k01` to `k24` were NOT re-run on this tip: their killing tests are unchanged, but the production code around several of them moved (the shared helpers), so their old verdicts speak for `ae3b1e7ae`, not for this tip. `k11` is the one whose anchor moved and it was re-run.

| Id | Mutant | Killed by |
| --- | --- | --- |
| k25 | the shared write answer reads a refused allowlist entry as a missing key | `a_write_the_transaction_refused_answers_the_one_400_text_and_a_vanished_key_a_404` |
| k26 | fixed notation stops at 1e20 | `number_text_is_javascripts_to_string`, `a_js_string_of_a_json_value_is_what_javascript_prints` |
| k27 | fixed notation reaches down to 1e-7 | `number_text_is_javascripts_to_string` |
| k28 | an integer past 2^63 is written as a float | `values_at_and_past_two_to_the_53_print_their_javascript_digits_up_to_the_64_bit_range` |
| k29 | the key HEAD joins the remote Tier-1 list | `a_remote_caller_holding_a_valid_token_is_refused_all_five_key_routes_and_the_list_is_not_on_the_remote_list` |
| k30 | `js_string` prints an integer with its exact digits | `number_text_is_javascripts_to_string` |

Not covered by a mutant: "rotate checks the key before minting" (the order is not observable, because the store still answers 404 for a vanished key); the `JsNumber` text past the 64-bit range and for fractions below `1e-6` (written by `serde_json`, same double, other spelling; recorded in cutover-notes).

## Mutants and the test that kills each

| Id | Mutant | Killed by |
| --- | --- | --- |
| k01 | create checks the allowlist before the status | `a_create_is_refused_in_the_order_of_the_reference_and_stores_nothing` |
| k02 | create drops the caps check | same |
| k03 | edit drops the caps check | `an_edit_is_refused_in_the_order_of_the_reference_and_writes_none_of_its_fields` |
| k04 | edit checks the status before the allowlist | same |
| k05 | the allowlist pre-check is dropped (bad caps AND a non-endpoint agent must answer the agent error) | both tests above |
| k06 | the allowlist shape check is dropped | both tests above |
| k07 | create does not look the project up | the create test |
| k08 | list does not look the project up | `the_list_is_per_project_newest_first_and_an_unknown_project_is_a_404` |
| k09 | create answers 200 | nine key route tests |
| k10 | the list carries the salt | `a_key_is_minted_listed_edited_rotated_and_deleted_and_no_answer_carries_a_stored_secret` |
| k11 | the edit answer carries the hash | that test and `an_edit_changes_only_the_members_it_names_and_replaces_the_caps_as_a_set` |
| k12 | the created key carries the plaintext | the lifecycle test |
| k13 | rotate stores a hash the new plaintext does not match | the lifecycle test |
| k14 | rotate mints a new row id | the lifecycle test |
| k15 | delete has no 404 | `a_key_that_is_not_there_is_a_404_on_a_rotate_and_a_delete_and_a_deleted_key_cannot_be_rotated` |
| k16 | a non-string create name is dropped | `a_create_reads_the_members_the_way_the_reference_does` |
| k17 | a null `caps` on edit is read as absent | `an_edit_changes_only_the_members_it_names_and_replaces_the_caps_as_a_set` |
| k18, k19 | the edit or create route is `Tier::Public` | the router refuses to register a Public write, so the `tier::tests` and `remote_tier::tests` that build it fail (10 failures each); not a per-route assertion |
| k20 | the key list joins the remote Tier-1 list | `a_remote_caller_holding_a_valid_token_is_refused_all_five_key_routes_and_the_list_is_not_on_the_remote_list` |
| k21 | the store create does not re-check the allowlist | store tests `create_and_update_refuse_an_allowlist_entry_that_is_not_an_endpoint_agent_and_write_nothing`, `a_created_key_was_valid_when_it_was_written_in_either_order` |
| k22 | the store update does not re-check the allowlist | `create_and_update_refuse_an_allowlist_entry_that_is_not_an_endpoint_agent_and_write_nothing` |
| k23 | the store rotate leaves the hash | `rotation_replaces_salt_and_hash_of_the_same_row_and_stamps_the_time`, `a_rotation_that_reports_a_key_had_written_before_the_delete_ran` |
| k24 | the allowlist read ignores the project | `agents::tests::the_endpoint_allowlist_names_the_first_agent_that_is_not_an_endpoint_of_the_project` |

## What these checks do not cover

- Windows: run `47603009662` is green for `38a8c6e88` (`win-38a8c6e88/`, the code before the fix round); run `47606346219` is green for the fix round (`win-fix/`, see the table above). Both are `--tree` collections, so completeness is attested, not measured.
- k18 and k19 die at router registration, not on a per-route tier assertion; the `tier.rs` table test pins every key route's tier.
- The slice rows compare responses of a fresh database; the race the transaction re-check closes is covered only by the store tests (k21, k22), not by a route test.
- `POST /api/keys/{key_id}/kill` is not compared (not ported).
