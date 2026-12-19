# Card 23b66edd (P8-5 3c-1): the session validators, the spawn disallow union and the small pure spawn pieces

Scope and verdicts: `docs/decisions/23b66edd-session-validators-and-spawn-disallow-union.md`; cutover notes: `docs/cutover-notes.md`, "the 3c-1 pure spawn pieces". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, fresh `git archive` of the committed tip); the logs are scrubbed. The Windows leg is the Lead's (`request-cargo-1.json`, `-2.json`, `-3.json`: 13, 9 and 12 expected tests, each at most 8 filter entries). This Windows host ran no cargo.

## Final legs (code tip `2f9dd692bebd5f4cdc0f2efb02e9fba934ee80b4`, tree `05428d91efb9c218e3d081933f292844ffa162b1`)

| Log | Result |
| --- | --- |
| `fmt-4.txt` | `cargo fmt --all -- --check` EXIT=0 |
| `clippy-3.txt` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT=0 |
| `test-3.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: 3125 passed, 0 failed, 0 ignored |
| `xtask-2.txt` | `cargo --locked xtask ci` EXIT=0 |
| `mutants-2.txt` | m6371-m6385 (15 mutants): every control green, **15 of 15 KILLED**, each by an assertion (below) |

Windows legs (GitHub runners; source tree `72c86efdef22b9f09b79acbe93d64d07343faf5a`, whose `crates/` and `Cargo.lock` equal this branch's; collected with `--tree`): every run EXIT=0 on Windows and Linux with every expected test ok.

| Folder | Run | Request | Tests |
| --- | --- | --- | --- |
| `win-1/` | 48037583802 | `request-cargo-1.json` | 23 passed, 0 failed on each OS |
| `win-2/` | 48037662277 | `request-cargo-2.json` | 28 passed, 0 failed on each OS |
| `win-3/` | 48037756878 | `request-cargo-3.json` | 12 passed, 0 failed on each OS |

History, kept (earlier tips, they say nothing about the final one): `fmt-1.txt` RED (15 rustfmt hunks, applied by hand from the log), `fmt-2.txt` EXIT=0, `fmt-3.txt` RED (one hunk after the helper rename), `clippy-1.txt` RED (a closure lifetime in a test helper), `clippy-2.txt` EXIT=0, `test-1.txt` RED (one failure: `env_manifest::the_read_rows_are_exactly_the_variables_env_consults`, because `LOOM_PASS_OPENAI_ENV` was read while the manifest said `later`; the row is now `read`), `test-2.txt` 3125/0, `xtask-1.txt` RED (15 `names mint` violations: a test helper was named `mint`, renamed), `mutants-1.txt` the same 15 of 15 KILLED at the commit before the helper rename (`05e695488`).

## Mutants (ids m6371-m6385 used, 15; none returned)

| Id | Mutant | Killed by (assertion, per the log) |
| --- | --- | --- |
| m6371 | a locked role keeps a subset from a profile of another role | the drop and keep tests of `session_skills_for_role` (2 failed) |
| m6372 | every session role counts as locked | `a_subset_is_kept_when_the_roles_agree_or_the_session_role_is_not_locked` |
| m6373 | an empty subset is not normalised to none | `no_subset_and_an_empty_subset_are_both_nothing_to_drop` |
| m6374 | the no-divergence check is removed | `no_explicit_role_or_no_divergence_carries_nothing` |
| m6375 | the harness grant is never exempt for a deny role | `a_harness_grant_is_exempt_for_a_transcript_root_deny_role_but_not_for_others` |
| m6376 | the role-less-worker leg is removed | the role-less-worker tests (2 failed) |
| m6377 | the fan-out exemption is ignored for connections | `fanned_out_grants_keep_their_exemption_on_the_role_less_worker_leg_only` |
| m6378 | the rebind widening fires on either flag | `only_the_removal_of_restricted_tools_is_a_widening_rebind` |
| m6379 | a closed block still reads incomplete | the read-incomplete tests (2 failed) |
| m6380 | the real loader's close is ignored | `either_readings_close_counts_and_a_bom_is_split_off_first` |
| m6381 | the obsidian helper always answers off | both `tests/obsidian_auto_start.rs` tests |
| m6382 | the spawn union does not dedupe | `a_tool_named_twice_is_listed_once` |
| m6383 | a recycle with a cap is cap-judged | `a_cap_set_on_a_recycle_by_any_route_is_never_judged` |
| m6384 | the anthropic scrub line never latches | `the_silent_scrub_lines_are_once_per_process_and_the_two_latches_are_independent` |
| m6385 | the version gate compares the wrong way | four `session_name_gate` tests |

"Killed by" names the test the mutant's own assertion text points at in the log, read from the failing-test list in `mutants-2.txt`; where two failed, both are in the log.

## What these checks do not cover (named gaps)

- **Not mutant-tested**: `is_scanned_permission_field`'s list (only the plain tests), the cut-open-fence branch of `frontmatter_read_incomplete`, the assistant-only Playwright pair (the test exists, no mutant), the `openai`-latch independence beyond the second assertion, and `pass_openai_env` (the flags test fails if the field is gone, no mutant).
- **Windows**: nothing ran on Windows here. The skill and env tests use only `\n`, `\r\n` and Unicode text, no paths; the Windows leg is the Lead's.
- **No caller**: none of the new functions is called by a route or a spawn yet except `obsidian_auto_start` (the readopt route, covered by the existing route test in the workspace run) and the recycle change in `evaluate`.
- **`obsidian.autoStart`**: the test pins only that `obsidian_auto_start` equals `resolve_config`'s answer; the readopt route uses it. The TS spawn reads the merged sessionEnv `LOOM_OBSIDIAN_AUTOSTART` instead (host.ts:9654), so 3c-3 must do that, not call the helper. The doc comment on `obsidian_auto_start` and the test's `cannot_diverge` name in `crates/` still overclaim; `crates/` is frozen for this round, so the correction lives in the cutover notes and the record (3c-3 to fix the comment).
- Judge scenarios `seq-finding-resume-ignores-the-task-holder` and `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor` stay RED (3c-4b); no judge scenario was run or changed here.

## Process disclosures

- **A heredoc append** was used once, early (a test appended to `rebind_guard/tests.rs`), against the Edit/Write-only rule. It added LF lines to a CRLF file; `node packages/daemon/test/working-tree-eol-guard.mjs --fix` repaired it and the guard passes; the committed content is what the Edit would have written.
- New files made with Write are LF on disk; the same guard `--fix` was run before each commit (it touches only the files it flags).
- Hand-applied rustfmt hunks: this host ran no cargo or rustfmt; the box `fmt` leg is the check (`fmt-4.txt`).
- Privacy: a NUL-stripped grep of every committed log for home paths, Windows profile paths, email-shaped text and private-range addresses found nothing; the same pattern was confirmed to match a planted home path.
