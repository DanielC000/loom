# f02250c1 (P8-5 chain): the claude version prewarm at boot

Record: `docs/decisions/f02250c1-claude-version-prewarm-at-boot.md`; cutover notes: `docs/cutover-notes.md`, "the claude version prewarm at boot". Every log here is a `leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` on the code tip `6570e05bc778d7bc705e578b63705fe32fde4502` (Linux only; fresh `git archive`, `--locked`, nice 10, `TMPDIR` outside the checkout), written by `gated-run` straight into this folder. Later commits change only `docs/` and `judge/runs/f02250c1/`. This Windows host ran only a RAM-gated `cargo check -p loom --all-targets -j 2` (EXIT 0). The Windows leg is the Lead's: `request-cargo-1.json` (14 `expectTests`, full paths, `expectOses: ["windows"]`, accepted by `judge/ci/request.mjs` `validateRequest`), `request-scenarios-rust.json` and `request-scenarios-ts.json`.

An earlier `fmt` run on `a9ef654d1`..`e24b521d1` was RED (five rustfmt hunks, applied by hand in `b13d9ee40`); that log and the first scenario-mutant control (it failed on a missing `pnpm install`, so the judge's `node-pty` selftest could not run) were not kept.

| Log | Result |
|---|---|
| `fmt.txt` | `cargo fmt --all -- --check` EXIT 0 |
| `clippy.txt` | `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` EXIT 0 |
| `test.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast` EXIT 0: 3744 passed, 0 failed, 0 ignored. The new tests are `... ok` in it (`spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_...`, `a_probe_started_after_the_cancel_never_runs_the_child`, `the_tree_kill_path_needs_an_absolute_system_root_...`, `spawn::sources::tests::the_boot_prewarm_returns_before_the_probe_ends_...`, `a_stop_with_a_finished_prewarm_...`, and in `tests/boot_order.rs` `the_sources_the_real_builder_makes_get_their_version_only_from_the_boot_prewarm` and `the_claude_version_prewarm_follows_the_bind_...`) |
| `xtask.txt` | `cargo --locked xtask ci` EXIT 0 |
| `mutants.txt` | m6728-m6732, each with a green control of the unmutated tree first: all KILLED by a failing assertion |
| `mutants-scn.txt` | m6733 (scenario level, rebuilds the binary): control `ran=1 failed=0`, then KILLED (`FAIL  boot-prewarms-...`; `mutate.mjs` prints the FAIL line, not the failed check) |
| `judge-rust.txt` | the new scenario on the Rust binary (`JUDGE_TARGET=rust`): PASS, 3 checks |
| `judge-ts.txt` | the same scenario on the reference TS daemon (`pnpm build` first): PASS, 3 checks |

## Mutants (`mutants.json`, ids m6728-m6733 granted)

| Id | Mutation | Killed by |
|---|---|---|
| m6728 | `taskkill_under` accepts any non-empty `SystemRoot` | `the_tree_kill_path_needs_an_absolute_system_root_and_a_rejected_one_warns_without_its_value` |
| m6729 | a rejected `SystemRoot` no longer warns | the same test (the warning count) |
| m6730 | the probe ignores the cancel | `a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` |
| m6731 | `PrewarmTask::stop` does not wait for the task | `the_boot_prewarm_returns_before_the_probe_ends_and_a_stop_ends_the_probe_and_its_child` (the child is still in the process table) |
| m6732 | `PrewarmTask::stop` never sends the cancel | the same test (the stop waits out its whole bound) |
| m6733 | `main` cancels the version cache before it starts the prewarm, so the probe never runs | scenario `boot-prewarms-the-claude-version-with-a-version-probe-that-is-not-an-engine` |

m6733 is not "the call removed": removing `let prewarm = ...` would not compile (the stop uses it), so the mutant cancels first, which has the same effect on the process.

## What these do not cover

- `main.rs`'s two lines (start the prewarm, stop it before the sessions end) run in no cargo test; m6733 and the scenario cover the start, nothing covers the stop's place in `main`'s order (the stop is tested through `PrewarmTask::stop` only).
- The Windows-only rows (`on_windows_the_rule_is_what_path_is_absolute_says_...`, `a_cancelled_cmd_probe_takes_down_the_process_it_started`, the existing `.cmd` tests) have not run on Windows yet: the Lead's request is the first run. The rule itself (`is_windows_absolute`) is checked on Linux by the platform-free rows, and against `Path::is_absolute` only in the Windows test.
- The scenario cannot show `-n`: no Rust path passes a session name yet (see the cutover note), so it proves the probe runs at boot, not that a spawn then carries `-n`.
- No TS-side known-bad run of the new scenario: its RED proof is m6733 on the Rust binary.
- The scenario's third check (the probe's process never booted as an engine) is fixture-level: it reads the fake claude's own log, so it proves what the fixture did, not what a daemon refused.

