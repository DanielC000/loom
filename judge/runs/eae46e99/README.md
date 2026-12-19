# Card eae46e99: the current-plan kickoff injection (resolver and config), TS `70b6470b`

What ships and why: `docs/decisions/eae46e99-current-plan-kickoff.md` (verdicts, every `canonicalGit` hardening applied or not applicable) and the `Current-plan kickoff injection` section of `docs/cutover-notes.md` (deviations, and the obligations on the cards that add each delivery boundary).

Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on the test and mutant legs, so a skipped test would fail). Platform run: Linux (judgebox) only so far. The Windows runs are the three request files below, which the Lead pushes; until their logs exist every Windows-only test is UNRUN.

| Log | What it shows |
| --- | --- |
| `box-upload-r1.txt`, `box-fmt-clippy-r1.txt` | ABORTED, never cited: an upload into a scratch folder, then a fmt/clippy attempt that failed on ssh host-key verification (`EXIT=255`, my ssh options lacked `accept-new`). |
| `box-fmt-clippy-r2.txt` | `cargo fmt --check` RED (`FMT_EXIT=1`, rustfmt diffs in the new modules, fixed by hand from this log), then `cargo clippy -D warnings` on `-p loom -p loom-contract -p loom-pty -p loom-engine`: `CLIPPY_EXIT=0`. |
| `fmt-1.txt` | `cargo fmt --all -- --check`, EXIT=0 on `529e241fd`. |
| `test-1.txt` | `cargo test` of the four crates on `529e241fd`: RED, four failures: two of my tests (an inode reused by a remove-and-recreate; a fence assertion that counted the escaped copy) and two config-vector goldens (stale for the new key; fixed by regenerating `config_vectors.json` with `gen-config-vectors.mjs`, 3 new cases). |
| `test-2.txt` | The same on the fixed tip `595d6ac6b`: `EXIT-test=0`, 1410 tests ok, 0 failed, with `LOOM_TEST_NO_SKIP=1`. |
| `mutants-1.txt` | `mutants.json` m6760-m6767 on `fa7b8de04`, one targeted `cargo test` each, controls green: all 8 KILLED (the failing tests are in the log). |
| `fmt-2.txt` | `cargo fmt --all -- --check`, EXIT=0 on the final code tip `fd368de4f` (the later commit adds only this folder). |
| `box-cleanup-r1.txt` | Removal of my own first scratch folder on the box (nothing else). |
| `clippy-1.txt`, `xtask-1.txt` | `cargo clippy --workspace --all-targets -D warnings` and `cargo xtask ci` on the final tip. |

## Fix round 2 (review findings: canonicalGit hardening claims, pin-first consult, Windows run)

