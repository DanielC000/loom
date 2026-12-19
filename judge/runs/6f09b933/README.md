# 6f09b933 (P8-5 3c-4b-1): the resume claim builder and the spawn carry-overs

Scope and verdicts: `docs/decisions/6f09b933-resume-claim-builder-and-spawn-carry-overs.md`; cutover notes: `docs/cutover-notes.md`, "the resume claim builder and the spawn carry-overs". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed and are the full logs. This Windows host ran only a RAM-gated `cargo check -j 2 --workspace --all-targets` (EXIT=0, scratch log, not committed). The Windows leg was the Lead's: see "Windows" below.

## Windows (the Lead's GitHub runs, on the tree `c8c98c49b1cfa4fe62ca421f0a2abb2b92b6ff00`, which is the tree of `6b81ad9dc`)

Collected with `node judge/ci/collect.mjs <downloaded> judge/runs/6f09b933/win-w1-<n> --tree c8c98c49b1cfa4fe62ca421f0a2abb2b92b6ff00` (a `--tree` run: `SUMMARY.txt` says completeness is unchecked, and the requests in this folder carry no `sourceTree`, so no `--request` was given). Every request names a `windows` and a `linux` job; all six are EXIT=0. I checked each `expectTests` name against its Windows log: every one is `ok` (16, 9 and 10 names, none missing).

| Folder | Request | GitHub run | Windows | Linux |
|---|---|---|---|---|
| `win-w1-1` | `request-cargo-1.json` (`loom`: the grants, scan, spawn log, world and canonical-root tests) | 48112864525 | EXIT=0, 30 passed | EXIT=0, 32 passed |
| `win-w1-2` | `request-cargo-2.json` (`loom` + `loom-session`: the claim builder tests) | 48112982850 | EXIT=0, 9 passed | EXIT=0, 9 passed |
| `win-w1-3` | `request-cargo-3.json` (`loom-store`, `loom-engine`, `loom-contract`) | 48113110183 | EXIT=0, 11 passed | EXIT=0, 11 passed |

The two extra Linux tests in `win-w1-1` are the unix-only skill-scan tests (the symlinked directory, the directory that cannot be listed); they stay out of `expectTests`.

## Legs

The crates are identical from `ca4a1164b` on (later commits are logs, the mutant spec and docs only).

| Log | At | Result |
|---|---|---|
| `fmt-1.txt` | `e8268929f` | EXIT=1: 16 rustfmt hunks in the new files (applied by hand in `66af1a50c`); kept as the first red |
| `fmt-2.txt` | `66af1a50c` | EXIT=0, but taken before two later test-only edits |
| `fmt-3.txt` | `3e7921089` | EXIT=0, the final tree |
| `clippy-1.txt` | `66af1a50c` | EXIT=101: two `unwrap()` in `tests/claim_builder.rs` (fixed in `bc3b99fdc`); kept as the first red |
| `clippy-2.txt` | `bc3b99fdc` | EXIT=0, taken before the `env.rs` test edit |
| `clippy-3.txt` | `3e7921089` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings`, the final tree |
| `test-1.txt` | `bc3b99fdc` | EXIT=101: two existing `prepare::tests::env` tests set a project but not the world's project id, which the new guard refuses (fixtures updated in `ca4a1164b`: they are the 62ab2499 tests of the old contract, not a judge scenario); kept as the first red |
| `test-2.txt` | `ca4a1164b` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 0 failed; includes `tests/claim_builder.rs` 16 passed |
| `xtask-1.txt` | `ca4a1164b` | EXIT=0, `cargo --locked xtask ci` |

## Mutants (m6529-m6536, `mutants.json`; `cc7649ae/mutate.mjs`, each with a control of the unmutated tree)

| Id | Mutant | Killing test | Log |
|---|---|---|---|
| m6529 | the world's project id is no longer compared | `a_world_read_for_another_project_is_refused_before_anything_is_written` | `mutants-1.txt` KILLED |
| m6530 | `prepare.rs` ignores `mcp_config_has_secret` (the closure wiring) | `a_secret_in_the_map_alone_forces_the_file_whether_it_is_an_env_value_or_a_header` | `mutants-1.txt` KILLED |
| m6531 | a secret is a non-empty string again | `a_secret_is_any_truthy_value_not_only_a_string` | `mutants-1.txt` KILLED |
| m6532 | a claimed skill is trusted by name alone | `a_claimed_skill_is_trusted_only_while_its_content_still_matches_the_fingerprint_recorded_at_placement` | `mutants-1.txt` KILLED |
| m6533 | the grant projection passes the codex provider | `a_codex_provider_on_the_bound_profile_is_invisible_to_the_check_as_in_the_reference` | `mutants-1.txt` KILLED |
| m6534 | a plain resume drops the row's manager | `a_resumed_worker_counts_against_its_own_managers_cap` | `mutants-1.txt` KILLED |
| m6535 | an unreadable parked fact lets the start through | `a_store_that_cannot_answer_refuses_the_start_instead_of_passing_it` | `mutants-1.txt` KILLED |
| m6536 | a retirement after the park no longer ends it | `a_retirement_after_the_park_ends_the_epoch_for_good_even_once_it_is_lifted` | `mutants-2.txt` KILLED |

`mutants-1.txt` ran at `b3d16d761`. Its m6536 row is MISBUILT (the first spec removed the use of a `format!` argument): that mutant was rebuilt in `mutants.json` and run alone in `mutants-2.txt` at `d66456d9d`, whose crates are identical to `b3d16d761`'s. A MISBUILT row is not a kill and is not cited as one.

## Not covered

- Windows: the three requests passed on the Lead's runs (above); the two unix-only skill-scan tests (the symlinked skill directory, the directory that cannot be listed) never ran on Windows, and the requests cover only the tests this card added or changed, not the whole workspace.
- No mutant for the canonical-root trim (its two tests exist), `spawn_log`'s redaction and path elision, `is_js_truthy` itself, `collect_mcp_env_secrets`, the grant projection's other fields, or the scan's truncation and incomplete branches.
- Nothing is called: no route, no boot pass, no wiring. The judge scenarios `seq-finding-resume-ignores-the-task-holder` and `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor` are not claimed and were not run (no route exists to turn them green).
- Privacy grep over this folder for the box home, the Windows profile path, an email-provider word, the owner's profile name and ssh's known-hosts warning: no hit; the one `/home/` hit is a fake path literal inside a test diff in `fmt-1.txt`.
