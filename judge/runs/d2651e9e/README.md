# Card d2651e9e: the usage gate holds while the home pin has refused

Record: `docs/decisions/d2651e9e-the-usage-gate-holds-while-the-home-pin-has-refused.md`. Code commit `b42fcd292` (every leg below ran on it; the commits after it add only logs and this file).

Legs ran through `judge/tools/gated-run.mjs --remote judgebox`, one leg per call, with `leg.sh` (Linux only): every leg through `box-cargo-leg.sh` read from rust-port, fresh `tar -x -m` extract, the 40 GB disk and RAM floors (checked in the script and read first by hand: 98 to 102 GB free, 10.9 GiB MemAvailable), `nice 10`, `--locked`, one target (`d2651e9e-target`), `LOOM_TEST_NO_SKIP=1`. The first `EXIT=` line of each log is the verdict. This host ran only `cargo check -j 2 -p loom --all-targets` (RAM-gated, raw-KB FreePhysicalMemory 27987792), clean. **Windows is NOT run here**: `windows/cargo.json` is the request for the Lead to push.

## Legs

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `box-1-fmt` | `EXIT=0` |
| clippy `--workspace --all-targets -D warnings` | `box-2-clippy` | `EXIT=0` |
| `boot::pin_tests::` | `box-3-pin` | 69 passed (4 new `usage_gate`) |
| `usage::` | `box-9-usage` | 22 passed (2 new) |
| `rate_limit::` | `box-10-rate-limit` | 109 passed |
| `wake::`, `scheduler::`, `orchestration::` | `box-11-wake-sched` | 107 passed |
| `resume::` | `box-12-resume` | 294 passed |
| the whole `loom` package (lib 1356 and every integration target) | `box-13-test-loom` | `EXIT=0`, 0 failed |
| `cargo xtask check` (full tree at `b51d78b16`) | `box-14-xtask` | `xtask check: ok`, `EXIT=0` |
| clean (removes the box target, tmp dir and leg script) | `box-15-clean` | `EXIT=0` |

## RED, then the mutants (ids m8764 to m8767 only)

The RED control (`mutants/red-before-the-fix-the-gate-asks-nothing.patch`, no id: it only restores the old behaviour, a gate that asks no home check) fails five of the six new tests (`box-4-control-*`, `EXIT=101`): `a_swap_no_assertion_has_seen_yet_...` (`left: Ok(false)`), `a_refused_cap_record_holds_the_gate_...`, `a_gate_read_after_the_store_closed_...`, and both new `usage::tests`. The sixth, `an_unswapped_home_leaves_the_gate_as_the_record_and_the_window_say`, passes on the old behaviour too, as a non-swapped daemon must (it is the "unchanged" test).

| Mutant | Log | Killed by (assertion site) |
| --- | --- | --- |
| m8764 `gate_check` drops the flag | `box-5-mutant-m8764-*` | `usage_gate.rs:91` "the refusal is sticky until a restart" (`left: Ok(false)`); the other three pass |
| m8765 `gate_check` inverts the flag | `box-6-mutant-m8765-*` | `usage_gate.rs:48` (no record: `left: Ok(true)`), `:91`, `:71` |
| m8766 the gate asks after the read | `box-7-mutant-m8766-*` | `usage/tests.rs:266` (window error came first) and `:285` (record read before the check) |
| m8767 `gate_check` skips the guard, flag remains | `box-8-mutant-m8767-*` | `usage_gate.rs:70` "a swapped home left the gate open", `:103` (released pin); `a_refused_cap_record_...` still passes, since its flag is set |

Rule-3 confirm: each patch applies to the committed tip and the same tests pass without it (`box-3-pin`, `box-9-usage`, `box-13-test-loom`).

## Named gaps

- Windows (including the link-shape swap fixtures on a junction) was not run.
- A swap between the home check and the file read is the `86dda757` residual.
- `main` itself is not run by a test; it passes `&prepared.home_guard` to `Orchestration::new` (final round below), whose wiring the real-`Orchestration::new` test exercises.
- The rename-shape swap is `cfg(unix)`; the new tests use the link shape only.

## Final round (the gate's wiring moved into `Orchestration::new`)

