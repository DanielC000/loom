# Card 76b538da, P8-2: the six loom-setup writers (evidence round)

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive` of the commit, `--locked`, nice 10, one leg per call). The logs are scrubbed; the first `EXIT=` line of each is the verdict. No cargo of any kind ran on the Windows host.

Commits: `da7421b03` (code incl. the B1 fix; tree `e7c1fb9a`), `55e873836` (rustfmt applied by hand from `fmt-1.txt`; tree `52bc7c29`), `1337ceb34` (tests for the first run's survivors; tree `436c5b07`). Code between `55e873836` and `1337ceb34` is unchanged: only tests and `mutants.json` moved. `1337ceb34` is the final CODE tip; later commits add only logs and this file.

| Log | Commit | What it shows |
| --- | --- | --- |
| `fmt-1.txt` | `da7421b03` | RED, EXIT=1: rustfmt wanted five wraps (kept; applied by hand, see below). |
| `fmt-2.txt` | `55e873836` | EXIT=0. |
| `clippy-1.txt` | `55e873836` | `cargo clippy --workspace --all-targets --locked -- -D warnings`, EXIT=0. |
| `test-1.txt` | `55e873836` | `cargo test --workspace --locked`, EXIT=0, 1849 passed, 0 failed. |
| `xtask-1.txt` | `55e873836` | `cargo --locked xtask ci`, EXIT=0. |
| `mutants-1.txt` | `55e873836` | p01 to p06: p02 SURVIVED (equivalent, below), rest KILLED. |
| `mutants-2.txt` | `55e873836` | p07 to p42: p10, p11, p12, p42 SURVIVED (p10 equivalent; the others killed by new tests, `mutants-5.txt`). |
| `mutants-3.txt` | `55e873836` | g01 to g23 and k01 to k12: all KILLED. |
| `mutants-4.txt` | `55e873836` | r01 to r10, e01 to e07, s01 to s07: s03 to s06 SURVIVED (killed by new tests in `mutants-5.txt`). |
| `fmt-3.txt` | `1337ceb34` | EXIT=0. |
| `mutants-5.txt` | `1337ceb34` | The ten first-run survivors re-run after the new tests: eight KILLED, p02 and p10 SURVIVED (equivalent). |
| `clippy-2.txt` | `1337ceb34` | EXIT=0. |
| `test-2.txt` | `1337ceb34` | EXIT=0, 1855 passed, 0 failed. |
| `xtask-2.txt` | `1337ceb34` | EXIT=0. |

Merged tip `ba28cac4d` (`rust-port` at `9061fbb63` merged in, no conflict; code identical to `1337ceb34` apart from the merge): `fmt-4.txt` EXIT=0, `clippy-3.txt` EXIT=0, `test-3.txt` EXIT=0 (2000 passed, 0 failed), `xtask-3.txt` EXIT=0, `mutants-6.txt` EXIT=0 (a spot check of seven mutants on the merged tree: p20, g21, g23, e06, k12, s03 KILLED, p02 SURVIVED as the equivalent row; the full set was not re-run there).

`win-ebc7d5eb0/` (collected with `judge/ci/collect.mjs --tree 8537f9c496e29d55dd2233c13c242fdf01f41858`, files as downloaded): the Lead's Windows run 47626246967 of the tip `ebc7d5eb0`, EXIT=0, 1989 passed, 0 failed, 0 ignored.

`mutants.json` (101 mutants; the runner is `judge/runs/cc7649ae/mutate.mjs`, invoked as `leg.sh <sha> mutants <id>...`) carries every mutant; `mutants-table.md` lists each one with its verdict, the log that decided it and the failing test(s) the runner printed. Result: 99 KILLED, 2 equivalent. It is a fresh re-derivation from the code, not the predecessor's 61 `sed` mutants (their logs were never committed): it covers every refusal and every write fact of the six writers, the rebind guards, the prompt edit, the setup reach, `UpdatePlan` and the profile patch. Each KILLED row is killed by a failing assertion on the outcome (the refusal text, the stored row, the event row, the schedule owner, the job count), never by a build error: a build error would print MISBUILT and none did. Mutants `g20`, `g21`, `g22`, `g23`, `e06`, `e07`, `k11`, `k12` run only the new test of this round, so each shows that test alone kills it.

**Equivalent rows.** `p02` (a `profile_create` that drops the locked-role skills check) and `p10` (a `profile_update` validator told the previous role is none): both unreachable. The skills rule refuses only a locked role, which `setup_role_error` has already refused; a locked previous role is refused first on this surface, and a worker, manager or role-less previous role changes neither validator rule. The TS keeps both as defence in depth. They stay in the spec so the runner reports them as SURVIVED.

**Tests added this round.** `agent_update_rebind_demotes_the_agents_human_schedules_and_no_bystanders` (a rebind through `agent_update` writes the schedules row, read back; killers `g22`, `g23`), `a_rotation_marker_the_validator_refuses_reaches_the_reply_and_writes_nothing` and `the_rotation_guard_lets_markers_grow_and_the_floor_rise_and_the_reply_shows_the_stored_result` (`k11`, `k12`; the rotation guard is a silent retention, not a refusal, so the refusal that can reach the reply is the validator's), `profile_update_is_one_database_job_so_no_agent_can_be_bound_between_its_checks_and_its_write` (`p20`), `a_locked_agent_is_refused_before_its_prompt_edit_is_judged` (`g21`), `a_replace_with_an_empty_or_a_repeated_old_text_is_refused_and_writes_nothing` (`e06`, `e07`), `a_refused_call_answers_its_refusal_even_when_the_stored_prompt_is_too_large_to_inline` (`g20`), and the survivor tests `profile_create_answers_the_stored_row_under_the_id_it_minted`, `a_patch_that_would_make_a_profile_assistant_is_refused_by_the_validator_before_the_setup_role_rule`, `only_agents_bound_to_the_edited_profile_count_against_a_role_change`, `agent_update_may_rename_an_agent_to_a_casing_of_its_own_name`, store `a_patch_that_leaves_the_binding_alone_audits_nothing_whatever_the_agent_is_bound_to` and `a_valid_profile_patches_every_flag_and_leaves_an_unset_harness_alone`.

**The discover test.** `discover::tests::a_bundled_web_dir_beats_the_umbrella_checkout_and_the_checkout_beats_nothing` walks up to 12 levels from `std::env::temp_dir()` looking for a `package.json`. The test legs here ran with `TMPDIR=~/loom-judge/76b538da-tmp` (set in `leg.sh`), which has no `package.json` above it on the box, and it passed (`test-1.txt`, `test-2.txt`). The test's own hermeticity is card `712ab632`; it is not fixed here.

**Not covered.** The Windows run of the workspace (the Lead runs it); the parity harness scenarios for the setup surface (the mount is a later step; no scenario reaches these writers); a concurrent two-call race against the real store (the one-job test pins the structure, not a timing); `profile_assign`'s own decide-and-write is the already-pinned `agent_update_with` closure and was not given a job-count test (its agent-reference lookup is a separate read, as in the reference).

## Disclosed process breaks

- The predecessor ran one `sed -i` on `configure.rs` (a mutant), ran `cargo fmt` on this Windows host, and repaired the EOL with the guard's `--fix`; it hand-edited `Cargo.lock` for `loom-mcp`'s new `uuid` dependency (`--locked` passes in every leg above).
- This round: rustfmt's five wraps in `fmt-1.txt` were applied by hand, not by cargo, and `fmt-2.txt` confirms them. One stray `sed -i` was pointed at `/dev/null` and changed nothing. Three whole-file rewrites were made with a throwaway `node` script (the `Arc` HomeGuard rename in `setup_tools.rs`/`tests.rs`/`Cargo.toml`, the `cutover-notes.md` edits, the line-ending-preserving test tweak in the store tests) instead of `Edit`; each preserved the file's line endings and the EOL guard passes. The `profile_update` rewrite and the other code edits went through `Edit`.
- A `profile_update` that was three separate store calls (B1 of the code review at `d6c064e48`) is now one job: see the report for the production changes.
