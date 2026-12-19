# 4efe2dc4: the Rust home-lock tests that failed only in the full parallel lib run

**Mechanism.** A flock belongs to the open file description, not the fd. A child forked by another test thread keeps a copy of the description until its `exec`, so a lock the test already dropped is still held for that instant and `HomeLock::acquire` returns `HomeLocked`. Not a path or env collision, not an async drop: `HomeLock` release is synchronous. `forklock.rs` (`box-probe.txt`): 0 relock failures in 1,400,461 rounds with no spawner thread, 730,592 of 988,015 and 715,609 of 981,777 with four.

**Reds before the fix** (`cargo test -p loom --lib`, judgebox, commit d7a55580e): 7 of 32 parallel runs (`box-loop-par-a.txt` 1/12, `box-loop-par-b.txt` 6/20), exactly three tests: `physical.rs` :99 (x4), `physical.rs` :73 (x2), `boot.rs` :504 (x1). Control `--test-threads=1`: 0 of 8 (`box-loop-st-a.txt`, killed at its time cap; only suggestive, the probe is the proof).

**Fix.** `HomeLock::acquire_once_released(home, bound)` (`loom-store`, `test-hooks`/`cfg(test)` only): retries only `HomeLocked`, yields between attempts, fails at the bound with the attempt count. Used by the three lib tests, `boot.rs`'s held-job wait, `db_thread.rs`'s outlive test, `boot_order.rs`'s `reacquire`, and `home_normalised_once.rs`. The canonical-form test no longer re-acquires: it holds one claim per directory and asserts each later spelling is refused naming that claim's lock file.

**After the fix:** 0 of 36 parallel full lib runs (`box-loop-fix-b/c/d.txt`; `box-loop-fix-a.txt` is a red of my first rewrite, a test bug fixed in the next commit: it assumed one directory where the spellings name two). `fmt`, `clippy -D warnings`, `cargo test --workspace` and `cargo xtask ci` green on the box (`box-fmt-r3.txt`, `box-clippy-r2.txt`, `box-test-workspace.txt`, `box-xtask.txt`). The box legs are Linux. Windows: GitHub run 49750629270 on snapshot 28a4ef9a1749da3fe2c269f4f0333b9dc58598da (rust-port 3a26391b3 merged with tip f625e2c5e; request `windows-cargo-request.json`, logs and `SUMMARY.txt` under `windows/`): `loom-store` and `loom` filtered tests, 9 passed and 0 failed on both windows and linux, with the 6 expected tests present on both. That covers the helper's two unit tests, the `boot.rs` / `db_thread.rs` call sites and `a_boot_on_a_dotdot_home...`; the cfg(unix) physical tests, `boot_order.rs` and `home_normalised_once.rs` are not in that filter, so they have no Windows run.

**Mutants** (each run on its own fresh upload):
| Mutant | Result |
|---|---|
| env home keyed on the physical identity (`real_path`) | `box-mutant-physical-key-r2.txt`: both physical tests red (`physical.rs:78` locked directory, `:107` contention) |
| refused boot leaks its lock (`mem::forget`) | `box-mutant-leak-boot.txt`: red at the helper's 10 s bound, "the refused boot released its claim: ... after 136574 attempt(s) over 10s" |
| `drop(plain)` replaced by `forget(plain)` in the :99 control | `box-mutant-leak-99.txt`: red at the 10 s bound, "control: once released" |
| re-check after the claim removed (2886c540 m1) | `box-mutant-m1.txt`: red, "the swapped home was not refused at the re-check" |
| re-check moved above the claim (2886c540 m2) | `box-mutant-m2.txt`: red at `names_in(&stamp)` (the claim never created the directory), not at the helper |

The leak mutants and m1/m2 ran at commit 023e3ae01; the `physical.rs:73` rewrite came after, so only the physical-key mutant was re-run on af4c96ed4. The `boot.rs` and :99 code those mutants exercise is unchanged between the two commits.

Not covered: the single-thread control is weak; the Windows run covers only the filtered tests named above; the `boot_order` red seen in 6a7ca130's box run was not reproduced here (its log is `judge/runs/6a7ca130/r3-test-at-3611475f0.txt` on rust-port once 6a7ca130 lands; it was not on my base); `loom-store` integration binaries `home_reclaim.rs`, `home_lock_fork.rs` and `loom` binaries `close_releases_home.rs`, `failed_boot_release.rs` keep their immediate re-claim on purpose (they spawn nothing, and "free the moment close returns" is the contract they pin).

Reproduce: `node judge/tools/gated-run.mjs --remote judgebox <log> -- sh judge/runs/4efe2dc4/leg.sh <40-hex> <build|loop par 12|fmt|clippy|wstest|xtask|mutant-*>`.
