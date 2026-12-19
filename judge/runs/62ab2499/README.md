# Card 62ab2499 (P8-5 3c-3b-2): the claude spawn prepare closure

Scope and verdicts: `docs/decisions/62ab2499-claude-spawn-prepare.md`; cutover notes: `docs/cutover-notes.md`, "the claude spawn prepare closure". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed. This Windows host ran no cargo. The Windows leg is the Lead's (`request-cargo-1.json`, `request-cargo-2.json`). The box tree is CRLF (git archive applies the owner's autocrlf), so a mutant `old` text must be a single line.

Code commits, in order: `f664e7dd2` (store read, canonical root), `d92ec0859` (the closure, `world`, tests), `e16d39187` (the `loom-contract` test feature for `loom`), `512a1874c` (env test, mutant spec), `693dc694b` (assertion fixes, record, notes), `a2c82ad04` (rustfmt), **`a09ce2752` (the CODE TIP: the last commit that changes a file under `crates/`)**. Commits after it add the logs, this file and the request files only.

## Fix round 1 (logs named `*-r2-*`; the round-1 evidence below is kept untouched)

Code commits: `0b722d441` (the fixes), `a6aa2ccbc` (rustfmt hunks from `fmt-r2-1.txt`), **`0af0bff41` (the CODE TIP of this round: the last commit that changes a file under `crates/`)**; commit `38b80db4a` adds the mutant spec, the logs and the request files only (its `crates/` tree is identical to `0af0bff41`'s, so the mutants leg ran on it because the spec had to be in the archive). Same `leg.sh` (a new leg `mutants2` reads `mutants-r2.json`).

| Log | Result |
| --- | --- |
| `fmt-r2-3.txt` | at `0af0bff41`: `cargo fmt --all -- --check` EXIT=0 |
| `clippy-r2-2.txt` | at `0af0bff41`: `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` EXIT=0 |
| `test-r2-2.txt` | at `0af0bff41`: `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast` EXIT=0, 3414 passed, 0 failed, 0 ignored |
| `xtask-r2-1.txt` | at `0af0bff41`: `cargo --locked xtask ci` EXIT=0 |
| `mutants-r2-2.txt` | at `38b80db4a`: m6509-m6516, every control green (`ran=1 failed=0`), 8 of 8 KILLED, each by a failing `assert!`/`assert_eq!` (table below) |
| `request-cargo-3.json`, `request-cargo-4.json` | the Windows + Linux requests for the changed and new tests: `loom` (16 `expectTests`, 2 filters) and `loom-engine` + `loom-pty` + `loom-store` + `loom` (10 `expectTests`, 8 filters). The Lead runs them (W2); this host ran no cargo. The two symlink tests stay unix-only and are not in the lists |
| `fmt-r2-1.txt`, `fmt-r2-2.txt`, `clippy-r2-1.txt`, `test-r2-1.txt`, `filtered-r2-1.txt`, `mutants-r2-1.txt` | SUPERSEDED, never cited as a pass. `fmt-r2-1` RED at `0b722d441` (rustfmt hunks, applied by hand in `a6aa2ccbc`); `fmt-r2-2` and `clippy-r2-1` GREEN at `a6aa2ccbc`; `test-r2-1` RED at `a6aa2ccbc`: ONE test (`a_secret_in_the_map_alone_forces_the_file_...`) dropped the `Run` (and with it the `Written` guard that removes the files) before it read the file, a test defect fixed in `0af0bff41`; `filtered-r2-1` GREEN at `0af0bff41` (69 `spawn::` tests); `mutants-r2-1` is a run on `0af0bff41`, whose archive had no `mutants-r2.json` yet (BAD run, nothing mutated) |

### Windows + Linux legs of the Lead (W2), on tip `80af902cd` (source tree `15ff38b2e62fe3c7eb1215035902a30332745db2`)

Collected with `node judge/ci/collect.mjs <dl> judge/runs/62ab2499/win-w2-<n> --tree 15ff38b2e62fe3c7eb1215035902a30332745db2`. `--tree` leaves completeness UNCHECKED (no request is planned from it), as each `SUMMARY.txt` says. Byte identity: all 16 collected log and provenance files hash identically (`git hash-object --no-filters`) to the downloaded originals; `SUMMARY.txt` is generated. Every job's source tip is `80af902cde445f7721990dc73f141d0405f6c785`.

| Folder | Request | GitHub run | Windows | Linux |
| --- | --- | --- | --- | --- |
| `win-w2-1` | `request-cargo-1.json` | 48100276978 | EXIT=0, 45 passed, 0 failed, 0 ignored | EXIT=0, 47 passed, 0 failed, 0 ignored |
| `win-w2-2` | `request-cargo-2.json` | 48100376079 | EXIT=0, 10 passed | EXIT=0, 10 passed |
| `win-w2-3` | `request-cargo-3.json` | 48100489718 | EXIT=0, 45 passed | EXIT=0, 47 passed |
| `win-w2-4` | `request-cargo-4.json` | 48100602457 | EXIT=0, 13 passed | EXIT=0, 13 passed |

The Lead reports every `expectTests` entry present (16/16, 10/10, 16/16, 10/10). The W1 runs (48089835909, RED in 3 `canonical_root` tests from the test defect fixed in this round, and 48089942976, tip `cb3bfdee6`) are SUPERSEDED and were not collected.

### What this round changed

1. `capability_bindings` is `CAPABILITY_BOUND_SKILLS` (was `&[]`): `loom-shadcn` reaches a session only when `shadcn` is granted AND the cwd is a worktree (31f997e7).
2. The secret-to-file decision comes from the map (`loom_engine::mcp_config_has_secret`: any non-empty string in any server's `env` or `headers`), ORed with the token; the `capability_secrets` field is gone.
3. The Obsidian skills flag is pinned: the session's own `sessionEnv` `"1"` delivers the fragment; the daemon's `"1"` with no `sessionEnv` does not; a `sessionEnv` `"0"` over the daemon's `"1"` does not.
4. The three red Windows `canonical_root` tests expected a realpath where the reference returns the pointer's own resolved text; they now expect that, and a unix test pins an alias-spelled pointer answered as written. The `gitdir:` parse now matches `/^gitdir:\s*(.+?)\s*$/m`, `\s` crossing line breaks included.
5. `SpawnSpec` has a manual `Debug` that prints environment NAMES only; its arguments print as they are (a secret never rides argv: it goes in the `0600` file, and the only inline form is a map with no secret in it).
6. `SpawnWorld.role` is the role it was read for and the closure refuses a mismatch; `read_spawn_world` reads in ONE store closure (`Store::spawn_world_rows`).
7. 015fdb23: `loom-skills` has no cwd scan, so the closure carries `claimed_names` / `claimed_fingerprints` on the report and the scan is deferred to 6f09b933 (`docs/cutover-notes.md`); the `[pty] spawn` log line is 6f09b933's too.
8. The `PrepareOutcome` contract and the two 3c-4b obligations (file ownership only from `Ok(Started)`; the world read with the same role) are recorded; so are D6 (a missing claude executable refuses before the trust write), the reworded "no token or file content" rule and the 8.3 / alias caveat beside 17237fba.

### Mutants (ids m6509-m6516, all 8 used; none returned)

| Id | Mutant | Killed by |
| --- | --- | --- |
| m6509 | the capability-binding table is empty again | `skills::a_capability_bound_skill_reaches_only_a_granted_session_in_its_own_worktree` (skills.rs:51) |
| m6510 | the secret sweep reads `env` only, never `headers` | `settings::tests::a_secret_is_any_non_empty_string_in_a_servers_env_or_headers_block` (settings/tests.rs:416) |
| m6511 | the Obsidian skills flag is read from the daemon's environment | `skills::the_obsidian_fragment_follows_the_sessions_own_env_and_never_the_daemons` (skills.rs:77) |
| m6512 | the whitespace after `gitdir:` stops at a line break | `canonical_root::tests::the_gitdir_line_is_found_on_any_line_and_trimmed` (tests.rs:123) |
| m6513 | a world read for another role is accepted | `a_world_read_for_another_role_is_refused_before_anything_is_written` (tests.rs:381) |
| m6514 | the claimed skill names are dropped | `the_skills_the_session_claims_are_carried_for_the_permission_scan` (tests.rs:398) |
| m6515 | `SpawnSpec`'s `Debug` prints the environment values | `spec::tests::debug_prints_the_environment_names_and_never_a_value` (spec.rs:171) |
| m6516 | the pointer-derived main checkout is canonicalized | `canonical_root::tests::a_pointer_written_with_an_alias_spelling_is_answered_as_written` (tests.rs:149) |

### What this round's checks do not cover

- **Obsidian "read a constant":** no separate mutant (ids ran out). A constant `true` fails the two `false` cases and a constant `false` fails the `true` case, so the three-case table kills both by construction; only the daemon-environment read (m6511) was actually run.
- **m6510 was run on the engine's unit test**, where the control is `ran=1`. The closure's header-only test (`a_secret_in_the_map_alone_forces_the_file_whether_it_is_an_env_value_or_a_header`) was not run under that mutant; it is covered by the same logic but unproven by a kill.
- **The scan itself (015fdb23)** does not exist in Rust yet; only the claimed names and fingerprints it needs are carried and tested.
- **A store error from `read_spawn_world`** refusing the spawn is the caller's (3c-4b) and is recorded, not tested here.
- **Windows:** nothing ran on Windows from this branch; the alias test is unix-only. The three canonical-root tests that went red on a hosted runner (8.3 temp spelling) are changed to the pointer's own spelling and are in `request-cargo-3.json`.
- **Privacy and EOL:** the EOL guard (`node packages/daemon/test/working-tree-eol-guard.mjs --fix`, output to a scratch path outside the repo) rewrote the new log, request and spec files to the tree's policy and then reported ALL PASS; no `crates/` blob changed.

## Round 1: legs at the code tip `a09ce2752`

| Log | Result |
| --- | --- |
| `fmt-3.txt` | `cargo fmt --all -- --check` EXIT=0 |
| `clippy-2.txt` | `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` EXIT=0 |
| `test-2.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast` EXIT=0, 3406 `ok`, 0 failed, 0 ignored. The new tests print `ok` there: 9 `spawn::canonical_root::tests::`, the `spawn::prepare::tests::` set including `deny::a_settings_directory_that_is_a_symlink_is_denied_under_its_real_path_too` (unix-only, so it ran on this Linux leg), 6 `session_cwds::tests::`, and the 4 `spawn_world` integration tests |
| `xtask-2.txt` | `cargo --locked xtask ci` EXIT=0 |
| `mutants-3.txt` | m6482-m6493 and m6506-m6508: every control green, 15 of 15 KILLED, each by a failing `assert!`/`assert_eq!` (below) |
| `request-cargo-1.json`, `request-cargo-2.json` | Windows + Linux requests for the Lead: `loom` (the closure and the canonical root, 2 filters, 16 `expectTests`) and `loom-store` + `loom` (the store read and the `spawn_world` integration test, 5 filters, 10 `expectTests`). The unix-only symlink test is deliberately not in the expected list |

## Superseded and red logs (kept, never cited as a pass)

| Log | What it was |
| --- | --- |
| `check-1.txt` | `cargo check --workspace --all-targets --locked` EXIT=0 at `d92ec0859`: the first compile, clean |
| `filtered-1.txt` | RED at `d92ec0859`: `loom_contract::test_support` is behind a feature the `loom` tests had not turned on (`e16d39187` adds it) |
| `filtered-2.txt` | RED at `e16d39187`: one test, `the_preflight_flag_is_read_from_the_built_env_not_the_daemons_own`, had a wrong premise (the built env INHERITS the daemon's `LOOM_OBSIDIAN_AUTOSTART`, as the reference's `env.LOOM_OBSIDIAN_AUTOSTART` does); the test was rewritten, not weakened away (decision 4 of the record) |
| `filtered-3.txt`, `world-1.txt` | GREEN at `512a1874c`: the lib filters, then the integration test the lib filters could not reach (libtest filters by test name, not by binary) |
| `fmt-1.txt` | RED at `693dc694b`: 10 rustfmt hunks in the new files, applied by hand from the log (`a2c82ad04`); `fmt-2.txt` is GREEN at that commit |
| `clippy-1.txt`, `test-1.txt`, `xtask-1.txt` | GREEN at `a2c82ad04`, superseded by the `a09ce2752` set after one more test edit |
| `mutants-1.txt` | at `512a1874c`: 14 KILLED and m6482 BAD-SPEC (its multi-line `old` never matched the CRLF box tree); m6484 and m6488 were killed there by an `expect`/`unwrap` panic, not an assertion, so the tests were changed and the legs rerun |
| `mutants-2.txt` | at `a2c82ad04`: 15 of 15 KILLED, but m6482 by a `panic!` in a `let ... else`; the test was changed to an `assert!` and the whole table rerun at the code tip |

## Mutants (ids m6482-m6493 and m6506-m6508, all 15 used; none returned)

Each row: the mutant, then the failing assertion in `mutants-3.txt`.

| Id | Mutant | Killed by |
| --- | --- | --- |
| m6482 | a refused trust write no longer refuses the spawn | `a_corrupt_engine_config_is_refused_once_after_one_pause_and_left_untouched` (tests.rs:223) |
| m6483 | the trust pause is 1 ms over its bound | `the_retry_pause_is_the_entropy_mapped_onto_150_to_400_milliseconds` (:244) |
| m6484 | the lock degrade is never reported | `a_lock_that_cannot_be_taken_is_reported_as_data_and_the_spawn_still_goes` (:270) |
| m6485 | missing hook assets no longer refuse | `missing_hook_assets_refuse_once_and_leave_no_settings_file` (:291) |
| m6486 | the invalid-hooks refusal logs the error context (which names a path and, in the test, a token) | `a_shape_failure_is_logged_without_the_context_that_names_the_file` (:415) |
| m6487 | the settings file is not tracked for removal | `a_failing_mcp_config_write_removes_the_settings_file_already_written` (:316) |
| m6488 | a skills failure refuses the spawn | `a_skills_failure_is_logged_without_a_path_reported_as_data_and_never_stops_the_spawn` (env.rs:122) |
| m6489 | the preflight script is set for any autostart value | `with_autostart_off_or_not_exactly_one_there_is_no_preflight_script` (env.rs:36) |
| m6490 | an empty preflight value is kept as an override | `an_empty_preflight_is_replaced_and_a_deliberate_one_wins` (env.rs:46) |
| m6491 | deny (a): other projects' transcript rules dropped | `deny::a_worker_is_denied_every_other_projects_transcripts_and_the_reserved_homes_are_among_them` (deny.rs:31) |
| m6492 | deny (b): the platform home paths dropped | `deny::a_rebound_platform_home_is_denied_at_its_own_root_for_a_role_that_is_not_exempt` (deny.rs:68) |
| m6493 | a submodule answers its private git dir, not its toplevel | `canonical_root::tests::a_submodule_answers_its_own_toplevel_not_its_private_git_dir` (:67) |
| m6506 | the store read lists archived sessions | `session_cwds::tests::an_archived_session_does_not_count` |
| m6507 | the store read lists proven-dead sessions | `session_cwds::tests::a_proven_dead_session_does_not_count` |
| m6508 | deny (c): the settings directory's realpath is not resolved per spawn | `deny::a_settings_directory_that_is_a_symlink_is_denied_under_its_real_path_too` (deny.rs:96) |

## What the checks do not cover

- **A reorder-only version of m6487** (write first, track second) is not distinguishable by any test over this API: every failing step leaves no file of its own, so only a write that dies midway after creating its target would show it. m6487 is the "never tracked" form.
- **Windows:** nothing ran on Windows from this branch. The per-spawn realpath test uses a symlink, so it is unix-only and the Windows leg does not cover a junction alias; the `0600` modes and a held-open file are not exercised there.
- **A real claude** never ran: the settings file is checked by the writer's own shape validation and by the tests' reads of it, not by the CLI.
- **The world reader** (`spawn_world.rs`) is covered by tests but has no mutant of its own beyond the store read's two filters (m6506, m6507).
- **The skills failure** is produced by a regular file where the `.claude` directory must go; other `InjectError` shapes (`Undelivered`) are not produced by a test.
- **A `Prepare` panic** sends no outcome; no test drives a panicking closure (the registry's own tests cover `start_with`'s handling of a panicking prepare).
- **Privacy grep** over the new tracked files and logs for the owner's profile name, an email-provider word, the Windows profile path, the box home, the laptop subnet and ssh's known-hosts warning: no hit in any log or record. The one hit of the generic `/home/` pattern is the fake path `/secret/home/.claude.json` inside `a_trust_error_names_its_kind_and_never_its_path`, a literal in a test.
- **The EOL guard** (`node packages/daemon/test/working-tree-eol-guard.mjs --fix`, output to a scratch path outside the repo) rewrote 22 new files from bare LF to the tree's policy and then reported ALL PASS.