Code commits `63e7dd14d` (wiring, record, mutant m8780), `63e7f2998` and `fcc553f22` (the new wiring test's own cleanup); the legs that count ran on `fcc553f22` unless noted. The earlier legs above ran on `b42fcd292` and are superseded by these for the whole package.

- `Orchestration::new` takes `&HomeGuard` and calls `gate_check()` itself; the test rigs use the `cfg(test)` `Orchestration::with_check`; `ClaudeUsage::guarded` is `pub(crate)`. The right method is chosen by **mutant m8780 + the wiring test, not by the type** (both checks are `Arc<HomeCheck>`).
- The released-pin log line no longer says the home was swapped: it prints the refusal's own text.
- Record sentences corrected: "its own spawn-side gate" (the gate does not touch live-session nudges) and the first bullet's "(held)" now state that the gate holds spawns and resumes while live-session nudges proceed as under a real cap; the false "covered by the type" Gaps bullet is replaced.

| Leg | Log | Result |
| --- | --- | --- |
| fmt, clippy at `63e7dd14d` | `box-16-fmt`, `box-17-clippy` | 0, 0 |
| mutant m8780 at `63e7dd14d` | `box-18-mutant-m8780-*` | `EXIT=101`, killed at `usage_gate.rs:117` ("reopened when the path led home again"); the other four `usage_gate` tests pass |
| whole `loom` package at `63e7dd14d` | `box-19-test-loom` | **hung, killed by me** (see below) |
| whole `loom` package at `63e7f2998` | `box-20-test-loom` | lib 1357 passed, `EXIT=0` |
| mutant m8780 at `63e7f2998` | `box-21-mutant-m8780-*` | `EXIT=101`, killed at the same site |
| fmt at `63e7f2998` | `box-22-fmt` | 0 |
| clippy at `63e7f2998` | `box-23-clippy` | `EXIT=101`: `drop(read)` on a `Copy` closure (my cleanup), fixed in `fcc553f22` |
| clippy, fmt at `fcc553f22` | `box-24-clippy`, `box-25-fmt` | 0, 0 |
| whole `loom` package at `fcc553f22` | `box-26-test-loom` | lib 1357 passed, `EXIT=0`, every integration target ok |

**box-19 (process breach, disclosed).** The harness moved that leg to the background when it passed my 598 s foreground cap. It had not hung on a slow build: the test binary sat at load average 0.2 for 748 s. Reading `/proc/<pid>/task` showed one `boot::pin_tests` thread and the DB thread in futex waits: my new wiring test ended with `prepared.store.close().await` while the `Orchestration` (whose `PlatformWindow` holds a store clone) was still alive, and the close waits for every clone (the same lesson as c477750e's `drop(control)`). It passed in the mutant legs only because it failed before reaching the close. I killed only that exact test-binary pid (`kill -9`, I captured it from `ps` on the box; the rest of the leg ended by itself and I confirmed the box processes were gone); I did so at about 13 minutes rather than the 25 the Lead set, since a test at zero load for 12 times its normal duration was not going to settle. The fix (`drop(orchestration)` before the close) is in `63e7f2998`; the log keeps the hang as it ended.

`cargo xtask check` on the full tree at `9ac3276eb` (the code tip is `fcc553f22`; later commits are logs and this file): `box-27-xtask`, `xtask check: ok`. Box cleaned: `box-28-clean`. Windows: not run; `windows/cargo.json` (3 filters, 11 expected tests, including the new real-`Orchestration::new` test) is for the Lead to push.

## Merge of rust-port (tip `4ea6f4d6d`)

rust-port had moved 5 commits (1188ef4d, b9352b96, bccee923, 86cf53d9, 7619ce82) and `boot/pin_tests.rs` conflicted: both sides added a `mod` line (`skills_guard` from rust-port, `usage_gate` from here). Resolution: keep both, in alphabetical order. `home_guard.rs` and `resume/tests.rs` auto-merged. The merge is a forward merge commit, no rebase.

Lines removed against rust-port (code, everything outside `judge/runs`): every `-` line is one of my own replacements of the old unguarded construction, nothing of rust-port's: `Orchestration::new(.., runtime)` and its body (now `new(.., &HomeGuard)` plus `assemble`), `ClaudeUsage::new` and its doc line (now `guarded`, plus the `cfg(test)` `open_gate`), the three unused `ClaudeUsage` imports in tests (now `open_gate`), and the three call sites in `orchestration/tests.rs`, `resume/tests.rs`, `usage/tests.rs`/`wake/tests.rs` (now `with_check`/`open_gate`). `ClaudeUsageFile` import in `usage.rs` kept (the removed line is the old single-item import, replaced by the pair with `HomeCheck`). No rust-port test, module or line was removed.

| Leg at the merged tip `4ea6f4d6d` | Log | Result |
| --- | --- | --- |
| fmt | `box-29-fmt-merged` | 0 |
| clippy `--workspace --all-targets -D warnings` | `box-30-clippy-merged` | 0 |
| `cargo test -p loom --lib` | `box-31-test-lib-merged` | 1380 passed, 0 failed |
| `cargo test -p loom --bins --test '*'` | `box-32-test-targets-merged` | 20 result lines ok, 0 failed |
| mutant m8780 | `box-33-mutant-merged-m8780-*` | `EXIT=101`, killed by the wiring test (`left: Ok(false)`), 4 other `usage_gate` tests pass |
| `cargo xtask check` (full tree at `5fbcb3a21`) | `box-34-xtask-merged` | `xtask check: ok`, `EXIT=0` |

Windows: no test name changed in the merge, so `windows/cargo.json` stands as it was.
