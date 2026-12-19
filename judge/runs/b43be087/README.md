# Card b43be087: loom-engine, the settings and hook-config writers, the trust lock and the transcript readers (P8-4, loom-engine card 3)

Ported: the per-session `--settings` file and `--mcp-config` file writers, the `~/.claude.json` trust pre-decisions (`ensureTrusted`, with the `disabledMcpjsonServers` plugin-MCP prompt prevention and the cross-process trust lock), the shared atomic write, and the engine transcript path and readers. Every difference from TS is in `docs/cutover-notes.md`, section "loom-engine: settings, hook config, trust lock, transcripts (P8-4, card `b43be087`)", with the KEEP/UPDATE/OBSOLETE verdicts and the named gaps for card `fcd0fa07`.

Where the code is: `crates/loom-contract/src/atomic_write.rs` (shared by `loom-skills` and `loom-engine`), `crates/loom-pty/src/sys.rs` (the two host queries that need `unsafe`), `crates/loom-engine/src/{settings,claude_config,trust_lock,transcript,exhaustion,quote,fspath,iso_date}.rs`, `crates/loom/src/discover.rs` (`hook_assets`).

Every log is `judge/runs/b43be087/leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, `TMPDIR` outside the checkout, box `MemAvailable` at least 6815744 kB). All Linux. The Windows cargo leg is the Lead's: `request-cargo.json` (16 `expectTests`, `expectOses: ["windows"]`, packages `loom-contract`, `loom-pty`, `loom-engine`, `loom-skills`, `loom`, no `testFilter`).

**Platforms.** Linux: every box leg below (judgebox) and the Linux half of each CI run. Windows, in order:
- `windows-r1/` (CI run 47758436362, tree `da8573a12` = the merge of part-0 tip `59b204f76`): **RED** on PART-0 code, before the fix round. One failure, `sys::tests::a_pid_beyond_what_the_platform_can_address_is_not_confirmed_dead`; it found the Windows int32 pid bug. Its 16 `expectTests` were otherwise ok.
- `windows-r2/` (run 47767437860, tree `cd58790a7d20745f175b0b1f535dd1a1b4b0e78d`, source tip `ec0078412`, the fix-round tip): **GREEN**, Windows and Linux EXIT 0, all 16 `request-cargo-r2.json` tests ok (953 Windows tests passed, 0 failed).
- `windows-m6085/` (run 47767498064, mutant tree `cb1ef26e5…`) and `windows-m6086/` (run 47767554211, mutant tree `b7e419cb5…`): the two Windows-only mutants, each KILLED by a failing assertion: `sys::tests::a_process_that_exited_with_code_259_is_confirmed_dead` and `sys::tests::a_file_held_open_with_no_sharing_can_still_be_statted`. Those are the Lead's runs; the mutant logs contain only the failing test.
The merged tip (after E2 landed in `loom-engine`) has had Linux box legs only; `request-cargo-r3.json` is its Windows request.

Code tip of `fmt-final`, `clippy-final`, `test-final` and `xtask-final`: `037546ee3df9b65823e6b5c75f937b93982981d5`. `mutants-final.txt` ran at `2516d9e19644c914f16c4b575a2b5633a8ebc038`; the only later code change is one new test in `loom-pty/src/sys.rs` (not a mutated file). `mutants-provisional.txt` ran at `1fb5224f1`, which differs from `037546ee3` only under `judge/runs/`. Later commits change only `judge/` and `docs/`.

| Log | Tip | Result |
| --- | --- | --- |
| `check-1.txt` | `af46c488d` | `cargo check --workspace --all-targets --locked` EXIT 0 (first compile of the card; history) |
| `unit-1.txt` | `af46c488d` | `cargo test -p loom-contract -p loom-skills -p loom-pty -p loom-engine -p loom --locked`: every result line ok (history; the later tips add tests) |
| `fmt-final.txt` | `037546ee3` | `cargo fmt --all -- --check` EXIT 0 |
| `clippy-final.txt` | `037546ee3` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT 0 |
| `test-final.txt` | `037546ee3` | `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast`: 37 `test result: ok` lines, none with a failure or an ignored test |
| `xtask-final.txt` | `037546ee3` | `cargo --locked xtask ci` EXIT 0 (the box tree gets a `git init` and `git add -A` first: xtask lists files through git) |
| `mutants-1.txt` | `1597ad412` | History: the first mutant run. m6004 was a BAD-SPEC (its multi-line `old` did not match the box's line endings: `git archive` from this Windows host applies `core.autocrlf`, so a multi-line `old` must be avoided) and m6017 SURVIVED (its second input equalled the decline it was meant to tell apart from). Both fixed, see below |
| `mutants-final.txt` | `2516d9e19` | `mutants.json` m6001 to m6020: 20 mutants, each KILLED by a failing assertion, with a green control of the unmutated tree first per test module |
| `mutants-provisional.txt` | `1fb5224f1` | `mutants.json` x1 to x8: 8 mutants, each KILLED by a failing assertion, controls green. **Provisional ids**: the Lead's grant was m6001 to m6020, all used; x1 to x8 need ids (or are dropped) |

## What the tests cover, and what they do not

About 115 new unit tests (settings 19, trust lock 18, engine config 23, transcripts 20, tail and exhaustion 10, quoting 4, paths 3, ISO dates 2, shared atomic write 11, host queries 6, assets dir 1) and the existing `loom-skills` fs guard tests, which now run through the shared write.

- **Deterministic, no real sleeping, no fixed waits:** the rename retry (the exact sleep sequence 1, 2, 4, 8, 16, 32, 50 x 6 ms, the off-by-one at the 13th attempt, a table of limits, a non-transient error never retried, temp removed, target untouched) runs through the injected rename and sleep seams; the whole trust lock (dead holder, live holder, incarnation change, content change, ceiling and its exact boundary, the ceiling's scale with the deadline, the stuck memo, transient create errors, `require_lock`) runs through an injected host (clock, files, process table). The only real-clock waits are the lock's own deadline in the two tests that use `HostLockPlatform` with a deadline of 0.
- **Real concurrency:** `claude_config::tests::concurrent_writers_never_lose_each_others_entries` runs 12 threads for 5 rounds against one config through the real lock file (the TS `trust-lock.mjs` section (a) used 12 processes). Threads, not processes: a cross-process race is not exercised, and the lock-free fast path races only against the same writers.
- **Platform:** the held-handle rename (`atomic_write::tests::a_target_held_open_without_sharing_is_replaced_once_the_holder_lets_go`), the Windows project key, the Windows project-dir encoding and the `C:\...` quoting cases are `cfg(windows)` or platform-split and have run on neither platform they are specific to except by compile. The POSIX file modes run on Linux only.
- **Not covered:** the real `claude` CLI reading what is written (no real engine; the card forbids one as a gate); the NTFS identity collision TS measured (1064 of 2000 mtimes equal) is pinned by the injected-incarnation test, not reproduced; `GetFileInformationByHandle` and `OpenProcess` have no Linux test by construction; the `pause` jitter and the log lines are the spawn path's; the mutants did not target the surrogate-pair cut, the `\r\n` and multi-byte transcript lines, the settings read-back path, the Windows quoting refusal list beyond `$`, and the vault/comment-lint hook gates (each has an assertion, none has a mutant).

## Mutants

Run by `judge/runs/cc7649ae/mutate.mjs` (an `old` that does not occur exactly once is a BAD-SPEC, nothing run).

| Id | What it breaks | Killed by (a failing test; the logs list all) |
| --- | --- | --- |
| m6001 | the retry backoff has no 50 ms ceiling | `atomic_write::tests::the_backoff_is_one_two_four_eight_sixteen_thirty_two_then_fifty` |
| m6002 | one retry too many | `atomic_write::tests::a_rename_that_fails_thirteen_times_is_an_error_leaves_the_target_alone_and_removes_the_temp` |
| m6003 | Windows raw 33 not transient | `atomic_write::tests::busy_and_permission_denied_are_transient_everywhere_and_the_windows_codes_only_on_windows` |
| m6004 | a terminal rename failure keeps the temp file | `atomic_write::tests::a_failure_that_is_not_transient_is_never_retried_and_removes_the_temp` |
| m6005 | every rename error is retried | `atomic_write::tests::a_failure_that_is_not_transient_is_never_retried_and_removes_the_temp` |
| m6006 | the temp file's mode is ignored (POSIX) | `atomic_write::tests::a_file_is_created_with_the_requested_mode` |
| m6007 | the hooks matcher check is inverted | `settings::tests::the_shape_check_names_every_way_the_nesting_can_be_wrong` |
| m6008 | the relay command drops the hook token | `settings::tests::the_relay_command_names_the_shipped_script_the_session_the_port_and_the_token_exactly_as_ts_writes_it` |
| m6009 | the mcp-config file is world-readable | `settings::tests::the_settings_and_mcp_config_files_are_created_owner_only` |
| m6010 | the decision-records hook is wired with no store | `settings::tests::post_tool_use_is_always_present_and_an_empty_one_is_an_empty_array` |
| m6011 | a `$` is allowed in a hook path | `quote::tests::a_value_that_would_expand_or_end_the_quote_is_refused` |
| m6012 | a result body of exactly 2048 units is truncated | `transcript::tests::a_long_result_body_is_cut_at_2048_utf16_units_and_says_how_many_were_dropped` |
| m6013 | a dead-pid verdict skips the incarnation check | `trust_lock::tests::a_dead_pid_verdict_is_not_trusted_when_the_lock_file_is_not_the_same_incarnation_on_the_second_look` |
| m6014 | the ceiling ignores the acquire deadline | `trust_lock::tests::the_ceiling_is_ten_times_the_acquire_deadline_once_that_is_above_a_minute` |
| m6015 | the stuck-lock memo is never consulted | `trust_lock::tests::a_stuck_lock_is_waited_out_once_and_then_degraded_at_once_until_it_changes_incarnation` |
| m6016 | the lock create is not exclusive | `claude_config::tests::concurrent_writers_never_lose_each_others_entries` (6 of 12 entries lost) and `a_lock_that_cannot_be_had_degrades_to_an_unlocked_write_that_still_lands_and_says_why` |
| m6017 | a human's `WarningShown` import decision is overwritten | `claude_config::tests::a_humans_own_import_decision_is_never_overwritten` |
| m6018 | an unparseable engine config is read as empty | `claude_config::tests::a_config_that_is_present_but_not_a_json_object_is_an_error_and_is_left_untouched` |
| m6019 | a supplementary character encodes as one dash | `transcript::tests::the_project_dir_replaces_every_non_alphanumeric_unit_with_a_dash_and_a_supplementary_character_counts_twice` |
| m6020 | an exhaustion record tied with the cutoff is stale | `exhaustion::tests::the_cutoff_rejects_only_a_record_provably_older_than_the_turn` |
| m6066 (was x1) | a pid this process may not signal reads as dead | `sys::tests::a_process_this_one_may_not_signal_is_alive_not_dead` |
| m6067 (was x2) | discovered servers replace the existing disabled list | `claude_config::tests::discovered_mcp_servers_are_unioned_into_the_disabled_list_and_the_entry_reads_fully_decided` |
| m6068 (was x3) | the engine config's own mode is not preserved | `claude_config::tests::the_configs_own_mode_is_kept_and_a_new_config_is_owner_only` |
| m6069 (was x4) | the `/*` comment marker is not repaired | `transcript::tests::engine_mangled_comment_markers_in_a_result_body_are_repaired_only_at_the_start_of_a_line` |
| m6070 (was x5) | the tail read starts at the top of the file | `exhaustion::tests::the_tail_is_the_last_bytes_the_whole_file_when_shorter_and_nothing_for_a_missing_or_empty_file` |
| m6071 (was x6) | a busy-handle error is not transient | `atomic_write::tests::busy_and_permission_denied_are_transient_everywhere_and_the_windows_codes_only_on_windows` |
| m6072 (was x7) | the timestamp offset sign is swapped | `iso_date::tests::known_instants_parse_to_their_epoch_milliseconds` |
| m6073 (was x8) | an engine session id may hold a slash | `transcript::tests::the_computed_path_sits_under_the_config_dir_or_the_home_and_a_non_token_id_has_none` |

### Fix round (part 2): new behaviours

`mutants-r2.txt` (tip `f430d60c3`) re-ran all of m6001 to m6020, m6066 to m6073 and the new ids: every one KILLED by a failing assertion with a green control per module, except five BAD-SPECs whose `old` text had moved in the fix round (m6011, m6015, m6017, m6018, m6094); those were re-anchored in `mutants.json` and re-run in `mutants-r2b.txt` (tip `769bdaaf3`): all KILLED. m6085 and m6086 (Windows-only, `mutants-windows.json`) are specified but NOT RUN: the runner needs `nice` and a Linux `cargo`, so they await the Lead's Windows leg (their killing tests are `sys::tests::a_process_that_exited_with_code_259_is_confirmed_dead` and `a_file_held_open_with_no_sharing_can_still_be_statted`, themselves unrun on Windows).

| Id | What it breaks | Killed by |
| --- | --- | --- |
| m6082 | a pid beyond int32 reads as dead | `sys::tests::a_pid_beyond_what_the_platform_can_address_is_not_confirmed_dead` |
| m6083 | an unpaired surrogate escape becomes another character | `js_json::tests::an_unpaired_surrogate_escape_becomes_the_replacement_character_and_a_pair_is_kept` |
| m6084 | the `.claude.json` rewrite re-serialises the whole file | `claude_config::tests::what_javascript_reads_and_serde_json_refuses_survives_a_rewrite_byte_for_byte_in_every_member_it_does_not_own` and 13 more |
| m6085 | (Windows, unrun) a signalled process is not read as exited | the 259 test |
| m6086 | (Windows, unrun) the stat opens with full read access | the held-with-no-sharing stat test |
| m6087 | a lock that cannot be removed spins without a deadline | `trust_lock::tests::a_dead_holders_lock_that_cannot_be_removed_waits_out_the_deadline_then_degrades` (the lock Fake now panics after 10 000 create attempts, so a spin fails instead of hanging) |
| m6088 | the temp is created over an existing file | `atomic_write::tests::a_file_already_at_the_temp_name_is_refused_and_left_alone` |
| m6089 | a relative hook script is accepted | `settings::tests::a_relative_hook_script_is_refused_for_the_relay_and_drops_an_advisory_hook` |
| m6090 | an advisory hook is dropped without a record | `settings::tests::a_refused_value_drops_each_advisory_hook_and_fails_the_relay_and_the_bash_guard_at_every_call_site` |
| m6091 | integer-like keys are not moved first | `transcript::tests::a_tool_input_is_written_with_integer_like_keys_first_at_every_depth_as_serialized_bytes` |
| m6092 | a time past the ECMAScript range is kept | `iso_date::tests::a_time_past_the_ecmascript_range_is_none_and_the_range_ends_are_kept` |
| m6093 | a non-UTF-8 hook path is written as an empty one | `settings::tests::a_path_that_is_not_utf8_is_refused_never_written_as_a_different_path` |
| m6094 | a violation text carries the hook it describes | `settings::tests::a_violation_text_never_carries_a_hooks_command_or_token` |
| m6095 | a `!` in a hook path is refused | `quote::tests` (the table that allows it) |

**RED proofs** (`red-proofs.json`, `red-r2.txt`, `red-r2b.txt`): known-bad copies for the tests no m-id covers, each KILLED by a failing assertion: r01 the stat-failed lock spin, r02 the typographic quote, r03 exhaustion `||`, r04 the `[]` reset, r05 and r06 the strict transcript and exhaustion readers, r07 the mcp-config number round-trip, r08 the hook-assets existence check, r09 the temp existing at rename start, r10 the non-UTF-8 key (first version SURVIVED because a second guard caught it; re-aimed at `slash_key`, then KILLED), r11 and r12 the scanner, r13 the day range, r14 the date arithmetic past February (first version SURVIVED: no test used a month after February, three added, then KILLED), r15 an overflow number in the scanner. Not red-proved: the Windows-only tests and the `write_all` failure removal of a temp (no seam).

**Fix-round box logs** (all Linux, judgebox, via `leg.sh`): `fmt-r2.txt` (red: 12 rustfmt diffs, fixed), `fmt-r3.txt` (EXIT 0 at `79c2a2238`), `clippy-r2.txt`, `test-r2.txt` (`LOOM_TEST_NO_SKIP=1`, whole workspace) and `xtask-r2.txt` at `f430d60c3` (EXIT 0), `unit-r3.txt` at `79c2a2238` (EXIT 0, after the last test-only change). `windows-r1/` is the RED Windows run on the PART-0 code (tree `da8573a12`; one failure, `sys::tests::a_pid_beyond_what_the_platform_can_address_is_not_confirmed_dead`), which found the pid bug; `windows-r2/` is the GREEN run of the fix-round tip `ec0078412` (`request-cargo-r2.json`, 16 `expectTests`).

**Merged tip (records round).** After E2 (`e04dc5a8`) landed in `loom-engine`, `rust-port` was merged in (`lib.rs` and `cutover-notes.md` kept both cards' blocks), a third `array_index` copy in `loom-skills` was folded onto `loom_contract::js_json::array_index`, and a duplicate-key test plus mutant m6099 (the first of a duplicate owned key replaced; KILLED, `mutants-r4.txt`) were added. Linux box legs at `7e3be4307`: `fmt-r4.txt`, `clippy-r4.txt`, `test-r4.txt` (`LOOM_TEST_NO_SKIP=1`, whole workspace) and `xtask-r4.txt`, all EXIT 0. The Windows request for this tree is `request-cargo-r3.json`; `windows-r3/` is its run (CI run 47771624843, tree `80957d128151a1677730344d4228a939a1802914`, source tip `538e5946e`, which carries the merged tip's code of `7e3be4307`): GREEN, Windows and Linux EXIT 0, 1035 Windows tests passed, 0 failed, 0 ignored, all 16 `expectTests` ok.

m6016 is the card's central claim (the lock stops one writer losing another's entry) and is killed twice: by the concurrency test and by the exclusive-create check.

## B1 rows

**Mapping lane: trust-lock family (no `judge/` file was touched).** The TS test (`packages/daemon/test/<file>`), then the Rust tests that now hold its claim:

- `trust-lock.mjs`: (a) 12 concurrent writers, none lost: `claude_config::tests::concurrent_writers_never_lose_each_others_entries`. (b) a held lock returns bounded and the write still lands: `claude_config::tests::a_lock_that_cannot_be_had_degrades_to_an_unlocked_write_that_still_lands_and_says_why`, `trust_lock::tests::a_lock_whose_holder_is_alive_is_never_broken_and_the_caller_degrades_after_its_deadline`. (b2) a stale lock broken without waiting: `trust_lock::tests::a_lock_older_than_the_ceiling_is_broken_whatever_its_content_says_and_one_exactly_at_it_is_not`. (c) an already-trusted call is a lock-free no-op and leaves no lock file: `claude_config::tests::a_fully_decided_config_is_not_rewritten_and_never_takes_the_lock`, `a_fresh_config_gets_the_trust_flags_and_the_import_decline_in_one_entry_and_the_lock_is_gone`. The real `~/.claude.json` untouched: structural, every Rust test builds its `ClaudeDirs` from a temp directory and no function reads the environment.
- `trust-lock-fault-injection.mjs`: (1) retried through transient errors, then acquired: `trust_lock::tests::a_transient_create_failure_is_retried_with_the_shared_backoff_before_the_lock_is_taken`. (2) budget exhausted, degrades without hanging: `trust_lock::tests::a_transient_failure_that_outlasts_the_budget_degrades_to_an_unlocked_run_without_breaking_anything`, `an_error_that_is_neither_transient_nor_a_held_lock_degrades_at_once`.
- `trust-lock-incarnation-guard.mjs`: (A) incarnation and content re-check: `trust_lock::tests::a_dead_pid_verdict_is_not_trusted_when_the_lock_file_is_not_the_same_incarnation_on_the_second_look`, `a_dead_pid_verdict_is_not_trusted_when_the_holder_content_changed_between_the_two_reads`. (B) a pid this process cannot signal is alive: `sys::tests::a_process_this_one_may_not_signal_is_alive_not_dead` (loom-pty). (C) the stuck memo: `trust_lock::tests::a_stuck_lock_is_waited_out_once_and_then_degraded_at_once_until_it_changes_incarnation`. (D) the durable `trust_lock_degraded` event and (E) the source-text check that `createPty` calls `ensureTrustedAndReportDegrade` first: **not reachable here**, they belong to the spawn path (`fcd0fa07`), which owns the event and the call site; this card returns `EnsureTrusted { locked, reason }` for it.
- `trust-lock-pid-liveness.mjs`: a dead holder broken, a live one never: `trust_lock::tests::a_lock_whose_holder_is_confirmed_dead_is_broken_on_the_first_look_with_no_wait`, `a_lock_whose_holder_is_alive_is_never_broken_and_the_caller_degrades_after_its_deadline`, and the two real-process cases `the_real_host_breaks_a_lock_held_by_a_reaped_process_and_leaves_one_held_by_a_live_one`, `the_real_host_takes_exclusively_writes_its_own_pid_and_releases`; the ceiling: `the_ceiling_is_ten_times_the_acquire_deadline_once_that_is_above_a_minute`.
- `ensure-trusted-retry-fault-injection.mjs` (the whole-call retry): `claude_config::tests::the_resilient_call_retries_once_after_the_pause_when_the_config_was_caught_mid_write`, `the_resilient_call_gives_up_after_one_retry_and_never_retries_what_a_pause_cannot_fix`, `an_uncontended_resilient_call_never_pauses`. The TS test's transient-EPERM trigger is the atomic write's: `atomic_write::tests` (above).

**`claude-boot-dialog-stuck.mjs` and `claude-boot-dialog-stuck-no-self-nudge.mjs`: NOT reachable by this card, settled by a caller grep with a positive control.** What they exercise is `PtyHost`'s `dialogStuckTimer`, the boot-output scan with `collapseBoot` (`host.ts` 3984, 7236, 7379, 7406-7427, 1248), the `onClaudeBootDialogStuck` event and `SessionService.handleClaudeBootDialogStuck`. Sweep of `crates` and `xtask` for `boot_dialog|bootdialog|dialog_stuck|dialogstuck|collapse_boot|claude_boot_dialog` (case-insensitive): hits in `crates/loom/src/knobs.rs` (the `LOOM_CLAUDE_BOOT_DIALOG_STUCK_TIMEOUT_MS` knob), `crates/loom/tests/env-vars.tsv` (that knob's inventory row), `crates/loom-session/src/plan_drain.rs` (the drain gate `blocked_on_boot_dialog`, set by something that does not exist yet), `crates/loom-store/src/cascade.rs` (the two event-kind names) and `crates/loom-mcp/assets/tools-orchestration-manager.json` (a tool description that lists the event kind): the first and last two are names and descriptions and the `.tsv` is data, so none of the five is a detector; there is no detector, no timer, no signature table, no handler. (The first version of this line said "hits only in" three files; the sweep also hits the `.tsv` and the `.json`, so "only" was wrong and the list is now the whole of the sweep over `crates` and `xtask`.) Positive control: the same sweep style finds `pub fn build_spawn_args` in `crates/loom-engine/src/argv.rs`. Every caller the rows need is therefore P8-5 (the actor, the hook ingress, the service handler) or E2 (`collapse_boot`, card `e04dc5a8`). The one thing this card contributes to that row is that the trust and MCP dialogs are pre-decided before the spawn (`ensure_trusted`), which the TS tests do not assert.

## Gaps to carry

Cards `fcd0fa07` and `e04dc5a8`: see "Named gaps and obligations" in `docs/cutover-notes.md`. The one that changes spawn behaviour: an unreadable `~/.claude.json` now fails the spawn (TS overwrote it).
