# 0b2e34db: the immediate home re-claim tests in a spawn-free binary

The four tests that assert "the home is free again with no wait" moved out of `loom-store`'s lib test binary (which also runs `git init` in `tasks.rs`) into `crates/loom-store/tests/home_reclaim.rs`. Production code is unchanged. Contract kept: every assertion is immediate, with no wait.

| Test | Was | Now |
| --- | --- | --- |
| `the_lock_is_released_when_its_holder_drops` | `home_lock::tests` | `home_reclaim` |
| `the_lock_is_free_the_moment_close_returns` | `db_thread::tests` | `home_reclaim` |
| `a_store_booted_under_a_held_lock_keeps_that_lock_until_close` | `db_thread::tests` | `home_reclaim` |
| `a_failed_boot_under_a_held_lock_releases_it` | `db_thread::tests` | `home_reclaim` |

Public API only: `HomeLock`, `Store::{boot, boot_locked, call, close}`, `StoreError`, `DB_FILE`. The close test used the private `Store.jobs` queue to enqueue its sleeping job; it now enqueues it through the public `Store::call` from a spawned task holding a clone, which `close` waits for. The binary spawns no child process (no `Command`, no pty); the only `tokio::spawn` runs a `Store::call`.

## Grep: no other immediate re-claim shares a binary with a child spawn

Pattern: `HomeLock::acquire\([^)]*\)\.await\.is_ok\(\)|let freed = HomeLock::acquire`, over `crates/`.

- Positive control, at the parent commit (`HEAD~1` of the move): 7 hits, the four moved tests among them (`db_thread.rs` 246, 257, 266 and `home_lock.rs` 77), plus `home_lock_fork.rs:37`, `loom/src/boot.rs:340`, `loom/tests/failed_boot_release.rs:45`.
- After the move, the remaining 3 hits: `home_lock_fork.rs:37` runs after the spawned child exited and is the only test in its own binary; `loom/src/boot.rs:340` is inside a bounded poll loop (a wait, not an immediate assertion); `failed_boot_release.rs:45` is in a binary that spawns nothing.
- Other re-claim shapes (`Store::boot` or `HomeLock::acquire` on a home already claimed once): `boot_order.rs` re-claims only through the bounded `wait_until_free` loop (:262) and otherwise asserts the home is HELD. Every `Store::boot(&f.dir)` in `loom-gateway`, `loom-mcp` and `loom-store` fixtures claims a fresh directory for the first time, so none re-claims a released home. Searched with `git grep -nE "HomeLock::acquire|boot_locked\(|Store::boot\(" -- crates/...`.
- Spawners per lib binary (`Command::new|process::Command|tokio::process|portable_pty|openpty`; positive control: the same pattern hits `home_lock_fork.rs` and `two_process.rs`): `loom-store` lib (`tasks.rs` 394, 405), `loom` lib (`signals.rs:85`), `loom-gateway` lib (windows `cmd` helpers), `boot_order.rs` (3). None of those binaries holds an immediate re-claim after the move.

## Mutants m6245 to m6250 (`mutants.json`, `mutants.txt`, control green per filter)

Each delays the release with a detached sleeping thread (like dcd9db61's m6176 and m6179) or reorders the signal. Predictions were written before the run; every one was killed at the predicted assertion in `home_reclaim.rs`.

| Id | Seeded bug | Killed by (line) |
| --- | --- | --- |
| m6245 | `HomeLock::acquire` leaks a share into a 300 ms thread | `the_lock_is_released_when_its_holder_drops` (:35) |
| m6246 | the DB thread leaks a clone of its claim into a 300 ms thread | `the_lock_is_free_the_moment_close_returns` (:55) |
| m6247 | the closed signal fires, then the claim drops after 300 ms | `the_lock_is_free_the_moment_close_returns` (:55) |
| m6248 | a share of the given claim outlives the boot join | `a_store_booted_under_a_held_lock_keeps_that_lock_until_close` (:66) |
| m6249 | a failed open leaves a share in a 300 ms thread | `a_failed_boot_under_a_held_lock_releases_it` (:76) |
| m6250 | `boot_locked` drops the claim it was given | `a_store_booted_under_a_held_lock_keeps_that_lock_until_close` (:64) |

## Linux legs on judgebox (`leg.sh`, through `judge/tools/gated-run.mjs --remote judgebox`, commit `4dc5fa27c83ba61d3b996f99b41b74e7bebf7e9a`)

| Log | What | Result |
| --- | --- | --- |
| `fmt.txt` | `cargo fmt --all -- --check` | `EXIT=0` |
| `clippy.txt` | workspace, all targets, `--locked`, `-D warnings` | `EXIT=0` |
| `new.txt` | `home_reclaim` (4 passed) and `home_lock_fork` (1 passed) | `EXIT=0` |
| `test.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked` | `EXIT=0` |
| `xtask.txt` | `cargo --locked xtask ci` | `EXIT=0` |
| `mutants.txt` | m6245 to m6250 | `EXIT=0`, 6 KILLED |

## Windows and Linux hosted legs (`windows/`)

Run 47975314819, collected byte-identically with `collect.mjs --tree 8fa0da9a81cf5ba8d52fa827bfe3460712968f77`. Windows 783 passed, 0 failed; Linux 784 passed, 0 failed. Each of the four `request-cargo.json` expectTests shows `... ok` once per OS (counted in the two logs: 1 match each). The `repo=<owner>/loom` provenance line is the public slug and is not scrubbed.

The tested tree is a trial merge of `rust-port` `f9e9c9049` and this card's `6aa6d1787`. `rust-port` had moved by one judge-only commit, so the crates the hosted run tested are this card's crates (`crates/` is byte-identical to `4dc5fa27c`).

## Not covered

- The Windows result shows the four immediate re-claims hold on Windows; it does not show why (Rust opens files non-inheritable there, so no fork window is expected).
- The fork window itself stays unobserved (see `docs/cutover-notes.md`); this card only removes the exposure by construction. The new binary's no-spawn property is a convention recorded in its header, not enforced by a guard.
- The lib `db_thread::tests::the_lock_outlives_the_last_handle_until_the_thread_closes_the_connection` stays in the lib: it polls with a 10 s deadline, so it is not an immediate assertion.
