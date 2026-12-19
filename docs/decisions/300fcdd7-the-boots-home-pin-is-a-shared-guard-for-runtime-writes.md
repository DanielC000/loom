# 300fcdd7 — the boot's home pin is a shared guard that runtime writes assert

Prerequisite of the by-path guard cards `a2a7ad2a` (backups), `7619ce82` (skills store), `c477750e` (claude-usage) and `1532c45c` (settings sweep). Follows `d13d92cd` (which lists every by-path write after the store opens and rules B3 to B6 GUARD), `86dda757` (the pin), `070dec1a` (the stop marker and the store close) and `f7c02809` (the opened-file check). This card changes no call site's behaviour: it only makes the boot's pin and opened check reachable from runtime code.

## The contract

- `loom_store::HomeAssert` (`crates/loom-store/src/error.rs`): `assert(stage)` and `assert_opened(stage, &OpenedDb)`, both `Result<(), GuardRefused>`, both blocking. It sits in `loom-store` so the gateway, the skill store and the backup code can hold it without depending on `loom`, where `HomePin` lives.
- `loom::home_guard::HomeGuard` implements it. It holds a `BootProgress` clone and the home's display string, and nothing else: each call clones the boot's pin out of the SAME slot (`BootProgress::pin`) that `release_pin` clears, drops the slot's lock, and asserts that pin. So a runtime assertion compares the `{dev, ino}` the boot took; `HomePin::take` stays private and no runtime path can mint a pin.
- Reach: `Prepared.home_guard`, then `wiring::Held` into `AppState.home: Arc<dyn HomeAssert>`. A guarded writer takes it from the state and asserts as the FIRST statement of its own blocking job (`070dec1a`). `boot_guard_of` and `opened_check_of` (next to the trait) turn it into the `BootGuard` and `OpenedCheck` that `take_backup_guarded` takes, so no writer hand-writes them.
- `clippy.toml` lists both trait methods in `disallowed-methods`, as it lists `PauseLatch::new`: a call site carries a scoped `#[allow]` whose reason says it is inside the job's `spawn_blocking`.

## `PinReleased`

Once the store's close released the pin (`close_permit` then `release_pin`, `boot.rs:391-395`, `stopping.rs:113`), the slot is empty and both assertions refuse with `RefusalKind::PinReleased`, a kind of its own (not `HomeMoved`: nothing moved). The shared empty-slot handling is one private helper (`HomeGuard::on_pin`), so `assert` and `assert_opened` cannot differ.

The refusal does NOT run the pin's `on_refusal` and does NOT set `home_refused`. This is defensive, and not because it would break the stop today: the stop marker is written before the close, and `marker_verdict` (`stopping.rs:125`) already refuses on an empty slot, so marking the flag after the close has no observable effect now. The reason is that `home_refused` means "a real swap was seen". A later reader of that flag (a crash log rule, a status route) must never find it set by a late write that saw no swap.

## Lock lifetime is unchanged

`HomeLock` is an `Arc<File>` (`loom-store/src/home_lock.rs:17-18`); the OS lock is released when the last share drops. Shares: the boot's lock clones, the pin (`HomePin.lock`), and the closures that hold a pin. The boot's slot is cleared by `close_permit` (`boot.rs:395`) or, on a refused boot, by `HomeClearance::drop` (`stopping.rs:79`). `HomeGuard` stores no `HomePin` and no `HomeLock`, so once the slot is empty it holds no share. The only extra share is the clone `pin()` returns, which lives for one assertion. Boot's `stage_guard`, `opened_check` and `close_permit` were left byte-identical for this reason.

## Verdicts on the earlier records

`86dda757` (assert in the write's own job, never copy the predicate), `070dec1a` (the pin lives to the store's final close) and `f7c02809` (the opened-file compare, never a path assertion after the open): KEEP, all three honoured. `d13d92cd`'s "do not hand the ticker, the pre-purge backup or the skill store an always-`Ok` guard" stays binding for B3 to B6, which this card leaves as they were.

## Do not

- Do not mark `home_refused` (or run `on_refusal`) on a released pin. Pinned by `a_write_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused` and `an_opened_handle_checked_after_the_store_closed_...`.
- Do not mint a pin at runtime (`HomePin::take`, `claim_and_pin`, a re-stat of the home path as the reference). A pin taken now is the swapped-to home's and passes. Pinned by `a_held_lock_moved_along_with_a_retargeted_home_refuses_the_shared_guard_by_the_boots_pin`.
- Do not retain a pin clone, or a `HomeLock` share, past one assertion: it would hold the home claim past the store's close.
- Do not call the assertions on an async runtime thread, or after an `.await` that precedes the write: they stat the filesystem, and an answer given before an await is not the answer the write acts on.
- Do not give `HomeAssert` an implementation that returns `Ok` for tests and keeps doing so in production.
- Do not take the opened check before the open or replace it by `assert` (`f7c02809`): `assert_opened` is the only call that sees the file the connection holds.

## Tests

`crates/loom/src/boot/pin_tests/home_guard.rs` (an unswapped home passes; a swap to another plain or the protected home refuses and stops the marker; a held lock moved along with a retargeted home refuses by the pin alone; a store opened through an away-and-back path is refused by the opened compare, link shape and, on POSIX, rename shape; a write and an opened handle after the close are refused as released), `crates/loom/tests/boot_order.rs` (the gateway state carries the boot's pin), `crates/loom-store/src/error.rs` (a refusal propagates through each adapter). Mutants `m8190` to `m8194` and their kills: `judge/runs/300fcdd7/README.md`.

## Not covered

No call site uses the guard yet. A swap landing between an assertion and the write it guards is not closed (the `86dda757` residual). Windows behaviour of the lock-carry test is as the existing carry test's.
