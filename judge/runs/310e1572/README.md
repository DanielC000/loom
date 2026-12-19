# 310e1572 (P8-5 3c-4b-2b-1B): the claude binary, its version, the hook assets and the sources of a start

Scope and verdicts: `docs/decisions/310e1572-claude-binary-version-and-sources.md`; cutover notes: `docs/cutover-notes.md`, "The claude binary, version and hook assets". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed and are the full logs. This Windows host ran only a RAM-gated `cargo check -j 2 -p loom --all-targets` (EXIT 0, scratch output, not committed; `Cargo.lock` unchanged, `git diff --stat -- Cargo.lock` empty). The Windows leg is the Lead's: `request-cargo-1.json` (4 filters, 16 `expectTests` with full paths, `expectOses: ["windows"]`, accepted by `judge/ci/request.mjs`'s `validateRequest`).

## Legs

| Log | Result |
|---|---|
| `fmt-1.txt` | EXIT=1: four rustfmt hunks (width 140; applied by hand); kept as the first red |
| `fmt-2.txt`, `fmt-3.txt` | EXIT=0 |
| `clippy-1.txt` | EXIT=101: `if_same_then_else` in `claude_bin.rs` (two `vec![""]` branches); fixed by folding them |
| `clippy-2.txt`, `clippy-3.txt` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` |
| `test-1.txt` | ABORTED, not a pass: the leg hung and I killed the one test binary by its pid. Two causes, both in new tests: a `PATHEXT` suffix compared in the wrong case (`windows_tries_the_pathext_entries...` FAILED), and `sources::tests::resolve_composes...` waiting forever in `Store::close` because the `SpawnSources` it held kept a store clone alive |
| `test-2.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3564 passed, 0 failed |
| `test-3.txt` | the same command at the final tip |
| `filtered-1.txt`, `filtered-2.txt` | the new tests alone (EXIT=0) |
| `xtask-1.txt` | `cargo --locked xtask ci` |
| `mutants-1.txt` | m6583-m6588 KILLED; m6589 CONTROL-FAILED: the `--lib` run builds no example, so the fixture binary was missing (POSIX fixtures became scripts after it); kept as run |
| `mutants-2.txt` | all of m6583-m6590 and m6620-m6622 KILLED by an assertion, each with a control of the unmutated tree (ran=1 failed=0) |

## Mutants (`mutants.json`; `cc7649ae/mutate.mjs`; Linux box)

| Id | Mutation | Killed by |
|---|---|---|
| m6583 | PATH directories searched in reverse | `spawn::claude_bin::tests::the_first_path_directory_with_the_name_wins` |
| m6584 | PATHEXT entries tried in reverse | `windows_tries_the_pathext_entries_in_order_and_defaults_them` |
| m6585 | a name with an extension still gets the suffixes | `windows_leaves_a_name_that_has_an_extension_alone` |
| m6586 | the rooted-name test is the host's `Path::is_absolute` | `a_rooted_windows_name_is_absolute_and_a_drive_relative_one_is_not` |
| m6587 | a separator-bearing name returned unresolved | `a_name_with_a_separator_resolves_against_the_working_directory_with_dots_folded` |
| m6588 | the last version match instead of the first | `spawn::claude_version::tests::the_first_version_in_the_text_is_taken` |
| m6589 | a failed probe caches the pinned fallback | `a_failed_probe_caches_nothing_warns_without_a_path_and_a_later_prewarm_retries` |
| m6590 | the probe timeout neither kills nor reaps | `a_hanging_probe_is_killed_and_reaped_when_the_timeout_expires` |
| m6620 | `env.remove(name)` on a decrypt error | `spawn::start_env::tests::a_corrupt_newest_rotation_leaves_the_older_value_delivered` |
| m6621 | drop only `.filter(\|id\| !id.is_empty())` | `a_project_less_start_reads_no_credentials_even_for_an_empty_project_id` |
| m6622 | the dropped-key warn line formats with Display | `a_newline_in_a_dropped_session_env_key_cannot_forge_a_log_line` |

