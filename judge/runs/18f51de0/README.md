# Evidence index, card 18f51de0 (P8-2: loom-mcp tool registry and the loom-setup router)

All logs are scrubbed by `judge/tools/gated-run.mjs` and were checked with a NUL-stripped, lowercased `grep -F` for the owner's names, the Windows profile path and the LAN subnet (0 hits each). Box legs run on judgebox through `box.sh` and `legs.sh` (source = `git -c core.autocrlf=false -c core.eol=lf archive <sha>`; every log prints the archive's own commit id). Linux (judgebox) is the platform for every leg below. Windows: the Lead's run `47589907088` (GitHub, source tree `c55e54038f779110b3d08d2666e7bd3758ceb205`, tip `ea7d3b3bc`, before this round's fixes) is collected in `win/`: `windows-cargo` EXIT=0, 602 passed, 0 failed. The fix round was then run on Windows (2026-12-06, run `47596511730`, source tree `082a64a477be0fa03e71b838a9ce2f8b3d716655`, tip `e442ac6d7`, whose `crates/` equal code tip `df0dc710a`), collected in `win2/`: `windows-cargo` EXIT=0, 606 passed, 0 failed.

## Final tip legs (fix round: code tip `df0dc710a6466b1cdbffd63188e629ae3637b22f`, LF archive, logs in `final-r13/`)

The earlier tip `7e2074a14` legs stay in `final/` and the first fix-round attempt (fmt red, since fixed) in `final-r12/`; both are superseded by `final-r13/`.

| Leg | Log | Result |
| --- | --- | --- |
| `cargo fmt --all --check` | `final-r13/leg-fmt.txt` | EXIT=0 |
| `cargo clippy --workspace --all-targets -- -D warnings` | `final-r13/leg-clippy.txt` | EXIT=0 |
| `cargo test --workspace` | `final-r13/leg-test.txt` | EXIT=0, 1222 passed, 0 failed |
| `cargo xtask ci` | `final-r13/leg-xtask.txt` | EXIT=0 |
| generator `--check` (`judge/tools/mcp-tool-defs.mjs`, reference built on the box) | `final-r13/leg-defs-check.txt` | SAME on all three assets (22 setup, 12 worker, 65 manager tools) |
| asset mutants `dm01` to `dm03` (a description byte, a description word, a tool name) | `final-r13/leg-defs-mutants.txt` | 3/3 KILLED (`--check` exits 1 and names the byte), asset restored, check clean after |

## Forward-merge of `rust-port` (merge commit `3c9f9537a`, logs in `fwd/`)

`rust-port` moved one commit (card `2b280a30`, the loom-store presets repositories) and was merged in; the only conflict was `docs/cutover-notes.md`, where both sections were kept in full. `crates/loom-store/src/lib.rs` auto-merged with `mod presets` beside this card's `session_identity`. Legs on judgebox at the merge commit (LF archive; each log prints its commit id): `fwd/leg-fmt.txt` EXIT=0, `fwd/leg-clippy.txt` (`--workspace --all-targets -D warnings`) EXIT=0, `fwd/leg-test.txt` EXIT=0 (1247 passed, 0 failed), `fwd/leg-xtask.txt` EXIT=0, `fwd/leg-defs-check.txt` SAME on all three assets. The Windows runs (`win/`, `win2/`) predate the merge, which only adds the presets module beside this card's code; the merged tree's Windows run is not repeated. The crate-local mutants were not re-run on the merged tree.

## Crate-local mutants lm01 to lm29 (`mutants.json`, runner `judge/runs/cc7649ae/mutate.mjs`, unchanged)

`final-r13/leg-mutants.txt`: lm01 to lm29 on the LF tree at `df0dc710a`: 28 KILLED, each by the named test, tree hashes equal before and after. lm10 reported BAD-SPEC there (its target line had become non-unique when this round added a copy of it); the target was widened and `final-r14/leg-mutants-lm10.txt` re-ran lm10 alone at `d808751b5` (same `crates/**/*.rs` hash as `df0dc710a`): KILLED, 3 tests failed. lm26 to lm29 are this round: every setup lookup on the picker list (`reserved` tests), the assignable-profile check off in `profile_assign` and `agent_create` (`never_assignable`), the profile read dropping `codexProvider`. The earlier `crlf-archive/` run (25 mutants on a CRLF tree at `d2b951976`) is superseded and kept only as history; the other `crlf-archive/leg-*.txt` likewise.

