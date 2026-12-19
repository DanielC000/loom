# Card bd9453de: loom-engine, the pure spawn recipe (P8-4, loom-engine card 1)

Every log is a `judge/runs/bd9453de/leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, `TMPDIR` outside the checkout, box `MemAvailable` at least 6815744 kB), scrubbed by gated-run. All Linux. The Windows cargo leg is the Lead's: `request-cargo.json` (16 `expectTests`, no `testFilter`, packages `loom-engine` and `loom-pty`, both OSes) is the request to push for the tree of the code tip below. Windows-specific behaviour has tests that run there and are never skipped: the platform rule of the `CLAUDE_CONFIG_DIR` match (`env::tests::on_windows_every_case_variant_is_dropped_and_each_is_named`, with the posix twin and `the_current_platform_follows_the_build_target`), the Windows case-insensitive scrub of the daemon-only names (`env::tests::on_windows_every_case_variant_of_a_daemon_only_var_is_scrubbed_and_named`, POSIX twin `on_posix_only_the_exact_case_of_a_daemon_only_var_is_scrubbed`), the Windows case-variant merge of a `sessionEnv` entry over an inherited name (`env::tests::on_windows_a_session_entry_replaces_every_case_variant_of_an_inherited_name`, POSIX twin `on_posix_a_session_entry_keeps_an_inherited_name_of_another_case`) with its `NO_PROXY` union exemption (`on_windows_a_session_no_proxy_of_another_case_unions_with_the_inherited_one`) and the last-wins rule inside one `sessionEnv` (`on_windows_two_case_variants_inside_session_env_keep_the_last_one`), the real-home opt-in drop (`a_session_env_real_home_opt_in_is_dropped_by_name_on_every_case_variant_on_windows_and_exactly_on_posix`), the NUL preflight refusal (`cmdline::tests::an_argument_with_a_nul_is_refused_with_its_index_and_a_later_clean_one_is_not`), and the UTF-16 limit boundary and the quoted program (`cmdline::tests`). The platform-rule tests take the platform as an input, so they run on both OSes; only `the_current_platform_follows_the_build_target` is build-target specific.

Code tip of every `*-final.txt`: `fb0d9cf98d4cbe96aec5f7d58f22c12c8381a046` (fix round 3; the earlier rounds' code tips `3bdaff90f` and `583572e92` and their logs are in git history). Later commits change only `judge/` and `docs/`. The Lead's Windows cargo run of `160011cc2` (run 47743834626, 78/78, 16/16 `expectTests`) does NOT cover this tip: both fix rounds add Windows-relevant tests and the Lead re-runs Windows on the new tip. `request-cargo.json` now names packages `loom-engine` and `loom-pty` (the shared predicates live in `loom-pty`).

Fix round 2 (CR bfbff779): `loom-pty` already refused a NUL, an empty env name and an `=` past a name's first character in `SpawnSpec::validate` (the whole spawn failed closed). Round 1 duplicated that rule with a different predicate. The one predicate is now `loom_pty::is_representable_env_entry` / `is_representable_arg`, used by `validate` and by `loom-engine`; dropped `sessionEnv` keys are logged only up to their first `=` or NUL; on Windows a `sessionEnv` entry removes every case variant of its name before it is set.

| Log | Tip | Result |
| --- | --- | --- |
| `fmt-red-1.txt` | `f60628ab1` | RED: rustfmt layout diffs in the first tip (kept as history); fixed by hand in the next commit |
| `fmt-final.txt` | `fb0d9cf98` | `cargo fmt --all -- --check` EXIT 0 (tips `03a4293bf` and `1d7af4a30` were each RED on a layout diff, fixed in the next commit; those logs were not kept) |
| `clippy-final.txt` | `fb0d9cf98` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT 0 |
| `unit-final.txt` | `fb0d9cf98` | `cargo test -p loom-engine --locked`: 96 passed, 0 failed |
| `test-final.txt` | `fb0d9cf98` | `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast` (the command is echoed on the log's `COMMAND:` line): 35 `test result: ok` lines, none with a failure or an ignored test |
| `xtask-final.txt` | `fb0d9cf98` | `cargo --locked xtask ci` EXIT 0 (the box tree gets a `git init` and `git add -A` first: xtask lists files through git) |
| `mutants-final.txt` | `fb0d9cf98` | `mutants.json`: 72 mutants, each KILLED by a failing assertion, with a green control of the unmutated tree first per test module |
| `mutants-pending-ids-final.txt` | `08f75594c` | History: the earlier run of the provisional-id registry (`x17` to `x22` are now m5933 to m5938; the registry file is gone, `mutants.json` holds all of it). Its tree is not this tip's; `mutants-final.txt` is the evidence for the current one |

Merge of local `rust-port` (`eac6ccea0`, adds `crates/loom-session`; clean, no lock conflict) is commit `e8e1ad62c8ae4a11a024bfbd2a2ca963ba5e82c4`'s tree: `merged-fmt.txt`, `merged-clippy.txt`, `merged-test.txt` (37 `test result: ok` lines, none failing or ignored) and `merged-xtask.txt` all EXIT 0 at that commit. The merge changed no `loom-engine` or `loom-pty` code, so the mutant logs above still stand for their crates.

## Mutants

Run by `judge/runs/cc7649ae/mutate.mjs` (an `old` that does not occur exactly once is a BAD-SPEC, nothing run). m5870 is the only one outside `loom-engine`: it removes `Run` from `SessionRole::is_loom_driven` in `loom-contract`, and the engine's role table kills it. Ids granted: m5870 to m5885, m5898 to m5901, m5917 to m5954, m5964 to m5971 (round 2), m5981 to m5986 (round 3). Unused granted ids: none. Mutants whose `file` is in `loom-pty` (m5950, m5951, m5964, m5967) run against `loom-engine`'s `env::tests` (the crate that depends on the predicate), not `loom-pty`'s own `spec::tests`.

| Id | Branch | Killed by (first test) |
| --- | --- | --- |
| m5870 | human-prompt set skips `run` | `disallow::tests` |
| m5871 | human-prompt set reaches the manager | `disallow::tests` |
| m5872, m5873 | task-tracking set skips the auditor / reaches the worker | `disallow::tests` |
| m5874, m5875 | scheduling set reaches the platform lead / skips the manager | `disallow::tests` |
| m5876 | worker-only set reaches `setup` | `disallow::tests` |
| m5877, m5878 | Anthropic scrub case-sensitive / forgets the Bedrock token | `env::tests` |
| m5879 | the hatches open for `true` | `env::tests` |
| m5880 | OpenAI scrub takes the whole `CODEX_` prefix | `env::tests` |
| m5881 | `LOOM_PROJECT_WORK_DIR` reaches the session | `env::tests` |
| m5882 | Windows `CLAUDE_CONFIG_DIR` match case-sensitive | `env::tests` |
| m5883 | a session env entry no longer wins | `env::tests` |
| m5884 | `--strict-mcp-config` dropped | `argv::tests` |
| m5885 | the boot mode ignores the target | `boot_mode::tests` |
| m5898 | the no-proxy dedupe is case-sensitive | `env::tests` |
| m5899, m5900 | an empty `-n` name / an empty `--model` is emitted | `argv::tests` |
| m5901 | the preflight counts bytes | `cmdline::tests` |
| m5917 to m5921 | `CLAUDECODE`, the `CLAUDE_CODE_` prefix, `LOOM_MCP_TOKEN`, `LOOM_CODEX_PROVIDER_KEY`, the boot-only names each reach the session | `env::tests` |
| m5922 | the OpenAI pass mode scrubs | `env::tests` |
| m5923 | the POSIX config-dir match is case-insensitive | `env::tests` |
| m5924 to m5926 | the system prompt, fork and fork-session-id flags dropped | `argv::tests` |
| m5927 | the preflight refuses at the limit | `cmdline::tests` |
| m5928 | `default` mapped to `acceptEdits` | `modes::tests` |
| m5929 | the resume target does not win | `boot_mode::tests` |
| m5930 | a negative cycle count does not wrap | `boot_mode::tests` |
| m5931, m5932 | the lowercase `no_proxy` not written / other variants kept | `env::tests` |
| m5933 | `GIT_TERMINAL_PROMPT` unset (was `x17`) | `env::tests` |
| m5934 to m5936 | `-n`, `--model` dropped, an empty tool list emits a bare flag (were `x18` to `x20`) | `argv::tests` |
| m5937 | an empty resume id emitted (was `x21`) | `argv::tests` |
| m5938 | the mode flag ignores the mode (was `x22`) | `argv::tests` |
| m5939 to m5942 | an empty fork source is a fork, a fork does not name its source, an empty fork session id emitted, a file MCP config is not its path | `argv::tests` |
| m5943, m5944 | a passed Anthropic / OpenAI var is not named | `env::tests` |
| m5945, m5946 | `GIT_PAGER` / `PAGER` not set | `env::tests` |
| m5947, m5948 | no-proxy hosts not split on commas / uppercase `NO_PROXY` not written | `env::tests` |
| m5949 | zero cycles derive a target (`cycles >= 0.0`) | `boot_mode::tests` |
| m5950 | the shared env predicate lets a name hold `=` past its first character (fix 1; re-specced in round 2 onto `loom-pty`) | `env::tests::a_session_env_name_with_an_equals_sign_is_dropped_and_named_so_it_cannot_smuggle_the_config_dir` |
| m5951 | the shared env predicate lets a NUL value through (fix 1; re-specced) | `env::tests::a_nul_in_a_session_env_name_or_value_drops_the_entry_and_names_it` |
| m5952 | the Windows daemon-only scrub is case-sensitive (fix 2) | `env::tests::on_windows_every_case_variant_of_a_daemon_only_var_is_scrubbed_and_named` |
| m5953 | a NUL argument is not refused (fix 3) | `cmdline::tests::an_argument_with_a_nul_is_refused_with_its_index_and_a_later_clean_one_is_not` |
| m5954 | a scrubbed daemon-only var is not named | `env::tests` |
| m5964 | the shared env predicate lets a NUL name through | `env::tests` |
| m5965 | a dropped session entry is not named | `env::tests` |
| m5966 | a dropped key is named with its value-shaped tail | `env::tests::a_dropped_keys_value_shaped_tail_never_reaches_any_note` |
| m5967 | the shared env predicate lets an empty name through | `env::tests` |
| m5968 | a Windows session entry leaves the inherited case variants | `env::tests::on_windows_a_session_entry_replaces_every_case_variant_of_an_inherited_name` |
| m5969 | a NUL in the program path is not refused | `cmdline::tests::a_nul_in_the_program_path_is_refused` |
| m5970 | an empty dropped name is logged blank | `env::tests` |
| m5971 | a leading-`=` session key is kept | `env::tests::an_empty_exactly_equals_or_leading_equals_session_name_is_dropped_and_named` |
| m5981 | a Windows session `no_proxy` removes the inherited variants (no exemption) | `env::tests::on_windows_a_session_no_proxy_of_another_case_unions_with_the_inherited_one` |
| m5982 | the Windows real-home drop is case-sensitive | `env::tests::a_session_env_real_home_opt_in_is_dropped_by_name_on_every_case_variant_on_windows_and_exactly_on_posix` |
| m5983 | a session real-home opt-in reaches the child | same test |
| m5984 | a dropped real-home opt-in is not named | same test |
| m5985 | the first of two session case variants wins | `env::tests::on_windows_two_case_variants_inside_session_env_keep_the_last_one` |
| m5986 | `is_representable_arg` accepts a NUL (run against `loom-pty`'s `spec::tests`) | `spec::tests` |

## What these checks do not cover

- Not mutated: the flag ORDER of the four optional flags relative to each other beyond what the full-order test pins (`argv::tests::a_fully_loaded_spawn_orders_every_flag`), `LOOM_WORKTREE` and the Python vars, the claude-config-dir key list in the notes, the `MCP_TOKEN` exact name versus a prefix, the unreachable-in-practice `Other(_)` stored-mode arms, the `saturating_sub` in `CommandLineTooLong::over` (its test `the_overshoot_never_underflows` was not shown red: no id was left), the POSIX arm of the daemon-only scrub (`on_posix_only_the_exact_case_of_a_daemon_only_var_is_scrubbed`), the `an_ordinary_session_env_entry_is_not_named_as_dropped` over-drop guard, and `one_cycle_boots_directly_at_plan_and_a_negative_count_keeps_the_configured_mode` (the boot-mode mutants m5885, m5929, m5930, m5949 exercise the same code).
- Not checked against TS: the f64 text of a number in the inline MCP config. `serde_json` prints an `f64` holding 42 as `42.0`; JavaScript prints `42`. The argv test pins an integer input only (spawn path, `fcd0fa07`).
- The spawn-time vars this crate scrubs and the SPAWN PATH must re-set after the `sessionEnv` merge, overwriting a `sessionEnv` value as TS does, are NOT done here (card `fcd0fa07`; cites re-checked in this repo's own TS copy, `packages/daemon/src/pty/host.ts`): `LOOM_DAEMON_HOME` (`daemonHomeEnv()` at 9943, codex 7848), `LOOM_PROJECT_WORK_DIR` (9944-9949, codex 7849-7854, only with a `projectId`), `LOOM_CODEX_PROVIDER_KEY` (`applyCodexProvider`, 7790) and node-pty's POSIX `TERM` / `PWD` (`unixTerminal.js` 62-64, not in this repo's tree and not re-read). Until then a `sessionEnv` entry of one of those names reaches the child.
- The inherited daemon env is not checked for `=` or NUL: the OS cannot hand a name with either (a Windows name that starts with `=`, such as `=C:`, is a real hidden variable and passes; `std` also accepts a leading-`=` name on POSIX, harmless). `validate` accepts a leading `=` for that reason; `build_spawn_env` drops one from `sessionEnv` anyway.
- `loom_pty::spec::tests::the_arg_and_env_entry_predicates_accept_and_refuse_in_isolation` (renamed in round 3: it tests the two predicates alone, not `validate`) is run red only by m5986 on `is_representable_arg`; the env-entry predicate's arms are killed through `loom-engine`'s `env::tests` (m5950, m5951, m5964, m5967), not through `spec::tests`. The Windows leg of every test above is the Lead's.
- The spawn path's own re-sets (`LOOM_DAEMON_HOME` etc.) must also remove every Windows case variant of their name before setting it: named in the cutover-notes `fcd0fa07` row, not done here.
- No test reads a real `claude`; the real-spawn checks are the spawn path's (`fcd0fa07`). The 32,766 ceiling itself was measured by TS card `abcf0eba` against a real node-pty spawn and is not re-measured here: a Rust ConPTY spawn at exactly 32,766 and 32,767 units is a check for the spawn path. `loom_pty::windows_command_line` wraps an argument that is a single space or already enclosed in quotes and holds a space; TS does not (cutover-notes row), so the Rust line is 2 units longer for each.
- `build_spawn_env` is not checked against the real process env of a spawned child.
- The B1 families (`judge/traceability`) are cited, not edited (the mapping lane owns the TSVs): `spawn-command-line-preflight.mjs` (`b1-tests.tsv`, `not yet`; target: `cmdline::tests`), `claude-config-dir-sessionenv-spawn-scrub.mjs` (`reasoned`, card ec1fe86d; the scrub is `env::tests`), `pty-mode-*` (`not yet`, footer and timer behaviour, card e04dc5a8; only `boot-mode-direct.mjs` is pure and is `boot_mode::tests`), `spawn-env*.mjs`, `disallow-*.mjs`, `spawn-args.mjs`.
- Deleted test: `disallow::tests::a_call_returns_a_fresh_list` (a `Vec` return value cannot alias a previous call, so it could not fail).