m6584, m6585 and m6586 are the Windows-flavoured mutants: their tests pass the platform in (`EnvPlatform::Windows`), so the box kills them on Linux; the real-Windows tests that also cover them are `windows_picks_the_exe_of_a_real_exe_and_cmd_pair_unless_pathext_says_otherwise` (m6584, m6585) and `windows_returns_a_rooted_name_without_a_drive_unchanged` (m6586). They have NOT been run as Windows mutant snapshots (the Lead's).

## Not covered

- Nothing ran on Windows from this seat beyond `cargo check`: the real `.exe`/`.cmd` pair, `PATH`/`Path` folding, the rooted `\x` name, the real `.exe` hang fixture (killed and reaped) and the `.cmd` probe are in the request for the Lead's run.
- The carry-over (1) change to the engine's `dropped_invalid_session_env` note (`env_warnings.rs`) has a test (`a_newline_in_a_dropped_session_env_key_stays_inside_its_one_line`) but no mutant: the card's mutant ids are used up.
- The real claude binary is never run; the boot-time prewarm call is not wired (deferred to `5e4b0230`).
- (Round 1 only; superseded by round 2 below.) A timed-out probe of a `.cmd` kills the `cmd.exe` wrapper, not necessarily what it started.

## Round 2 (the code round: CR e4d30f23, RPR c0ab5b25)

Merged rust-port `fe21c9175` first (no conflict). The crates changed: the probe kills its tree on Windows, Windows `PATH` candidates are joined as `path.win32.join` does, the found candidate is resolved, an oversized stdout ends the probe at once, `prewarm` takes a source label, `SpawnSources::prewarm_version` is new. Records: `docs/decisions/310e1572-claude-binary-version-and-sources.md` (8ddd12c6 is now UPDATE; deviations 10-15).

`win-w1-1/` (run 48186418618) and `win-w1-ws/` (run 48186510416) are the Lead's EARLY Windows runs on merge object `6ed444ecc` (tree `a4d9459d4a84cf9c92f52987d1477ae174e09c87`: rust-port `fe21c9175` + `552a75c4c`). They are PRE-FIX evidence: superseded by the round-2 requests below, kept. `request-cargo-2.json` and `request-cargo-3.json` are the Windows requests for the new tip (both accepted by `validateRequest`).

| Log | Result |
|---|---|
| `fmt-4.txt` | EXIT=1: four rustfmt hunks in the new code (applied by hand); the first red of the round |
| `fmt-5.txt` | EXIT=0 |
| `clippy-4.txt` | EXIT=0 |
| `filtered-3.txt` | the new and touched tests alone, 46 passed |
| `test-4.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3604 passed, 0 failed |
| `mutants-3.txt` | m6642, m6643, m6644 KILLED by an assertion, each with a control (`mutants-r2.json`, leg `mutants2`) |
| `xtask-2.txt` | `cargo --locked xtask ci` |

`mutants.json` (round 1) no longer applies to the round-2 tree (m6589's `old` text changed): its evidence is `mutants-2.txt` at the round-1 tip.

| Id | Mutation | Killed by |
|---|---|---|
| m6641 | the tree kill dropped (Windows only) | `spawn::claude_version::tests::a_timed_out_cmd_probe_takes_down_the_process_it_started` (the Lead's snapshot; not run on the box) |
| m6642 | the Windows candidate built with `Path::join` again | `windows_candidates_are_joined_as_path_win32_join_does` |
| m6643 | the Windows `PATH` separator is `:` | `windows_path_entries_split_at_semicolons_in_order_and_keep_their_drive_colons` |
| m6644 | the output cap no longer ends the probe early | `a_probe_that_floods_stdout_is_cut_at_once_killed_and_caches_nothing` (the mutant stalls to the 20 s limit and the log says "in time") |

m6642's kill on the box is by the separator (the `d` row: `Path::join` gives `d/claude.EXE`, Node gives `d\claude.EXE`), not by the drive row: the drive-relative `C:claude.EXE` form of `Path::join` is Windows-only, so that row is covered by the Windows run.

## Round 3 (Windows on tip `3709310675`, source tree `bd0fe77c714772380b59b5ef57d85c369720ea4a`)

Collected byte-identical by `judge/ci/collect.mjs`, no hand edits:

| Dir | Run | Result |
|---|---|---|
| `win-w2-3/` | 48192051918 | windows EXIT=0 (21 passed) and linux EXIT=0 (19 passed), all 12 `expectTests` ok; the unmutated control of m6641 |
| `win-m6641/` | 48192228107, mutant commit `7994f4140`, `--tree c41847f6ed419c18f5cf724247c16dc0d22b8598` (that commit's tree, which differs from `bd0fe77c7` in `claude_version.rs` only, one line) | windows EXIT=101, `a_timed_out_cmd_probe_takes_down_the_process_it_started` FAILED: m6641 KILLED |
| `win-w2-2/` | 48191961122 | PRE-FIX, superseded, kept: windows EXIT=101 (16 passed, 1 failed): `windows_returns_a_rooted_name_without_a_drive_unchanged` got `D:\no-such-dir\claude.exe` for `\no-such-dir\claude.exe`. This is the RED proof of the drive bug fixed in round 3 |
| `win-w2-ws/` | 48192141359 | PRE-FIX, superseded, kept: the whole workspace on Windows, EXIT=101 (3575 passed, 1 failed, the same test) |

### Final Windows verdicts (collected byte-identical by `judge/ci/collect.mjs`, no hand edits)

**A. Tip `c15609b57`, `--tree 9da9c693c4032b8bd6658cf3daa55253d29a4451`.** These are the FINAL Windows verdicts for `request-cargo-4.json` and `request-cargo-5.json` and for the rooted-name fix (`win-w2-2/` and `win-w2-ws/` above stay PRE-FIX, the red proof of the drive bug).

| Dir | Run | Result |
|---|---|---|
| `win-w3-4/` | 48197366554 | `request-cargo-4.json`: windows EXIT=0 (17 passed, all 13 `expectTests` ok); linux EXIT=0 (16 passed; the 2 Windows-only tests are not run there) |
| `win-w3-5/` | 48197445834 | `request-cargo-5.json`: windows EXIT=0 (21 passed, all 12 `expectTests` ok); linux EXIT=0 (19 passed; the 2 Windows-only tests are not run there) |
| `win-w3-ws/` | 48197528693 | the whole workspace on Windows: EXIT=0, 3608 passed, 0 failed, including `windows_returns_a_rooted_name_without_a_drive_unchanged` |

**B. The combined merge object `fb719725c`, `--tree e8dd5f3894a66e7e38cfd387ce5b88d28280fac4`** (8515e576's landing candidate `bbb795fe9` plus `c15609b57`). It is what lands after 8515e576: the crates of the landed tree must equal those of tree `e8dd5f3894a6`.

| Dir | Run | Result |
|---|---|---|
| `win-c-w3-4/` | 48199576467 | `request-cargo-4.json`: the same as A on both OSes (windows 17 passed, linux 16 passed, EXIT=0) |
| `win-c-w3-5/` | 48199656872 | `request-cargo-5.json`: the same as A on both OSes (windows 21 passed, linux 19 passed, EXIT=0) |
| `win-c-85/` | 48199814901 | 8515e576's `request-cargo-2.json`: windows and linux EXIT=0, 15 passed on each (15/15 `expectTests` ok) |
| `win-c-ws/` | 48199735198 | the whole workspace on Windows: EXIT=0, 3623 passed, 0 failed |

Box legs at the merged tip `d268ddf6a` (rust-port `c7565b8ac` merged in; all Linux): `fmt-6.txt` EXIT=0, `clippy-5.txt` EXIT=0, `test-5.txt` EXIT=0 (`LOOM_TEST_NO_SKIP=1`, 3636 passed, 0 failed), `xtask-3.txt` EXIT=0. `Cargo.lock` is unchanged against the base.

The fix: `resolve_claude_bin` keeps a hit that Node's `isAbsolute` accepts as it is and resolves only the others (a relative `PATH` entry's). The rooted-name test is `cfg(windows)`, so the box legs below do not run it; the Lead's Windows run of `request-cargo-4.json` (the `claude_bin` tests, 13 names) does; `request-cargo-5.json` carries the other 12 (`claude_version`, `sources`, `start_env`). Both name the post-merge tip's tests, and both pass `validateRequest`. No mutant ran this round beyond the Lead's m6641.

Not covered, round 2: nothing ran on Windows from this seat (the host was below the `cargo check` RAM floor); the tree kill, the real `.cmd` grandchild and the real-file Windows tests are for the Lead's requests. The tree kill does not reach a descendant that detaches from its parent.