| Mutant | Kills | Mutant | Kills |
| --- | --- | --- | --- |
| lm01 any role mounts setup | `only_a_setup_session_mounts_the_setup_surface` | lm14 agent write ignores its reserved home | `an_agent_write_refuses_a_standing_agent_a_reserved_home_and_unknown_ids` |
| lm02 `enabled` predicate ignored | the `condition` tests (3 fail) | lm15 a setup tool renamed in the asset | `the_setup_tools_list_is_exactly_the_reference_inventory_in_registration_order` |
| lm03 a group seen by extra roles | `only_the_roles_of_a_group_see_its_tools` | lm16 `daemon_restart` under the wrong condition | `each_conditional_manager_tool_is_absent_when_its_condition_is_false_and_present_when_it_holds` |
| lm04 to lm08 `profile_create` allows platform, auditor, workspace-auditor, assistant, setup | `setup::tests::every_other_role_is_refused_with_the_role_named` | lm17 platform sees the manager tools | `no_other_role_sees_an_orchestration_tool` |
| lm09 reserved predicate never refuses | 6 tests (`reserved`) | lm18 full session row is the whole struct | `a_session_row_never_carries_the_codex_provider_in_a_summary_or_in_full` |
| lm10 project writer ignores the refusal | `project_archive_refuses_a_reserved_project_and_leaves_it_live`, `every_project_writer_refuses_a_reserved_project_and_an_unknown_one_before_anything_else`, `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal` | lm19 session summary is the whole struct | same test |
| lm11 locked-role predicate inverted | 5 tests (`locked`) | lm20 `sessionEnv` mask skipped | `list_all_projects_lists_the_live_projects_with_their_session_env_masked` |
| lm12 `profile_update` skips the locked refusal | `profile_update_refuses_a_locked_profile_and_an_unknown_one` | lm21 `end_me` accepts a target | `end_me_takes_no_target_and_ends_nothing_yet` |
| lm13 `session_spawn` allows platform | `session_spawn_refuses_every_role_but_manager_and_plain`, `only_manager_and_plain_may_be_spawned` | lm22 `project_archive` writes nothing | `project_archive_archives_a_project_and_reports_its_kept_work_directory` |
| lm23 `profile_create` skips the role refusal | `profile_create_refuses_every_role_but_manager_worker_and_none_and_creates_nothing` | lm24 a 1-character id prefix resolves | `an_ambiguous_prefix_names_every_candidate_and_a_short_or_unknown_one_is_not_found` |
| lm25 a zero limit is accepted | `list_all_agents_answers_a_summary_by_default_and_the_whole_row_when_asked` | lm26 setup lookups use the picker list | `the_reads_include_reserved_homes_and_their_agents_unlike_the_picker`, `a_reserved_project_and_its_agent_resolve_by_prefix_and_then_get_the_reserved_refusal` |
| lm27 an assignable profile is never refused | `a_profile_carrying_a_locked_role_or_a_human_only_field_is_never_assignable` | lm28 `agent_create` skips the profile checks | same test |
| lm29 `profile_get` drops `codexProvider` | `profile_get_projects_the_codex_provider_deliberately` | | |

The judge ids `m5200` to `m5219` are reserved and unused.

## What none of this covers

- Windows ran the cargo tests only (`win/` before the fixes, `win2/` after). No judge scenario: nothing mounts the setup surface, by design (`docs/cutover-notes.md`, card `18f51de0`).
- Mutants are not run against the generator's TS side beyond `dm01` to `dm03`.
- The `assistant` (companion) surface of `loom-orchestration` and every other router are not recorded.
- Handlers: nothing of the orchestration surface is served; the setup writers fail closed after their refusals.
