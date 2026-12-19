# Card efa88b56: claim the home lock at the head of `boot::prepare`, hold a share through every boot job

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `sh judge/runs/efa88b56/leg.sh <40-hex> <leg>`; logs are scrubbed. Linux only here; the Windows run is the Lead's (`request-cargo.json`, `request-scenarios.json`).

Round 1 code: `b09ebda6c` (logs in `round1/`, superseded). Round 2 code tip `2058e33be` (the `*-final.txt` logs and `mutants-repeat-*.txt`). Round 3 final tip `0ee4eb8f9` (full sha `0ee4eb8f9910c40fb6335fb819834118bb5fab20`, the `*-0ee4eb8f9.txt` logs); the commits after `16ac5c7da` change tests, docs and logs only, plus one `ReleasePipe` guard in `crates/loom/tests/boot_order.rs`.

| Log | Tip | What it shows |
| --- | --- | --- |
| `fmt-0ee4eb8f9.txt`, `clippy-0ee4eb8f9.txt`, `xtask-0ee4eb8f9.txt` | `0ee4eb8f9` | EXIT=0 |
| `test-0ee4eb8f9.txt` | `0ee4eb8f9` | EXIT=0. `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast` (on the `COMMAND:` line): 2465 passed, 0 failed |
| `scn-0ee4eb8f9.txt` | `0ee4eb8f9` | Rust binary: `db-backup-b`, `db-backup-c`, the shutdown-marker scenario PASS; `db-backup-a` FAILS exactly as at the parent (its three task-create setup steps get 404; the board routes land in P8-3); 3/4, the run's EXIT=1 is that one scenario only |
| `mutants-r1-0ee4eb8f9.txt` | `0ee4eb8f9` | green control (31 run, 0 failed), then m5855, m5856, m5857, m5847, m5848 all KILLED by an assertion |
| `mutants-r2-0ee4eb8f9.txt`, `mutants-r3-0ee4eb8f9.txt` | `0ee4eb8f9` | m5855, m5856, m5857 again: the same kills, one failed test each (3 runs each, stable) |
| `red-clippy-unused-import-7a8a2e9f4.txt` | `7a8a2e9f4` | RED, history: the `ReleasePipe` commit left `use std::io::Write` unused in the test; fixed at `6e349d637` |
| `red-mutants-m5857-survived-6e349d637.txt` | `6e349d637` | RED, history: m5857 SURVIVED at that tip (the store's own DB thread holds the claim briefly after `drop(boot)`, so one immediate probe saw it claimed either way); m5855, m5856, m5847, m5848 killed there. Fixed at `0ee4eb8f9` by watching the claim for 1.5 s past that close |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt`, `scenarios-rust-linux-final.txt` | `2058e33be` | round 2 logs (EXIT=0; 2462 passed; same 3/4 scenarios); superseded by the `0ee4eb8f9` logs |
| `mutants-final.txt`, `mutants-repeat-2.txt`, `mutants-repeat-3.txt` | `2058e33be` | m5846 to m5854 (green control first per (crate, test, filter)); m5846, m5847, m5848, m5850, m5853 three runs each, stable. Its m5855 row (survived) is superseded below |
| `red-boot-order-two-failures-3406400fc.txt` | `3406400fc` | RED, history: `a_boot_dropped_after_the_claim_frees_the_home` (now correctly waits for a running job to return) and the first snapshot-gate attempt (a named pipe as `loom.db`: SQLite fails at once on a pipe, so the job did not stay running) |
| `red-xtask-rusqlite-in-loom-82f9320bd.txt` | `82f9320bd` | RED, history: `xtask check` allows `rusqlite` in `loom-store` only; the exclusive database hold moved to `loom_store::ExclusiveHold` (feature `test-hooks`) |
| `round1/` | `b09ebda6c` and earlier | round 1 logs, including the BAD-SPEC and fmt-red history |

**ABORTED, not results:** two earlier round 3 mutant runs at `16ac5c7da` HUNG (a killed mutant panicked while a boot job stayed blocked on the named pipe, which kept the test process alive) and were killed by exact pid; their output is not kept and nothing here cites them. The `ReleasePipe` drop guard in `boot_order.rs` is the fix, and every mutants leg now runs under `--run-s 580`.

## Mutants

| Id | Mutation | Result | Killed by (first failing, all runs) |
| --- | --- | --- | --- |
| m5846 | the old order: no claim at the head, the lock only at `Store::boot` | KILLED x3 (5 fail) | `a_boot_refused_by_the_home_lock_writes_nothing_under_the_home`, `a_boot_refused_on_a_fresh_home_creates_no_directory`, `a_boot_dropped_after_the_claim_frees_the_home`, and others |
| m5847 | `drop(lock)` then `Store::boot` (released and re-taken) | KILLED (round 2 x3; round 3 once: 20 fail) | `at_every_pause_a_probe_is_refused_exactly_when_the_boot_marks_the_home_locked` (round 2, 1 fail); at `0ee4eb8f9` the job gate tests and the refusal test fail too |
| m5848 | `mark_home_locked` after the dirs job | KILLED (round 2 x3; round 3 once: 2 fail) | the same probe test and `a_boot_that_fails_after_the_claim_frees_the_home` |
| m5849 | `mark_home_locked` never called | KILLED (4 fail) | `the_ported_steps_run_in_the_documented_order` and others |
| m5850 | lock claimed after the dirs are made | KILLED x3 (3 fail) | the two refusal tests |
| m5851 | `Store::boot_locked` drops the lock instead of handing it to the DB thread | KILLED (loom-store) | `db_thread::tests::a_store_booted_under_a_held_lock_keeps_that_lock_until_close` and `the_lock_outlives_the_last_handle_until_the_thread_closes_the_connection` |
| m5852 | the claim leaks on every path (`mem::forget` of a share) | KILLED (9 fail) | every test that takes the home again after a boot ends |
| m5853 | the boot snapshot job holds no share | KILLED x3 (1 fail) | `a_boot_dropped_while_its_snapshot_job_runs_keeps_the_home_claimed_until_the_job_returns` |
| m5854 | the `held` helper drops its share before the job runs | KILLED (loom lib) | `boot::tests::a_held_job_keeps_the_home_claimed_after_its_caller_is_gone_until_it_returns` |
| m5855 | the dirs job is not run through `held` | KILLED x3 (1 fail) | `a_boot_dropped_while_its_directories_job_runs_keeps_the_home_claimed_until_the_job_returns` |
| m5856 | the skill seed job is not run through `held` | KILLED x3 (1 fail) | `a_boot_dropped_while_its_skill_seed_job_runs_keeps_the_home_claimed_until_the_job_returns` |
| m5857 | the marker read-and-clear runs without a share | KILLED x3 (1 fail) | `a_boot_dropped_while_its_marker_job_runs_keeps_the_home_claimed_until_the_job_returns` (survived at `6e349d637`, see the RED log) |

m5855 to m5857 are killed on unix only: the three gate tests hold a boot job on a named pipe (`#[cfg(unix)]`). Windows has no such gate, so on Windows those three call sites are unpinned and only `held` itself (m5854) and the snapshot job are tested; the Lead's Windows leg runs the rest of the suite.

The round 1 README called m5847 and m5848 survivors that no test can see without a seam. That was wrong: polling `prepare` by hand and probing the claim after every pause needs no seam, and kills both.

## What the checks do not cover

- Windows cargo and scenarios were not run here (no cargo on this host). `a_boot_dropped_while_its_snapshot_job_runs_keeps_the_home_claimed_until_the_job_returns` relies on an exclusive SQLite lock keeping the online copy retrying for five seconds (`BUSY_RETRIES` x `BUSY_PAUSE`); its timing margin (drop, probe) is milliseconds, and Windows locking is unrun.
- The commondir walk has no gate of its own: it is pinned only through the `held` helper test (m5854), and no mutant removes its share.
- The three pipe-gated tests watch the claim for a fixed 1.5 s window after `drop(boot)` (a negative: a job that held no share would release it earlier). The window is witnessed by m5857, which frees the claim within milliseconds, but a slower release than 1.5 s would pass.
- `db-backup-a` stays red on the board's missing task-create route (P8-3).
- No scenario boots a second daemon against a locked home concurrently (grep of `judge/scenarios` for `daemon.lock|HomeLocked|home lock|second daemon` found two unrelated "already running" strings; the same style finds `db-backup-` in `b1-fsgit-r14-db-backup.mjs`).