| Log | What it shows |
| --- | --- |
| `win-r1-cargo`, `win-r1-scn-rust`, `win-r1-scn-ts` | The Windows/Linux GitHub runs of round 1 (tip `d8062eee0`), collected: cargo Linux green, Windows RED (9 failed: 7 in `git init` setup, 2 short-name tests); rust scenario RED on both OSes (`session start failed 404`); ts scenario green. The record of what this round fixes. |
| `test-r2.txt` | `cargo test` of the four crates, `LOOM_TEST_NO_SKIP=1`, on `97e1e71dd` (the round-2 code tip; the later merge `711dd455c` brought in card `280bcb52`'s crate changes, on which these legs were NOT re-run, only a `cargo check -j 2 -p loom --tests` by the reviewer): `EXIT-test=0`, every new test ok, including the unix-only FIFO test. |
| `clippy-r2.txt`, `mutants-r2.txt` | `cargo clippy --workspace --all-targets -D warnings` and `mutants-r2.json` on `489432e21`: clean; m6786-m6793 all KILLED, each control green. |
| `fmt-r2.txt`, `xtask-r2.txt` | `cargo fmt --check` and `cargo xtask ci` on `18f6e7c76`: EXIT 0. |

The Windows `git init` failure is the `\\?\` verbatim path `TempDir` (via `canonicalize`) handed to git as `HOME` and `GIT_CONFIG_GLOBAL`: reproduced here with a verbatim global config path (`fatal: unknown error occurred while reading the configuration files`), and a plain path works; `hermetic_env` now strips the prefix. The 8.3 tests now probe each volume (temp dir first, then every drive root) for one that makes short names, and skip only when none does (`LOOM_TEST_NO_SKIP` still turns a skip into a failure). The rust-target scenario is split: `config-current-plan-file-is-set-validated-and-cleared-by-the-human` (P8-2, what the Rust target reaches) and `...-by-the-lead-and-refused-to-an-agent` (P8-7: needs session start and the `loom-platform` mount, which the Rust daemon lacks, so it is not requested on the rust target). `request-cargo-r2.json`, `request-scenarios-rust-r2.json` and `request-scenarios-ts-r2.json` are the Windows requests of this round; the round-1 requests are kept as history.

## Fix round 3 (a check-ignore that warned read as "not ignored"; the Windows r2 failures)

| Log | What it shows |
| --- | --- |
| `win-cargo-r2`, `win-scn-rust-r2`, `win-scn-ts-r2` | The round-2 hosted runs on `711dd455c`: both scenarios green on both OSes; cargo Linux green, Windows RED (6): the two pinned tests, the swap control, `git_decides_ignored_` and the two 8.3 tests. Cause of the first four: `TempDir` kept `canonicalize`'s `\\?\` prefix, so the test pin and root were verbatim while `trusted_toplevel` and `real_path` are plain; production was never wrong (a mismatch fails closed). The swap control is explained the same way by tracing the code (`open_and_read`'s root was verbatim while its second resolve is plain, so `strip_prefix` failed); that is UNCONFIRMED until the r3 Windows run. |
| `winhost-r3a-red.txt`, `winhost-r3b.txt` | The 3 `current_plan::tests::windows` tests on THIS Windows host (`LOOM_TEST_NO_SKIP=1`, RAM-gated at 2621440 KB, reading in the log). r3a RED: the 8.3 probe never found a short name because Rust's `\"` escaping broke the `cmd` call; r3b GREEN after `raw_arg`, all 3 ok, not skipped. |
| `test-r3.txt`, `clippy-r3.txt`, `mutants-r3.txt`, `fmt-r3.txt`, `xtask-r3.txt` | The box legs (Linux only) on `48d2db31a`: all EXIT 0; `mutants-r3.json` m6804-m6807 all KILLED (m6804 by the new unreadable-rule test, m6807 by `a_repository_git_cannot_read_fails_closed`), controls green. `test-r3a-red.txt`, `clippy-r3a-red.txt` and `mutants-r3a-red.txt` are the same legs on the earlier tip `c955f024e`, RED: the new rule test used a TRACKED plan (`check-ignore` skips a tracked path before reading any rule source, so nothing warned) and clippy denied a decimal `from_mode(0)`; both fixed. Older mutants whose `old` text changed (m6789) are replaced by m6804/m6807; m6786-m6788 and m6790-m6793 were not re-run on this tip. |

What ran where: Linux = judgebox (box legs) and the r2 hosted run; Windows = this host (the 3 Windows-only `current_plan` tests) and the r2 hosted run. The other Windows-only tests (`git.exe` plant, `.git` junction, the pinned and swap tests with the fixed helpers) are UNRUN until `request-cargo-r3.json` is pushed. No scenario changed, so no scenario request.

## Fix round 4 (the rule-source test's premise on the hosted Windows git)

| Log | What it shows |
| --- | --- |
| `win-cargo-r3` | The r3 hosted run (the Lead's trial merge `4e879e68`, source tip `1514d2b9c`): Linux green; Windows 49 ok, 1 FAILED: `a_rule_source_git_cannot_read_...`. The pinned, swap, `git_decides_ignored_` and `git.exe`-plant tests PASS there. The failure was the TEST'S PREMISE, not the code: the runner's git treats a DIRECTORY named `.gitignore` silently (exit 1, no stderr), so the plan was legitimately read. |
| `winhost-r4.txt` | The fixed rule test on THIS Windows host (`--nocapture`, RAM-gated, provenance line at the top written by the command under gated-run). It now plants a real file with a read-deny ACE and first proves git complains: `.gitignore` exit 1 `warning: unable to access '.gitignore': Permission denied`; `.git/info/exclude` exit 128 `warning: unable to access ...`. Test ok. |
| `test-r4.txt`, `clippy-r4.txt`, `mutants-r4.txt`, `fmt-r4.txt`, `xtask-r4.txt` | The box legs (Linux only) on the round-4 code tip, with m6804 re-run. |

`win-cargo-r4`: the r4 hosted run on the Lead's trial tree `62121ad0e` (collected with `--tree 40dbfb36`): Windows cargo GREEN 6/6, Linux 6/6, including the rule-source test on the hosted Windows git.

The earlier README sentence that `check-ignore` "skips a tracked path before it reads any rule source" holds only for the per-directory `.gitignore`: `.git/info/exclude` and `core.excludesFile` are read at setup (exit 128) whatever the path. `request-cargo-r4.json` is the Windows request of this round.

Requests for the Windows leg of round 1 (each validated with `judge/ci/request.mjs`): `request-cargo.json` (windows + linux, 16 FULL expectTests, the junction, 8.3, case, hardlink, identity, `.git` link and planted `git.exe` tests), `request-scenarios-rust.json` and `request-scenarios-ts.json` (the new scenario `config-current-plan-file-is-set-validated-and-cleared-by-the-human-and-the-lead-and-refused-to-an-agent`, `judge/scenarios/current-plan-config.mjs`).

## Not covered

- The delivery boundaries: nothing calls `resolve_current_plan_block`, so no test goes through a kickoff builder, and "manager instruction first" and "plan before the memory digest" are untested here (obligations on `4da0f214`, `60b192b7`, `2fbc4cf3`, `c8047eaa`, `9b9a1c4c`, `c5da447f`).
- The round-2 scenarios and the round-2 Windows cargo run have not run: they need the r2 requests (the Lead pushes them). Every Windows-only test is UNRUN since the fixes, and the fixes were proven on Linux only; the `git init` cause was reproduced on this Windows host with plain `git` and a verbatim path, not through the test binary.
- A descendant of a timed-out git (a `core.fsmonitor` hook, on Windows behind the `cmd\git.exe` wrapper) is not killed: a named residual in the record. The outer 25 s resolve timeout has no test of its own.
- The pipe-holding test uses `sh`/`cmd start /b ping` descendants; on Windows it is expected in the r2 run, not yet seen.
- Mutants were judged on Linux only. No Windows-only mutant snapshot (junction, 8.3, case) was run; m6762 and m6763 are killed there by symlink tests, not by the junction ones.
- `port-steps.json` was regenerated with `node judge/traceability/scenario-step.mjs` and `--check`, `check-port-steps.mjs` and `check-label-length.mjs` pass (the round-1 `/api/secret-key` failure no longer reproduces on this base).
- Node probes (this Windows host): `fs.promises.realpath` of `file/g` where `file` is a regular file answers `ENOENT` (so `missing`); invalid UTF-8 decodes with one U+FFFD per maximal subpart (pinned in `invalid_utf8_decodes_as_node_does`).
- Residuals kept from the TS design: a hardlink made between the open-handle check and the read; the wake-claim-to-note crash window (a delivery card's).