## Fix round (Lead review of `dfc1a3671`)

Code tip `5b86063467f27b7729514e931c33fa8545964525`; logs with an `-r2` / `-r3` suffix. `-r2` ran on `dcec350fa`, whose m6732 SURVIVED: raising `STOP_BOUND` to 8 s made a stop that never cancels end at about the probe's own 8 s timeout, inside the test's bound. `5b8606346` bounds that test's stop at 3 s, so `-r3` (all of fmt, clippy, test, mutants) is the evidence; `-r2` is kept as the run that showed the survivor, and `judge-rust-r2.txt` (the scenario on the Rust binary after the `main.rs` join, PASS) was not repeated at `5b8606346`, which changed only a test.

| Log | Result |
|---|---|
| `fmt-r3.txt`, `clippy-r3.txt` | EXIT 0 |
| `test-r3.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`: 3744 passed, 0 failed, 0 ignored |
| `mutants-r3.txt` | m6728, m6729, m6730, m6731, m6732 and the new m6742 (a UNC root with an empty share is accepted), each with a green control: all KILLED |

m6742 is killed by the `\\server\` row, which is in the platform-free table only. It is left out of the Windows equality test: this card never ran `Path::is_absolute` on `\\server\` (the std prefix parser may count a UNC prefix with an empty share as absolute), so the rule refuses it by the reviewer's definition (a server AND a share) and that is the named gap. The `\\server`, `\\`, `//`, `\/srv` and `\\server\share` rows are in both tables. The rule is STRICTER than `Path::is_absolute` on a UNC prefix missing its server or share (`\\`, `\\server`, `\\server\`, `\\.\`), and agrees with it on every row the Windows equality test runs.

## GitHub runs (collected with `judge/ci/collect.mjs --tree`, unedited)

Both are runs of a trial merge of the card onto rust-port `fc7adcb4b`, so the source tree is the merged tree, not this branch's.

| Folder | Run | Source tree | Result |
|---|---|---|---|
| `w1-cargo` | cargo 48482811726 | `909edee4801e2eeacf4ae7781b94b4f6738e1dcd` | linux and windows EXIT 0 (first code tip, `dfc1a3671`) |
| `w1-scn-rust` | scenarios, target rust, 48482878241 | the same | linux and windows EXIT 0 |
| `w1-scn-ts` | scenarios, target ts, 48482945763 | the same | linux and windows EXIT 0 |
| `w2` | cargo 48488239555 | `6db512401a5d4a03e81a7b1ec411bf9213ec4955` | linux EXIT 0 (18 tests), windows EXIT 0 (21 tests); Windows 14/14 expectTests ok incl. the UNC rows and the 3 s stop test |

(The three `w1` runs were downloaded into one folder; `collect.mjs` refuses two jobs of one name, so each run was collected into its own `w1-*` folder.) **`w2` is the run for the final code.** The only change after it is a comment: the `taskkill_under` doc now says the rule is stricter than `Path::is_absolute` on a UNC prefix missing its server or share.
