# a2a7ad2a — the periodic and pre-purge database backups assert the boot's pin

Rows B3 and B4 of `d13d92cd`, on the guard `300fcdd7` made reachable. B5 (`c477750e`), B6 (`7619ce82`) and B7 (`1532c45c`) reuse the helper this card builds.

## The contract

- `HomeAssert::claim() -> Option<HomeClaim>` hands out a share of the home claim (`HomeClaim` is opaque). `HomeGuard` returns a clone of the boot's pin, which holds the `HomeLock`; `None` once the store's close released the pin. It asserts nothing and does no filesystem work.
- `loom_store::run_in_home(home, stage, job)` (`crates/loom-store/src/home_job.rs`): takes the claim, moves it INTO the blocking closure, asserts `stage` as that closure's first statement, then runs `job(home)` (an owned `Arc`, so closures built on it are `'static`). This is the shape of boot's `held()`: the share lives exactly as long as the write, so a job that outlives its caller still holds the home claimed until it returns. It answers `Result<T, HomeJobError>`: `Refused` (the job never ran, or stopped at its own assertion), `Panicked` (logged by `run_in_home` and FAILED CLOSED: the panic is never resumed into the ticker or the handler task) and `Cancelled` (a `JoinError` that is not a panic; never a refusal, since nothing says the home moved). Every caller gets these policies; B5 to B7 call it for their writes.
- `take_backup_for_home(home, src, dest_dir, keep, reason, hold)` is built ON `run_in_home`, inside `tokio::time::timeout(BACKUP_TIMEOUT, ..)`. The job asserts "the backup" (the helper's first statement), then "the backup source opened" (the opened-file check) and "the backup source", with `hold` and the claim in the closure. A timeout drops the wait, never the job, so an abandoned job keeps the claim and `hold` until it returns. It is the only entry for a backup under the running daemon's home: `take_backup_holding` and `take_backup` (always-`Ok` guard, no opened check) are gone, and clippy now refuses `take_backup_guarded` and `no_opened_check` (`clippy.toml`, card a2a7ad2a) wherever an item-level `#[allow]` does not name why: the boot snapshot (`backup::before_migration`), `Store::boot_locked` (the unguarded boot entry), a `cfg(test)` snapshot helper and the pin premise test.
- A refusal is logged ONCE, in `take_backup_for_home` (`[backup] snapshot refused, nothing was copied or rotated: <refusal>`), so the ticker and the delete route share one line. The ticker keeps running and the next tick asks again. A refused pre-purge backup, a panic or a cancel is an error, and `backed_up_delete` fails the delete with HTTP 500 (`fault_shown`) before anything is touched: the refusal text for a refusal, the existing `could not take the pre-delete database backup` for a panic or a cancel.
- The boot snapshot keeps `take_backup_guarded` with the boot's own lock and stages; its `bounded` and refusal stash are not shared with the runtime path. `snapshot_asserted` is the part after the first assertion, and the first assertion now comes BEFORE the `src.exists()` probe (so a fresh home with no database is asserted too).
- `HomeGuard::new` is built just before `start_ticker` in `boot::run` and reused for `Prepared`. It is pure construction that reads the pin slot, which `ClaimHome` filled earlier, so no assertion can come before the pin exists and no `BOOT_ORDER` step moved (`docs/boot-order.md`, row 19).

## Wording

A refusal raised after the boot renders runtime text: `RealHomeRefused.runtime` (set by `HomeGuard` through `at_runtime`) selects `[run] REFUSING to write under LOOM_HOME (<home>) <clause>.` plus the stage suffix, with no advice to start again. `RefusalKind::clause` is the one clause per Rust-only kind that both the boot and the runtime renderers build on; the TS-worded `RealHome` and `Ambiguous` boot texts are unchanged. The delete's body is `the pre-delete database backup was refused: <refusal> — nothing was deleted`.

## Verdicts

- Delete route status (HTTP 500): KEEP the existing failed-backup shape, pinned by an existing test; a 409 was considered and not chosen (nothing about the request conflicts, the daemon declined to write).
- No TS twin: v0.32.0 has the boot snapshot, the ticker (`DbBackupWatcher`) and the pre-restart snapshot, all by path with no guard, and no pre-purge backup. The refusal, the held claim and the fail-closed panic are Rust-only. The pre-restart snapshot (TS `service.ts:6134`) has no Rust caller yet (card `bda8b62a`); it takes `take_backup_for_home`.
- `86dda757` (assert as the first statement of the job that writes), `070dec1a` (the pin lives to the store's close) and `f7c02809` (compare the opened file): KEEP, all three honoured. `d13d92cd`'s "no always-`Ok` guard for the ticker or the pre-purge backup": done for B3 and B4.

## Do not

- Do not give a backup under the home an always-`Ok` guard or `no_opened_check()`, or call `take_backup_guarded` from runtime code; clippy refuses it. Mutants m8354, m8362, m8432, m8433.
- Do not drop the claim before the job returns, or hold it in the awaiting future instead of the blocking closure. Mutant m8356.
- Do not rotate (or create anything) before the assertions: a refused tick leaves the destination exactly as it was. Mutant m8357.
- Do not let a refusal become `Ok(None)` or let the delete go on without a backup. Mutants m8355, m8358, m8431.
- Do not resume a job's panic into the caller, and do not call a cancel a refusal. Mutants m8427, m8428.
- Do not log a refusal at the caller as well as in the store, or not at all. Mutants m8429, m8430.
- Do not make `claim` a dummy in `HomeGuard`. Mutant m8360. Do not render a runtime refusal with the boot's text. Mutant m8361.
- A test double of `HomeAssert` (the gateway fixtures, `loom-store`'s `TestHome`) is test-only and returns a dummy claim; no production type may.

## Not covered

- A swap that lands between the assertion and the write it guards (the `86dda757` residual) is not closed; the rename and link shapes are covered only as `pin_tests` models them.
- The route-level test with the real guard (`boot_order.rs`) covers the link shape only; the fail-closed answer to a panic or a cancel in the delete route has no test (the helper's own tests cover the variants).
- The `Cancelled` variant is tested through `failure_of` on a real aborted task, not through a runtime shutdown.
- The pre-restart snapshot has no Rust caller to guard.
