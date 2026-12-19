# e438e468: cmd.exe argv refusal for a `.cmd` claude spawn, and the profile `model` charset

Record: `docs/decisions/e438e468-cmd-exe-argv-refusal.md`. Source tip for every log below: `abc940629ca07d6eedaf201078b05d2864cdd651` (round 1; the round-2 logs, `*-2.txt`, name their own tip below). Commits after the source tip add only evidence under `judge/runs/e438e468/` and edits to the decision record, except the round-2 test, mutant and record changes listed below.

Box (judgebox, Linux) legs ran through `gated-run.mjs --remote judgebox` with `leg.sh`, each writing its own log here:

| Log | Leg | Result |
|---|---|---|
| `fmt-1.txt` | `cargo fmt --all -- --check` | EXIT 0 |
| `clippy-1.txt` | `cargo clippy --workspace --all-targets --locked -- -D warnings` | EXIT 0 |
| `filtered-1.txt` | `cargo test -p loom -p loom-engine -p loom-contract -p loom-gateway -p loom-mcp --locked`, filters `cmd_exe_scan spawn::prepare profile_routes setup_tools::tests::profiles profile::validate cmdline`, `LOOM_TEST_NO_SKIP=1` | EXIT 0: loom 41, loom-contract 17, loom-engine 31, loom-gateway 35, loom-mcp 18 passed |
| `mutants-1.txt` | `mutate.mjs mutants.json m7031..m7051` | EXIT 0, 21 of 21 KILLED by a failing test, each after a control run of the unmutated tree |

Mutants (`mutants.json`; ids m7031 to m7051 only). A kill needs a failing test; a build error or no tests run is not a kill.

| Id | Mutation | Kill |
|---|---|---|
| m7031 | the `.cmd`/`.bat` gate never matches | 5 tests fail |
| m7032 | the gate is case-sensitive | 1 |
| m7033, m7034, m7035 | no refusal of `"`, `%`, CR/LF | 4, 3, 1 |
| m7036 to m7042 | one of `& \| < > ^ ( )` removed from the outside-quotes set | 11, 2, 2, 2, 2, 2, 3 |
| m7043 | the quote state never toggles (a spaced path is over-refused) | 5 |
| m7044 | the program path is scanned too | 1 |
| m7045 | `!` is refused | 1 |
| m7046 | a boolean flag is named as a value flag | 1 |
| m7047 | the model charset admits a space and `&` | 1 |
| m7048 | the model length cap is dropped | 1 |
| m7049 | the model may start with punctuation | 2 |
| m7050 | the `model` field has no check | 1 |
| m7051 | `preflight_windows_command_line` never calls the scan; killed through the real caller (`spawn::prepare::tests::a_cmd_claude_with_a_cmd_exe_operator...`, not a pure-scan test) | 1 |

Windows: GitHub run 48940326577 (Windows and Linux cargo jobs) of snapshot `3fe04025c8883fa0003871f3c3dee128ac497dab` (snapshotTree `9cded225c4c6feb1977d1b85fdf8f0c0a0d8b1ff`, sourceTip `91e0e93684e444668f1182eea6ce9842975eea4e`, sourceTree `a8ed8ccefa036dfa510fee0acd5c48c1745d264e`), request `request-cargo-1.json` (`expectOses:["windows"]`, packages loom-engine, loom-contract, loom). Collected with `collect.mjs --snapshot 3fe04025c...` into `windows-cargo/`: `--request` refuses a request that carries `expectOses`, so the as-pushed request was read from the snapshot commit instead, which also verifies the tree, sourceTip/sourceTree and that the snapshot adds only `judge/ci/run-request.json`. `windows-cargo/SUMMARY.txt`: `complete=yes`, `coverage=PARTIAL` (the listed packages and filter only).

| Job | EXIT | Tests |
|---|---|---|
| windows-cargo | 0 | 41 passed, 0 failed, 0 ignored |
| linux-cargo | 0 | 40 passed, 0 failed, 0 ignored |

