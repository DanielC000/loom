# Card c477750e: the claude-usage record's writers assert the boot's pin

Record: `docs/decisions/c477750e-the-claude-usage-record-writers-assert-the-boots-pin.md`. Code commit `aedda5f44`, test-only follow-ups after it; the legs below ran on `a351a309c` (first rounds) and on `1990fb086` (the code tip: same `crates/` tree as `306fe62a2`, plus the mutant patches).

Legs ran through `judge/tools/gated-run.mjs --remote judgebox` with `batch.sh <commit> <tag> <leg>...` and `leg.sh` (Linux only), every leg through `box-cargo-leg.sh` read from rust-port: fresh `tar -x -m` extract, the 40 GB disk and RAM floors, `nice 10`, one target (`c477750e-target`). The first `EXIT=` line of each log is the verdict. No log contains `error[E`. This host ran only `cargo check -j 2 -p loom-engine -p loom --all-targets` (RAM-gated), twice, clean. Windows is NOT run here: `windows/cargo.json` is the request the Lead pushed (results in `gh-win2/`, below).

## Legs (first `EXIT=` line)

| Round | Leg | Log | Exit | Disk free GiB |
| --- | --- | --- | --- | --- |
| 1 | fmt (formatting only; fixed) | `box-1-fmt` | 1 | 144 |
| 2 | fmt | `box-2-fmt` | 0 | 146 |
| 2 | clippy (the ssh session reset by peer after ~10 min of a cold compile: infrastructure, nothing about the code; the leg script now sets `ServerAliveInterval`) | `box-2-clippy` | 255 | 144 |
| 3 | clippy | `box-3-clippy` | 0 | 142 |
| 3 | loom-engine (536 passed) | `box-3-test-engine` | 0 | 139 |
| 3 | loom (red: my rename-shape test read the wrong home while the path was away; fixed in the next commit) | `box-3-test-loom` | 101 | 138 |
| 4 | fmt, clippy at the tip | `box-4-fmt`, `box-4-clippy` | 0, 0 | 134, 135 |
| 4 | loom (red on a test I did not touch, see below) | `box-4-test-loom` | 101 | 136 |
| 5 | loom (1327 lib passed, `boot_order` and the other targets included) | `box-5-test-loom` | 0 | 134 |
| 5 | loom-engine at the tip | `box-5-test-engine` | 0 | 145 |
| 5 | `cargo xtask check` | `box-5-xtask` | 0 | 145 |

`box-4-test-loom`: `recover::nul_scan::scan::tests::a_git_call_that_does_not_finish_in_its_bound_is_not_scanned` failed once (it builds a `CanonicalGit` with a zero bound and expects no scan, and a git call finished first: `left: Some(NulScan{count:1,..})`). It is a timing test in a module this card does not touch; it passed in `box-3-test-loom` and `box-5-test-loom` on the same non-test code. I did NOT show it red at the parent commit, so I call it a one-off failure of an untouched timing test, not a proven pre-existing one.

## Mutants (m8620 to m8629 used)

Patches are under `mutants/`. Engine mutants ran one per leg (`box-6-mutant-engine-*`, `EXIT=101`); the five loom mutants ran in ONE extract (`box-7-mutants-loom`, leg `mutants-loom`: apply, run the targeted tests, reverse with a plain `patch -R`, next), because a fresh extract rebuilds the whole workspace and one loom leg alone outran the 600 s call cap on a loaded box. The log ends `MUTANTS killed=5 survived=0`.

| Mutant | Mutation | Killed by |
| --- | --- | --- |
| m8620 | `record` drops the home check | engine `a_record_in_a_refused_home_writes_nothing_...` (`tests.rs:1038`), `..._leaves_an_existing_record_byte_for_byte` (`:1055`), `each_writer_asks_the_home_check_once_...` (`:1096`) |
| m8621 | `record` asks after the write | the same three (`:1041`, `:1056`, `:1096`): the file existed when the check was asked, and a refused record created it |
| m8622 | `clear_if_resolved` drops the check | `a_resume_clear_in_a_refused_home_removes_nothing_...` (`:1064`), `each_writer_asks_...` (`:1099`) |
| m8623 | `clear_if_resolved` asks after the remove | the same two (`:1066`, `:1099`) |
| m8624 | `clear` drops the check | `a_human_clear_in_a_refused_home_removes_...` (`:1080`), `each_writer_asks_...` (`:1103`) |
| m8625 | the cap retries a refused home | `rate_limit::cap::tests::a_refused_home_is_never_retried` (`left: 2, right: 1`) |
| m8626 | the injected check ignores the assertion | the three `boot::pin_tests::usage_guard` tests ("a record while the home led elsewhere was accepted: Ok(None)", link and rename shape, and after the close) |
| m8627 | a refused clear counts as cleared | `rate_limit::tests::home_check::a_resume_in_a_refused_home_...` (`(true, 1)` against `(true, 0)`) |
| m8628 | the runtime `RealHome` refusal uses the boot text | `real_home::tests::a_real_home_refusal_of_a_runtime_write_is_worded_...` |
| m8629 | the runtime `Ambiguous` refusal uses the boot text | `real_home::tests::an_ambiguous_home_refusal_of_a_runtime_write_is_worded_...` |

