# 86cf53d9: the glob-metacharacter deny-root refusal

Code tip `e0e1fe4189366949821f8c83991c1aac23a8379a`; `e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc` changes only docs and this folder (`git diff e0e1fe4189366949821f8c83991c1aac23a8379a e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc -- crates` is empty). Every leg ran on judgebox from a `git archive` of the named commit, through `box.sh` and `legs.sh` (gated-run, scrubbed), `LOOM_TEST_NO_SKIP=1`. Linux only; Windows is the request below, NOT run here (a named gap).

| Leg | Commit | Log | Result |
|---|---|---|---|
| fmt | `e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc` | `box-fmt-r4.txt` | EXIT 0 (the first fmt run, `r1`, was red and fixed by `cargo fmt`; its log was not kept) |
| clippy `--workspace --all-targets -D warnings` | `e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc` | `box-clippy-r4.txt` | EXIT 0 (earlier code: `box-clippy-r2.txt`) |
| `cargo test -p loom-engine` | `e0e1fe4189366949821f8c83991c1aac23a8379a` | `box-tests-engine-r3.txt` | 553 passed. `box-tests-engine-r2.txt` is the first run, 2 RED (a Windows-spelled config dir on the POSIX platform in an old test; the session-env drop was missing), kept as evidence |
| `cargo test -p loom --lib` filter `spawn::` `env::` | `e0e1fe4189366949821f8c83991c1aac23a8379a` | `box-tests-loom-r3.txt` | 305 passed |
| `cargo test -p loom --test env_manifest` | `e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc` | `box-env-manifest-r4.txt` | 5 passed (the row flipped from `later` to `read`) |
| `cargo xtask check` | `e504ef21cc2b0c5e21a87ce7154f786e54ec5fdc` | `box-xtask-r4.txt` | EXIT 0 |

## Mutants m8741-m8750

One test run each on a fresh `tar -x -m` tree with its own mutant target (`*.patch`, `box-m87NN.txt`). Killed means a named test FAILED on an assertion; none is a compile error.

| Id | Mutation | Killed by |
|---|---|---|
| m8741 | `[` not in the character set | `each_glob_character_is_named_and_a_posix_backslash_is_one`, `a_character_hit_wins_over_a_segment_hit`, `the_refusal_text_is_the_references_and_names_the_opt_out` |
| m8742 | a `#` segment not flagged | the segment test |
| m8743 | Windows separators not normalised | the two Windows tests of the predicate |
| m8744 | deny check after trust and skills | `unsafe_roots::a_settings_directory_with_a_glob_character_refuses_before_trust_skills_or_any_file` |
| m8745 | opt-out takes any value | `env::tests::flags_accept_only_the_literal_one` |
| m8746 | opt-out always on | the refusal tests |
| m8747 | settings real spelling unchecked | the settings either-spelling test |
| m8748 | LOOM_HOME unchecked | `unsafe_roots::the_home_refuses_...`, `a_posix_home_with_a_backslash_...` |
| m8749 | transcript root unchecked | `unsafe_roots::the_config_dir_is_checked_only_once_it_is_set`, `the_role_transcript_rules_refuse_...` |
| m8750 | opt-out not scrubbed from the daemon env | `env::tests::the_daemon_only_vars_never_reach_a_session` and the Windows variant |

Not mutated: the other-project transcript builder's own assertion (covered by a test, no mutant), the rebound Platform root labels, the `sessionEnv` drop (covered by `a_session_env_cannot_set_the_unsafe_deny_root_opt_out`, no mutant), and `env_manifest` itself.

## Windows

