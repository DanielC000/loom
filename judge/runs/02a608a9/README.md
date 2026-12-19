# Card 02a608a9, sub-card F1b: the Platform Lead upgrade of an existing install at boot

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's. Final code tip of the legs marked FINAL: `7907af2d2` (later commits change only these logs and the docs).

| Log | Tip | What it shows |
| --- | --- | --- |
| `fmt-1.txt` | `428bd2bf7` | RED: one line of the new tests not rustfmt-formatted. Fixed in a new commit. |
| `fmt-2.txt` | `e0a00d604` | RED: one assertion added after that, again not formatted. Fixed in a new commit. |
| `fmt-3.txt` | `7907af2d2` FINAL | `cargo fmt --all -- --check`: EXIT=0. |
| `clippy-1.txt` | `8e3017a5d` | `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0. |
| `clippy-2.txt` | `7907af2d2` FINAL | the same: EXIT=0. |
| `unit-1.txt` | `8e3017a5d` | `loom-contract` and `loom-store`, filter `seed customization`: 30 + 123 passed, 0 failed. |
| `test-1.txt` | `7907af2d2` FINAL | `cargo test --workspace --locked --no-fail-fast`: 2259 passed, 0 failed, EXIT=0. |
| `xtask-1.txt` | `7907af2d2` FINAL | `cargo --locked xtask ci`: EXIT=0. |
| `mutants.json` | | The 15 crate-local mutants `m5545` to `m5559`, each with the test family that must fail. |
| `mutants-1.txt` | `428bd2bf7` | First run: 14 KILLED, `m5554` BAD-SPEC (its `old` spanned lines and the box file has other line endings than the spec). Nothing hidden: the spec was rewritten as one line. |
| `mutants-2.txt` | `db8a822dc` | `m5554` (the customized branch skips pinning the Lead marker) SURVIVED: the resolver already back-fills the same marker on every live home, so no test could see the pin. A test was added where only the upgrade can pin (an archived home), see below. |
| `mutants-3.txt` | `e0a00d604` | After the new test: control 26 ran, 0 failed; all 15 KILLED. |
| `mutants-4.txt` | `7907af2d2` FINAL | The same on the final tip: control 26 ran, 0 failed; all 15 KILLED. |
| `scenarios-rust-1.txt` | `7907af2d2` FINAL | `b1-db-r9-lead.mjs`, all five scenarios, filtered by id, the Rust binary built in-tree: 0/5 green, 9 checks run, none failed; see below. |

## Mutants, each killed by a named test (green control: 26 tests ran, 0 failed)

| Id | Mutation | Killed by (first failing, others listed in `mutants-4.txt`) |
| --- | --- | --- |
| `m5545` | the one-shot stamp is not read | `a_second_boot_writes_nothing_and_a_hand_reverted_agent_is_not_touched_again` |
| `m5546` | a customized prompt is overwritten | `a_customized_prompt_is_never_rewritten_and_gets_one_offer_card_with_the_marker_pinned` |
| `m5547` | the dev gate is ignored | `a_dev_install_writes_and_stamps_nothing_and_a_later_non_dev_boot_upgrades_it` |
| `m5548` | the upgrade runs without its one transaction | `a_failed_stamp_rolls_back_the_rebind_and_the_resolvers_backfill`, `a_failed_card_insert_leaves_no_offer_marker_no_pin_and_no_stamp` |
| `m5549` | a missing Lead profile still stamps | `a_missing_lead_profile_stamps_nothing_keeps_the_resolvers_backfill_and_a_later_boot_upgrades` |
| `m5550` | the name lookup runs before the resolver | `the_resolver_decides_before_the_name_lookup` |
| `m5551` | a platform-bound agent is rewritten | `an_agent_already_bound_to_a_platform_role_profile_only_has_its_marker_stamped` |
| `m5552` | the LAST same-named Lead profile is bound | `the_first_of_two_same_named_lead_profiles_is_the_one_bound` |
| `m5553` | the offer marker is ignored | `a_deleted_offer_card_is_not_filed_again` |
| `m5554` | the customized branch does not pin the Lead marker | `a_customized_operator_the_resolver_could_not_see_is_pinned_by_the_upgrade_itself` |
| `m5555` | no setup home stamps the one-shot | `with_no_setup_home_nothing_is_written_and_nothing_stamped` |
| `m5556` | a prior shipped prompt is not pristine | `every_prior_assistant_prompt_counts_as_pristine` |
| `m5557` | an archived home counts as no home | `an_archived_home_still_upgrades_its_operator_by_name` |
| `m5558` | the offer card lands in a hardcoded column | `the_offer_card_lands_in_the_homes_own_default_landing_column_and_a_null_board_is_the_default_one` |
| `m5559` | the generic body names an agent | `the_offer_bodies_are_the_reference_text_byte_for_byte` |

`m5548` is written as "the upgrade is not in a transaction", not "the offer marker outside the card transaction": the card and its marker are plain writes inside the one outer transaction (`in_tx` does not nest), so a marker written outside it is the same mutation.

## `b1-db-r9-lead.mjs`, filtered, each scenario named

All five ran on the box against the Rust binary (`JUDGE_TARGET=rust`). The scenario harness counts 9 checks, none failed; every scenario then throws on a route this build does not serve.

| Scenario | Ran | Blocked at |
| --- | --- | --- |
| `db-setup-home-lead-upgrade-rebinds-a-pristine-operator-once-and-the-lead-guard-accepts-only-that-agent-while-it-runs-the-lead-profile` | RAN: the dev boot leaves the Setup Assistant operator with no marker and no pin; the non-dev boot rebinds the operator to `Platform-lead`; its prompt is the lead prompt | BLOCKED at `GET /api/projects/:id/tasks` (the board routes are not landed: the body is no array), before the pin and card-count check. The session legs after it (`POST /api/agents/:id/sessions`, P8-5) were not reached. |
| `db-setup-home-lead-upgrade-offers-a-card-once-for-an-edited-operator-and-never-rewrites-it` | RAN: the edited operator keeps its prompt and its Setup Assistant profile | BLOCKED at `GET /api/projects/:id/tasks`: the card, its body, the pin, the second boot and the hand rebind are not reached. Those are covered by the Rust tests above. |
| `db-setup-home-lead-upgrade-files-a-generic-card-when-no-operator-resolves-and-a-hand-rebind-of-the-renamed-agent-is-found-and-pinned` | NOT RUN past the boot | BLOCKED at `GET /api/projects/:id/tasks`, its first check. |
| `db-setup-home-lead-pin-of-a-deleted-operator-is-repaired-onto-the-one-agent-the-owner-rebinds` | RAN: the upgrade boot pinned the operator; deleting it leaves no lead; rebinding another agent makes it the lead (5 checks) | BLOCKED at `POST /api/agents/:id/sessions`, 404 (P8-5), the last check. |
| `db-setup-home-lead-resume-and-recycle-are-refused-after-the-agent-leaves-the-platform-profile-and-a-second-live-lead-blocks-a-resume` | NOT RUN past the upgrade boot | BLOCKED at `POST /api/agents/:id/sessions`, 404 (P8-5), its first session start. |

A scenario that lists as RAN above ran only the checks named; "RAN" is never "green". No scenario is green until the board routes and the session start path land.

## Merged tip

Local `rust-port` (`3c88abf9b`: the capability catalogue seed, `4fd576b1`, and the setup skill tools) merged in as `e1178cd8b`; the lead upgrade sits in the merged `seed_boot` after `rename_legacy_agent`, before the credential-grant notice, and after the capability steps. Re-run on that tip, all as before: `fmt-4.txt`, `clippy-3.txt`, `test-2.txt` (2284 passed, 0 failed), `xtask-2.txt` all EXIT=0; `mutants-5.txt`: control 26 ran 0 failed, all 15 KILLED; `scenarios-rust-2.txt`: the same 0/5 green, 9 checks, 0 failed, with the same two blockers (`GET /api/projects/:id/tasks`, session start 404). These logs supersede the FINAL rows above as the cited ones.

## Review round (RPR `d3d9c071`)

`rust-port` (`15dfd20b1`) merged in, then: the H1 D-row reason corrected; `pin` of H4 added as `an_empty_marker_value_is_unset_so_the_upgrade_runs_and_files_its_card` with mutant `m5720` (`is_set` read as `is_some()`); the no-agent warning moved out of the transaction, after commit; `dev` passed to the resolver. Tip `41ef07c63`: `fmt-5.txt`, `clippy-4.txt`, `test-3.txt` (2306 passed, 0 failed) all EXIT=0; `mutants-6.txt`: control 27 ran 0 failed, all 16 (`m5545` to `m5559` and `m5720`) KILLED, `m5720` by the new test. The `old`/`new` of `m5548`, `m5549`, `m5550`, `m5554`, `m5555` and `m5557` were updated for the changed signatures (same mutations). The warning-order change has no test: capturing a `tracing` event is not cheap here; it is covered by reading (`migrate_setup_home_to_lead` logs after `in_tx` returns `Ok`). `m5720` is outside the `m5545`-`m5559` range by the Lead's ruling.