## Named gaps (not claimed)

- (Round 1 listed an untestable survivor, "the share is dropped early". The fix round kills it: m8650 and m8652 below.)
- Two mutants of the checkpoint list were not built: "callers on bare `spawn_blocking`" (the design puts the check inside the writer, so that mutation does not exist) and "the `home` label becomes `write`" (the cap tests assert `recordFailed:"home"`, but no mutant targets it; its slot went to the `Ambiguous` render test).
- The rename shape on Windows (`cfg(unix)`) is not run.
- Windows: GitHub run 50466532693 on the fix round's final tip `d6c86b259` (collected with `--snapshot` into `gh-win2/`): `windows/cargo.json`'s filter, windows `EXIT=0` 127 passed 0 failed, linux `EXIT=0` 131 passed 0 failed, all 16 expected tests `ok` on both. The pre-fix run 50442224987 (tip 60a44d283) was green 14/14 and is not collected.
- A swap between the assertion and the write is the `86dda757` residual.

## Fix round (RPR 5b46f09d: path leak, unwired guard, surviving share)

Code tip `9226c6137` (the engine tests are its last change; loom code is as of `5c71cebac`); legs at `ea33fea79` and earlier. Mutant ids m8650 to m8653 are new; m8620 to m8629 stay credited, and all fourteen patches apply to the final tip (`git apply --check`) and were re-run.

