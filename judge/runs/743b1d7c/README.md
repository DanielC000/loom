# 743b1d7c: a session started over a parked row holds its queue until the watcher resumes it

## Fix round (code tip c00b00c25): a clear that lands during the start

Review found that a human clear during the start lifts the park in the row but cannot reach the actor, so the session started held over a clean row. The fix re-reads the row after the launch and lifts the hold when the park is gone (DR decision 6). Also: `rate_limit_hold` is now `initial_rate_limit_hold`, the past-park test is renamed `a_park_whose_instant_has_passed_still_holds_at_the_start` (the earlier name appears in the older logs below, which are never edited), and the resume test waits for the drained write itself. Disk free before the round: 150 GB (`df-r6.txt`); the round directory and both targets were removed after (145 GB free).

Windows round 1 (`windows-r1-loom`, `windows-r1-session`, collected in its own commit): loom 8/8 and loom-session 1/1 green on Windows, on merge object 19eaae859 (rust-port 9eed2b888 + a9249962a), sourceTree f3c24b15: the first code, before this fix round.

Windows round 2 (`windows-r2-loom`, `windows-r2-session`, collected in its own commit; requests `windows-request-loom-r2.json` and `windows-request-session-r2.json`): loom 11/11 and loom-session 1/1 green on Windows, on merge object 4fecaf3c4 (rust-port 9eed2b888 + 1d6c1b0a3). That tip (code c00b00c25) had one rustfmt diff in a test file, fixed in the fmt-only commit below; the Windows run is therefore on the code before that whitespace change.

| Leg | Log | Result |
|---|---|---|
| fmt | `fmt-r6.txt` | RED: `EXIT=1` on its own line 18 (the trailing `EXIT=0` is the remote wrapper's, not the command's); one rustfmt diff at `start/tests/parked_hold.rs:90` (a 152-character signature). Superseded by `fmt-r7.txt` |
| clippy | `clippy-r6.txt` | clean, no `error`/`warning` lines; first `EXIT=0` on line 228 |
| fmt | `fmt-r7.txt` (source 9ea2a832d, the whitespace-only wrap) | clean: `cargo fmt --all --check` ends `EXIT=0` on line 7, no `Diff` line (disk 152 GB free before, `df-r7.txt`) |
| clippy | `clippy-r7.txt` (source 9ea2a832d) | clean: `EXIT=0` on line 226, no `error`/`warning` lines |
| loom, filter `parked_hold` | `test-loom-r6.txt` | 11 passed |
| loom, whole package | `test-loom-full-r6.txt` | 1265 passed, 0 failed (a first whole run was cut off by my own local timeout, its log was never written to this directory) |
| loom-session, whole package | `test-loom-session-r6.txt` | 197 + 23 passed |

New mutants (ids m8245 to m8247; m8248 to m8252 released), each log grepped for `error[E` (none) and `PATCH-FAILED` (none), each ending `GIT-DIFF-LINES=0`:

| Id | Mutation | Killed at |
|---|---|---|
| m8245 | the post-launch re-check is dropped | both race tests (per-session clear and global clear-hold) die at `start/tests.rs:186`, the wait for the drained write: the input never goes out (a timeout, which IS the drain assertion) |
| m8246 | the re-check runs but never resumes | the same two tests, the same wait |
| m8247 | a failed re-read lifts the hold | `start/tests/parked_hold.rs:145`, the fail-closed assertion |

Older rounds follow.

Evidence for `docs/decisions/743b1d7c-parked-session-starts-held.md`. Everything ran on judgebox (Linux, rustc 1.99.0) through `box.sh` and `legs.sh`; each log's header names the source sha of the uploaded archive. Free disk before each round: 150-151 GB (`df-r1.txt`, `df-r2.txt`, `df-r3.txt`; the rule is at least 40). The round directories and both cargo targets were removed after.

Windows: the two requests `windows-request-loom.json` (8 tests) and `windows-request-session.json` (1 test) were validated (`validateRequest` returned `[]` for both) and are the ones round 1 above ran. The Linux legs in this section ran on judgebox.

## Legs

| Leg | Source | Log | Result |
|---|---|---|---|
| fmt | f751e3747 | `fmt-r2.txt` | clean |
| clippy | f751e3747 | `clippy-r2.txt` | clean, no `error`/`warning` lines |
| loom, whole package | f751e3747 | `test-loom-r2.txt` | 1262 passed, 0 failed (the 8 new tests among them; the first run at 88991e8c2 is `test-loom-r1.txt`, also 1262) |
| loom-session, whole package | f751e3747 | `test-loom-session-r2.txt` | 196 + 23 passed |
| fmt | 58cbcb81a | `fmt-r4.txt` | clean |
| clippy | 58cbcb81a | `clippy-r4.txt` | clean |
| loom-session, whole package | 58cbcb81a | `test-loom-session-r4.txt` | 197 passed (the new actor-level test among them) |

The last two commits changed only `crates/loom-session/src/actor.rs` tests (the loom crate was not re-run after f751e3747: its code is the same).

## Mutants (ids m8135 to m8141; m8142 to m8149 released)

Patches in `mutant-patches/`, logs in `mutants/`; each log was grepped for `error[E` (none) and for `PATCH-FAILED` (none), and ended with `GIT-DIFF-LINES=0`. Run in `r-743b1d7c-mutant-target`, filter `parked_hold` on package `loom` (the actor mutant on `loom-session`).

| Id | Mutation | Killed at |
|---|---|---|
| m8135 | the actor ignores `rate_limit_hold` | `loom-session actor.rs:1146` (the seeded-hold actor test: the input was handed off, not queued; `mutants/m8135-actor-r4.txt`); in the loom run (`m8135.txt`) four tests fail at the snapshot assertions |
| m8136 | `run_start` never sets the hold | `resume/tests/parked_hold.rs:20` (the human resume door, test c), the same line for the boot fleet door (test d), `start/tests/parked_hold.rs:38` and `:64` |
| m8137 | a deadline alone also holds | `start/tests/parked_hold.rs:75` |
| m8138 | only a future park holds | `start/tests/parked_hold.rs:64` |
| m8139 | every row holds | `resume/tests/parked_hold.rs:44`, `start/tests/parked_hold.rs:53` and `:75` |
| m8140 | a failed row read is swallowed | `start/tests/parked_hold.rs:84`, the `expect` of the refusal: the start went ahead, which IS the behaviour under test |
| m8141 | the actor does not publish the hold at its start | `start/tests/parked_hold.rs:38`. The resume-door tests still pass: they read the snapshot after `mark_ready`, which publishes |

Not covered by a mutant: the hold's drain behaviour in the loom-level tests (they fail at the snapshot assertions first; only m8135 on `loom-session` dies at the drain itself), and `main.rs`.