`request-windows.json` (validated: `request-validate.txt`) names the predicate, builder and prepare tests, including a Windows-profile path with `[`/`]` (`C:\\Users\\Jo [Admin]\\.loom`) and the `\` non-hit; the prepare tests run on native Windows paths. The Lead pushes it; nothing was pushed from here.

## Fix round R2 (the production opt-out wiring and the review minors)

Code tip is the commit named in `box-clippy-r5.txt`'s run (round `r5`, all `*-r5.txt` logs); later commits change only docs and this folder. `request-windows.json` lists the new cross-platform tests in `expectTests` (validated: `request-validate-r9.txt`); a Windows run that drops one of them fails. Windows is still not run here.

| Leg | Log | Result |
|---|---|---|
| clippy `--workspace --all-targets -D warnings` | `box-clippy-r5.txt` | EXIT 0 |
| `cargo test -p loom-engine` | `box-tests-engine-r5.txt` | 555 passed |
| fmt, `cargo xtask check` (commit of round `r6`) | `box-fmt-r6.txt`, `box-xtask-r6.txt` | both EXIT 0 |
| `cargo test -p loom --lib` filters `spawn::` `env::` `start::` `prepare` | `box-tests-loom-r5.txt` | 349 passed |

| Id | Mutation | Killed by (assertion, log `box-m87NN.txt`) |
|---|---|---|
| m8757 | `start::prepare_ctx` sets `allow_unsafe_deny_roots: true` | `unsafe_roots::the_context_production_builds_refuses_an_unsafe_home_and_the_environments_opt_out_lets_it_through` |
| m8758 | the opt-out warn deleted | `unsafe_roots::the_opt_out_warns_with_its_name_the_path_and_the_fail_open_cost` |
| m8759 | the other-project builder also asserts the repo path | `deny_rules::tests::unsafe_roots::another_projects_repo_path_is_never_checked_because_no_rule_splices_it` |

The new production-context test refuses on the settings directory (under the home), the first rule to hit, so its label is that one and not `LOOM_HOME`; the test pins the path and the character.

Correction to the round-1 table: m8744 died at the `scan_point_reached` assertion of `a_settings_directory_with_a_glob_character_refuses_before_trust_skills_or_any_file`, which comes before `untouched()`; so that helper's `.claude` clause was never shown to fire by a mutant.

## Fix round R3 (the rebound-root fold and the sessionEnv key rejection)

Code tip is the commit of round `r9` (`box-*-r9.txt`); later commits change only docs and this folder. `box-tests-contract-r7.txt` is the first contract run, RED on a wrong expectation in the new test (fixed in the test, not the code) and kept as evidence; `box-clippy-r7.txt` and `box-tests-engine-r7.txt` ran one test-only commit earlier with identical engine code.

| Leg | Log | Result |
|---|---|---|
| `cargo test -p loom-engine` | `box-tests-engine-r7.txt` | 556 passed |
| `cargo test -p loom-contract` | `box-tests-contract-r9.txt` | all passed (config_tiers 13) |
| `cargo test -p loom-gateway --lib` filters `project_patch` `project_validate` | `box-tests-gateway-r9.txt` | 51 passed |
| `cargo test -p loom --lib` filters `spawn::` `env::` `start::` `prepare` | `box-tests-loom-r9.txt` | 349 passed |

| Id | Mutation | Killed by |
|---|---|---|
| m8762 | the rebound root's unfolded realpath dropped from the assert | `deny_rules::tests::unsafe_roots::a_rebound_root_is_checked_as_the_filesystem_names_it_not_after_its_backslashes_are_folded` |
| m8763 | the unsafe-deny-roots key dropped from the sessionEnv check | `a_session_env_key_naming_a_human_only_opt_in_is_refused_in_every_case_on_every_platform_with_the_references_text` |

The 400 mapping itself is the route's and is not re-tested here: the tests pin the validator's refusal on the PATCH planner and the create validator, which the routes turn into a 400. The elevated Lead route is not wired for these keys.

Round `r10` (the commit before the logs): `box-fmt-r10.txt`, `box-xtask-r10.txt` and `box-clippy-r10.txt` (`--workspace --all-targets -D warnings`) all EXIT 0.
