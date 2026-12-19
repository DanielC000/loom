# 478f1246: the start_with abandon test no longer races its blocking thread

Test: `crates/loom-session/tests/start_with.rs` `an_abandoned_successful_start_releases_its_child_on_a_blocking_thread`. All runs on judgebox (nproc 12, nice 10, `--locked`), driven by `leg.sh`; logs written by `gated-run --remote`.

## Cause

`start_with` reserves the id, then `spawn_blocking(closure).await`. The test's first hand-poll submits the closure and polls its join handle in the same call. With the instant fake backend a pool thread can finish the closure before that handle poll (the main thread is descheduled in between), so the poll is `Ready(Ok)`: `start_with.rs:570` `is_pending()` panics and the start was never abandoned. It shows only under CPU contention.

## Reproduction (commit d4a5118b9, the unmodified test)

| Leg | Reds | Log |
|---|---|---|
| idle, sequential | 0 / 300 | `box-loop-orig-idle.txt` |
| 24 `yes` loops, sequential | 0 / 300 | `box-loop-orig-load.txt` |
| 24 `yes` loops + 8 concurrent copies per iteration | 2 / 1600 | `box-loop-orig-par.txt` |
| same par shape, live positive control in the fix session | 7 / 1760 | `box2-loop-orig-par.txt` |
| scratch-overlay fix, par | 0 / 1600 | `box-loop-control-par.txt` |

Every red fails at `start_with.rs:570:5` on the `is_pending()` assertion.

## Fix (commit 491b4c9c8)

The `prepare` closure blocks on a std channel (`gate.recv_timeout(STUCK)`) until the test has seen the first poll return Pending and sent the release. Pending is then guaranteed by construction, not by scheduling. `STUCK` (10s) bounds the wait: if the release is never sent the closure gives up after `STUCK` and the test fails on its own assertions instead of hanging forever. The rest of the test is unchanged.

| Check | Result | Log |
|---|---|---|
| fixed test, par load | 0 / 4800 | `box2-loop-fixed-par.txt` |
| m6320 (`OffThread::drop` drops inline, f6235db9 `mutants-r2.json`) | killed at `killed_on != current thread` (`start_with.rs:591`) | `box2-mutant-m6320.txt` |
| m6324 (`mem::forget`, leaks the child) | killed at `until_free` ("the id s1 was never freed", `:145`), the same assertion as in `f6235db9/r2-mutants-b.txt` | `box2-mutant-m6324.txt` |
| fmt | green | `box2-fmt.txt` |
| clippy `--workspace --all-targets -D warnings` | green | `box2-clippy.txt` |
| xtask ci | green | `box2-xtask.txt` |
| `cargo test --workspace` run 1 | green | `box2-wstest-1.txt` |
| `cargo test --workspace` run 2 | green | `box2-wstest-2.txt` |

Superseded logs kept for honesty: `box2-wstest-0-timeout-570s.txt`, `box2-wstest-2a-timeout-580s.txt` (my own `--run-s` cap expired, not test failures; their box processes were killed by exact pid), `box2-xtask-race-rm-failed.txt` (upload `rm` raced the timed-out clippy's leftover process).

## Not covered

- 0 / 4800 against a measured 0.125% is about 0.25% by chance, so the fix is strong evidence but not proof; the cause argument (closure cannot finish before release) is what makes it deterministic.
- Linux only; the change is not platform-specific.
- Nothing asserts that `recv_timeout` never expires in a healthy run. If it did (a lost release), the start would simply proceed after 10s and the test's later assertions would decide.