All nine `expectTests` show `... ok` in `windows-cargo.txt`: `cmd_exe_scan::tests::` `the_line_the_conpty_spawn_composes_is_the_line_that_is_scanned`, `the_hit_carries_no_argument_text_and_the_message_never_echoes_a_value`, `a_spaced_value_keeps_its_operators_inert_and_an_unspaced_one_does_not`, `a_pnpm_shaped_payload_is_refused_as_the_last_argument_and_passes_when_spaced`, `a_real_argv_with_a_hostile_model_is_refused_on_a_cmd_and_not_on_an_exe`, `the_nul_check_runs_before_the_cmd_exe_scan_and_the_scan_before_the_length_check`; `spawn::prepare::tests::` `a_cmd_claude_with_a_cmd_exe_operator_in_its_model_is_refused_by_name_and_removes_its_files`, `the_same_model_on_a_native_claude_exe_is_not_refused`; `profile::validate::tests::a_model_with_a_space_a_quote_a_shell_character_or_a_non_ascii_letter_is_refused`. The Windows-only test is absent from the Linux log (one test fewer there), as expected. Provenance records `fileSymlink`, `dirSymlink` and `junction` all `ok`; the `repo=` line in the provenance files is the public repo slug.

Round 2 (review fix round, source tip `59fd2d9db35add90110fbbeb028d80d3d3efe2db`, box logs `fmt-2`, `clippy-2`, `filtered-2`, `mutants-2`, all EXIT 0):
- `the_line_the_conpty_spawn_composes_is_the_line_that_is_scanned` is renamed `the_scan_reads_the_line_windows_command_line_composes` and no longer `#[cfg(windows)]` (it is pure; it never reaches `windows.rs` `create`, and the spawned line is this line only because `crates/loom-pty/src/windows.rs:276` calls the same `windows_command_line`). The Windows run above ran the OLD name, so that name appears in `windows-cargo/` and in `request-cargo-1.json`; no Windows re-run was made for the rename.
- New sweep `a_real_argv_for_every_role_and_spawn_shape_is_not_refused_on_a_cmd`: 9 roles x restricted/not x 4 resume shapes x 6 permission modes x a plain and a spaced `-n` name (864 argvs), built by the real `disallowed_tools_for_spawn` and `build_spawn_args`, none refused on a `.cmd`.
- m7056 (a `HUMAN_PROMPT_TOOLS` entry carries an unquoted `&`): KILLED by that sweep after a control run (`mutants-2.txt`).
- New test `a_stored_legacy_model_with_an_operator_blocks_an_unrelated_update_until_the_model_is_fixed` (setup `profile_update`).
- `filtered-2.txt` (filters `cmd_exe_scan`, `setup_tools::tests::profiles`): loom-engine 23 and loom-mcp 19 passed.

Not covered:
- The Windows run is a control on the unmutated tree only: no Windows mutant was run. No Windows judge session scenario was run on this tip.
- Residuals shared with TS and not fixed here: a `.cmd.` bin with a trailing dot or space is not matched by the `.cmd` gate (primary card `cba7fc91`); a `-n` name carrying a metacharacter fails closed at spawn (primary card `b8b9ab8b`); the 0x1A control character is unclassified.
- The REST PUT's re-validation of the merged stored row matches the TS behaviour by reading only; the setup path has a test.
- The Windows run covered only the filtered tests of three crates (`coverage=PARTIAL`); no Windows fmt, clippy or full workspace test was run.
- m7046 mutates the boolean-flag half of positional attribution. The variadic-later-value half is asserted by a test but has no mutant of its own.
- m7050 proves the field check matters in the contract validator. That the REST routes and the setup tools call `validate_profile` is asserted by their own tests (`profile_routes`, `setup_tools::tests::profiles`), which no mutant targets.
- No Rust Platform Lead profile tool exists, so that writer is untested here (named in the record).
- Real `ConPTY` spawn of a `.cmd` with a hostile argument was not run.

Disclosures: one shell write of test code into the repo was denied by the classifier and redone with Edit; `cargo fmt --all` was run as the formatter and rewrote only formatting in files this card touched.