- **Path leak.** A refused human clear answers the fixed `HOME_REFUSED_TEXT` (`rate_limit/clear.rs`, `is_home_refusal` in the engine tells it from other errors); the log keeps the refusal's own text. Test: `boot::pin_tests::usage_guard::a_human_clear_over_a_swapped_home_tells_the_client_nothing_about_the_home` (the REAL `HomeGuard` check over a swapped home; the scene's home path and `LOOM_HOME` are absent from the message). The stub test in `home_check.rs` asserts the fixed text too.
- **Wiring.** `boot::prepare` builds the guarded file (`Prepared::usage`); `main`, `boot_order.rs` (`wired()` and the version-cache test) and the pin tests all read it.
- **Surviving share.** Engine: `a_record_holds_the_share_until_the_record_is_written`, `a_resume_clear_holds_...` and `a_human_clear_holds_...` (a `Witness` share records whether the record exists when it is dropped). Daemon: `the_share_the_usage_check_hands_out_keeps_the_home_locked_until_it_is_dropped` (backup_guard.rs:213's shape).

| Round | Leg | Log | Exit | Disk free GiB |
| --- | --- | --- | --- | --- |
| 9, 10 | fmt (red: one engine export line; later a stalled upload, the archive was 3.4 GB) | `box-9-fmt` | 1 | 143 |
| 11 | fmt, clippy, loom-engine at `598b43c62` | `box-11-*` | 0, 0, 0 | 125, 124, 120 |
| 12 | control (engine + the loom families), per-test timings | `box-12-control`, `box-12-usage-guard-times` | 0, 0 | 99, 86 |
| 16 | loom, full (1329 lib passed, every integration target) at `5c71cebac`; the tests took 622 s on a box at load 20 | `box-16-test-loom` | 0 | 90 |
| 18 | fmt, loom-engine at `9226c6137` | `box-18-fmt`, `box-18-test-engine` | 0, 0 | 91, 90 |
| 21 | fmt, clippy at `ea33fea79` | `box-21-fmt`, `box-21-clippy` | 0, 0 | 79, 78 |
| 22 | `cargo xtask check` at `90a9169ec` (the full tree) | `box-22-xtask` | 0 | 78 |
| 23 | clean (removes the box target, tmp dir and leg script) | `box-23-clean` | 0 | |

| Mutant | Mutation | Log | Killed by |
| --- | --- | --- | --- |
| m8650 | the three writers drop the share at once (`let _home` becomes `let _`) | `box-18-mutant-engine-m8650-*` | all three: `a_record_holds_the_share_...` (`tests.rs:1131`), `a_resume_clear_holds_...` (`:1140`), `a_human_clear_holds_...` (`:1149`) |
| m8651 | the client is shown the refusal's own text | `box-19-mutants-loom-b` | `usage_guard::a_human_clear_over_a_swapped_home_...` (`usage_guard.rs:153`) and `home_check::a_human_clear_in_a_refused_home_...` (`:79`) |
| m8652 | the check drops the claim before the write | `box-20-mutant-loomu-m8652-*` | `usage_guard::the_share_the_usage_check_hands_out_keeps_the_home_locked_until_it_is_dropped` |
| m8653 | the daemon builds the usage file with `new` | `box-19-mutants-loom-b` | the pin tests (`usage_guard.rs:72`, `:118`, `:152`: the writes were accepted while the home led elsewhere) |
| m8620 to m8624 | as above, re-run on the final tests | `box-18-mutant-engine-m862*` | `EXIT=101`, 4, 3, 3, 2 and 3 failed tests |
| m8625 to m8629 | as above, re-run with a narrow filter per mutant | `box-20-mutant-loom{c,u,h,r}-*` | `EXIT=101`, same kills as round 1 |

`box-19-mutants-loom-b` ran the three loom mutants of this round in one extract; its m8652 section ended `rc=124` (my own 480 s test timeout on a loaded box), but its target test printed `FAILED`, and the clean kill is the narrow `box-20-mutant-loomu-m8652-*` leg (`EXIT=101`). Leg `usage-guard-times` shows the three heaviest usage guard tests at 15 s, 57 s and 27 s on that box; I did not isolate why (the box ran at load 14 to 25, niced tests among the others'), and an earlier loom leg hung 30 minutes in the leak test before `drop(control)` released the store before its close.

Why the legs got long: `git archive` of the whole repository grew to 3.4 GB (other cards' logs under `judge/runs`), so `leg.sh` now uploads everything but `judge/runs` (the xtask leg keeps the full tree) and ships the mutant patches in a second small archive.

## Box cleanup

The box keeps `c477750e-target`, `c477750e-tmp` and the leg script until the `clean` leg runs (`clean` removes them). A killed client once left one of my legs running on the box; I let it finish and removed its extract and archive by name.

## Merged tree (forward merge of rust-port `cce590eb9`, card cd5d7990)

Merge commit `0b00f6b3b` (no conflicts; `git merge rust-port` is now "Already up to date"). cd5d7990 added the stages "the shutdown marker read" and "the loopback secret" (`boot.rs` `held(&share, ..)` jobs; `STAGES` has 11 entries and `a_boot_with_no_swap_asserts_at_every_stage_in_order` expects them). The usage file is built by `ClaudeUsageFile::guarded` after the secret stage and asserts no stage of its own, so neither card's stage list needed a change. No code was changed by this round; the only edit is three new legs in `leg.sh` (`merged-engine`, `merged-loom`, `merged-boot-order`). Legs ran through the same `leg.sh`/`box-cargo-leg.sh` at `0b00f6b3b`, Linux only; Windows is not re-run (no Windows-sensitive test changed in the merge round).

| Leg | Log | Result | Exit |
| --- | --- | --- | --- |
| fmt | `box-24-fmt-merged` | clean | 0 |
| clippy `--workspace --all-targets -D warnings` | `box-25-clippy-merged` | clean | 0 |
| `loom-engine` `claude_usage::` (`LOOM_TEST_NO_SKIP=1`) | `box-26-test-engine-merged` | 74 passed, 0 failed | 0 |
| `loom --lib` `boot::` `rate_limit::` `real_home::` (covers `boot::pin_tests`, `usage_guard`, the 11-stage test) | `box-27-test-loom-merged` | 231 passed, 0 failed | 0 |
| `loom --test boot_order` (reads `Prepared::usage`) | `box-28-boot-order-merged` | 62 passed, 0 failed | 0 |
| `cargo xtask check` | `box-29-xtask-merged` | ok | 0 |
| clean | `box-30-clean-merged` | box target, tmp and leg script removed | 0 |

Removed lines of `git diff rust-port...HEAD` (37, all this card's own, none from the merge): `claude_usage.rs`/`lib.rs` (a `Mutex` import and an export list reflowed for the new guard exports; a doc line replaced); `main.rs`, `start.rs`, `start/tests.rs`, `scheduler/boot_tests.rs`, `tests/boot_order.rs` (`start::build` no longer takes a `runtime: Handle` and builds no usage file: it reads `Handle::current()` and takes the one guarded `usage` from `Prepared`, so each call site drops the handle argument and `main.rs` drops its two unguarded `ClaudeUsageFile::new` calls); `rate_limit/clear.rs` (the clear answers the fixed refusal text instead of the engine's own error, the path-leak fix); `rate_limit/cap.rs` (a doc line reworded); `rate_limit/tests.rs` (the test's unguarded usage file replaced by a guarded one). No mutants were added: no guarded code changed in the merge.
