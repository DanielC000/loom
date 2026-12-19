# Card a2a7ad2a: the periodic and pre-purge database backups assert the boot's pin

Record: `docs/decisions/a2a7ad2a-the-periodic-and-pre-purge-backups-assert-the-boots-pin.md`. Commits: round 1 on `0296a0bac`, round 2 (all crates, xtask) on `5d486fa65`, round 3 mutants on `ced20dbab`, round 4 (fmt, clippy, loom-store, the m8357 legs) on `f9ceb423d`, the code tip. Commits after round 2 touch only `#[cfg(test)]` code in loom-store, so the round 2 loom, gateway and xtask legs stand for the tip; that is an inference from the diff, not a re-run.

Legs ran through `judge/tools/gated-run.mjs --remote judgebox` with `batch.sh <commit> <tag> <leg>...` (one lock file, refuses a second copy) and `leg.sh`, Linux only. Every leg refuses below 40 GB free (the `DISK-FREE-KB` line is each log's reading; the lowest was 96.6 GiB). Mutant legs have their own target (`a2a7ad2a-mutant-target`); the `clean` leg (`box-5-clean`, `EXIT=0`, 114 GiB free) removed both targets and the temp dir. No log contains `error[E`. This host ran only `cargo check -j 2 --locked -p loom-store -p loom-gateway -p loom --all-targets` (`host-check-2`, `EXIT=0`; `host-check-1` was red on one missing struct field, fixed), which compiles the Windows paths.

The first combined compile of 300fcdd7 and f1b2ee8b8 on this card: nothing outside its scope failed.

## Legs (first `EXIT=` line of each log)

| Round | Leg | Log | Exit | Disk free GiB |
| --- | --- | --- | --- | --- |
| 1 | fmt | `box-1-fmt` | 1 (formatting only, fixed) | 127.0 |
| 1 | clippy | `box-1-clippy` | 0 | 124.2 |
| 1 | loom-store | `box-1-test-store` | 101 (my abandoned-job test parked on every assertion, not the first; fixed) | 122.6 |
| 1 | loom-gateway / loom | `box-1-test-gateway` / `box-1-test-loom` | 0 / 0 | 115.0 / 113.3 |
| 2 | fmt, clippy | `box-2-fmt`, `box-2-clippy` | 0, 0 | 118.5, 118.2 |
| 2 | loom-store (1227 passed) | `box-2-test-store` | 0 | 117.0 |
| 2 | loom-gateway (704 + 17) | `box-2-test-gateway` | 0 | 112.1 |
| 2 | loom (1293 lib, `boot_order` included) | `box-2-test-loom` | 0 | 108.5 |
| 2 | xtask ci | `box-2-xtask` | 0 | 107.8 |
| 3 | fmt, clippy, loom-store | `box-3-fmt`, `box-3-clippy`, `box-3-test-store` | 0, 0, 0 | 113.2, 112.3, 110.3 |
| 4 | fmt, clippy, loom-store | `box-4-fmt`, `box-4-clippy`, `box-4-test-store` | 0, 0, 0 | 112.2, 107.1, 106.4 |

## Mutants (m8354 to m8362 used; m8363 to m8368 released)

All `EXIT=101` except where noted, no `error[E`. Patches are under `mutants/`; the leg name is `mutant-<crate>-<name>`.

| Mutant | Mutation | Kill (panic line) | Disk free GiB |
| --- | --- | --- | --- |
| m8354 | the always-`Ok` guard and `no_opened_check()` restored | store: `backup.rs:502` and `:513` (a refused snapshot returned `Ok(Some(..))`), `:538` (the guard was never reached). loom: `backup_guard.rs:176` ("a tick of a swapped home passed") and `:193` ("a tick after the close passed"); the away-and-back tests die at `:105`/`:140` ("the home path did not go away and back"), because their hooks live in the guard the mutant skips, so those four are premise kills, not behaviour kills | 117.8, 132.8 |
| m8355 | the refusal swallowed (`Err` becomes `Ok(taken)`) | store: `backup.rs:502`, `:513`. loom: boot tests `pin_tests.rs:744`/`:128`/`:990` and `backup_guard.rs:109` ("a snapshot of a handle opened in the other home was accepted") | 149.1, 149.1 |
| m8356 | the claim dropped before the job returns | store `backup.rs:542` ("the abandoned job did not hold the claim") | 144.6 |
| m8357 | a refusal still rotates | round 3 store leg SURVIVED (`EXIT=0`, `box-3-mutant-store-m8357`): the store test refused only at the first assertion, before the arm the mutant edits. Fixed by refusing at each guarded stage. Round 4: store `backup.rs:508` ("a snapshot refused at the backup source opened rotated or wrote"); loom `backup_guard.rs` "a refused tick copied or rotated" (left: one file) | 136.7 (survivor), 96.6, 97.8 |
| m8358 | the delete proceeds on a refused backup | gateway `project_routes/tests.rs:37` (the route answered 200 with `backup:""`) | 132.1 |
| m8359 | the helper asserts after the job | store `home_job.rs:55` ("the job ran after a refusal") | 126.0 |
| m8360 | `claim` is a dummy | loom `backup_guard.rs:209` ("the claim did not hold the home") | 120.1 |
| m8361 | the runtime wording is the boot text | loom `backup_guard.rs:82`, five tests ("the refusal is not worded for a running daemon: [boot] REFUSING to start: ...") | 114.5 |
| m8362 | `assert_opened` replaced by `assert` | loom `backup_guard.rs:109` and `:144` (a snapshot / pre-purge backup of a handle opened in the other home was accepted), link and rename shapes | 108.8 |

A first m8354 store leg (`box-m-mutant-store-m8354-...`, only a `RAM-GATE` line) was stopped by me after it hung 28 minutes: the always-`Ok` mutant never reached the abandoned-job test's guard, which waited on a channel with no bound. The test now waits with a 60 s bound (the kill above is its "never reached the guard" line). I killed my own three remote processes by exact pid and removed that run's checkout.

## Windows

Round 1 (the Lead's collect, snapshots of `a414582a2` and each committed patch, no `error[E`): `cargo` passed 12/12 expected tests on Windows and Linux, and every mutant m8354 to m8362 FAILED at all of its predicted tests on Windows (m8354 failed 4 tests, 2 predicted; m8361 failed 3, 2 predicted). The predicted-only Windows kills of m8354, m8361 and m8362 are therefore verified for round 1's code.

Round 2 requests, validated by `validateRequest` (no problems), not yet run: `windows/cargo-r2.json` (windows + linux, 15 expected tests) and `windows/m8354-*-r2.json` to `m8431-*-r2.json` (Windows only, one per mutant that a Windows run can judge; m8432 and m8433 are clippy mutants and run on the box only). The rename-shape tests are `cfg(unix)`.

# Fix round (R1 to R6 of the gen 583 ruling)

Code tip `27f1c9840` for every leg below (the commits after it add the leg script fix, logs and the decision record). Legs ran through `leg.sh`, which now runs each one through `box-cargo-leg.sh` read from rust-port (`git show rust-port:judge/ci/box-cargo-leg.sh`, not committed here): `tar -x -m` extraction, the 40 GB disk and RAM floors, and the `DISK-FREE-KB` reading first in every log (lowest 141 GiB). No log contains `error[E`. The host's `cargo check` was skipped: free RAM was under the gate (2.1 GB).

| Leg | Log | First `EXIT=` | Disk free GiB |
| --- | --- | --- | --- |
| fmt (first run red: formatting; fixed) | `box-6-fmt`, `box-7-fmt` | 1, 0 | 135, 134 |
| clippy (first run red: a borrowed guard escaped `run_in_home`'s closure, fixed by handing the job an owned `Arc`) | `box-6-clippy`, `box-7-clippy` | 101, 0 | 135, 134 |
| loom-store (1229 passed) / loom-gateway / loom (1293 lib, `boot_order` with the new route test) | `box-8-test-store`, `-test-gateway`, `-test-loom` | 0, 0, 0 | 168, 167, 165 |
| xtask ci | `box-8-xtask` | 0 | 162 |
| clean | `box-10-clean` | 0 | |

What each ruling item changed:

- R1: `take_backup_for_home` is built on `run_in_home` inside `tokio::time::timeout`; the duplicate claim plumbing and the refusal stash are gone from that path. A panic is logged and answers `HomeJobError::Panicked`, a cancel `Cancelled`, neither a refusal; the delete route answers 500 for both.
- R2: `clippy.toml` refuses `loom_store::take_backup_guarded` and `loom_store::no_opened_check`. Item-level `#[allow]`s with reasons: `backup::before_migration`, `Store::boot_locked`, the `cfg(test)` helper `backup::snapshot` and the `backup_premise` test (four, all that clippy asked for). The counter-mutant is refused (m8432 below), and the `boot_locked` allow is necessary (m8433).
- R3: the refusal is logged once, in `take_backup_for_home`; the ticker's own line is gone. The loom tests capture the log (the `spawn::testing::capture` idiom) and count one line.
- R4: `crates/loom/tests/boot_order.rs::a_permanent_delete_over_a_swapped_home_is_refused_by_the_boots_pin_and_deletes_nothing`: a booted home behind a link, the served state, `DELETE /permanent` over a real socket after the link was retargeted: 500 with the runtime refusal, the project kept, no pre-purge file; the control after the link is restored deletes and takes one snapshot.
- R5: the docs fixes (`cutover-notes.md` row: TS column "None (Rust-only)"; `takePrePurgeBackup` dropped from `backup.rs`; the `HomeGuard::new` move named in the record and in `boot-order.md` row 19; the `home_guard.rs` doc reworded; this Windows section).
- R6: the clippy allow in `home_job.rs` is item-level; the Rust-only refusal kinds have one `RefusalKind::clause` that both renderers use (the boot's wording of `HomeMoved`, `DatabaseIsLink` and `LockNotAtHome` changed slightly, each still carries its remedy); the first assertion now comes before the `src.exists()` probe, and no boot test changed (the loom leg is green).

## Mutants of the fix round (m8427 to m8433 used; m8434 released; m8354 to m8362 re-derived on the new code under the same ids and re-run)

All `EXIT=101`, no `error[E`, each log recompiles its own crate (a loom leg also recompiles `loom-store` and `loom-gateway`). Leg `mutant-<crate>-<name>`; the first loom legs (`box-8-mutant-loom-m8354`, `-m8355`) show `EXIT=0` because the script ran `a; b` and the second command passed: they hold the kills (four failed tests each) but their `EXIT=` line is misleading, so both were re-run as `box-9` with `a && b`.

| Mutant | Kill (panic line) | Disk free GiB |
| --- | --- | --- |
| m8354 always-`Ok` guard for the later stages | store `backup.rs:537` (`box-8`); loom `backup_guard.rs:109`/`:146` ("the home path did not go away and back": premise kills, since the hooks live in the guard the mutant skips) | 161, 156 |
| m8355 a refusal swallowed | store `backup.rs:537` (`box-8`); loom `backup_guard.rs:113` and `:151` ("a snapshot / pre-purge backup of a handle opened in the other home was accepted") | 158, 156 |
| m8356 claim dropped before the job | store `home_job.rs:127` and `backup.rs:577` ("the abandoned job did not hold the claim") | 156 |
| m8357 a refused tick still rotates | store `backup.rs:541` | 156 |
| m8358 the delete proceeds on a refused backup | gateway `project_routes/tests.rs:37` (200 with `backup:""`); loom `boot_order.rs:1957` (the real-guard route test answered `HTTP/1.1 200 OK`) | 156, 155 |
| m8359 the helper asserts after the job | store `home_job.rs:85`, `backup.rs:538`, `:550` | 155 |
| m8360 `claim` is a dummy | loom `backup_guard.rs:220` | 155 |
| m8361 boot wording at runtime | loom `backup_guard.rs:85` (five tests) | 155 |
| m8362 `assert_opened` replaced by `assert` | loom `backup_guard.rs:113`, `:151` | 155 |
| m8427 a job panic re-raised into the caller | store `home_job.rs:101` ("a job that panics" propagates out of `run_in_home`) | 155 |
| m8428 a cancel mapped to a refusal | store `home_job.rs:111` | 155 |
| m8429 the refusal log dropped | loom `backup_guard.rs:115` and `:154` (zero lines, expected one) | 155 |
| m8430 the refusal logged twice | loom `backup_guard.rs:115` and `:154` (two lines) | 155 |
| m8431 the served state's guard fails open | loom `boot_order.rs:1957` (only the real-guard route test can see it) | 155 |
| m8432 the ticker calls `take_backup_guarded` with an always-`Ok` guard | clippy RED: `use of a disallowed method loom_store::take_backup_guarded` and `loom_store::no_opened_check` | 155 |
| m8433 the `boot_locked` allow removed | clippy RED: `use of a disallowed method loom_store::no_opened_check` (the lint is live inside `loom-store`) | 155 |

Not covered (round 2): no test makes the delete route see a `Panicked` or `Cancelled` answer; `Cancelled` is tested through `failure_of` on a real aborted task, not a runtime shutdown. An earlier first batch on this round was stopped by me after it showed the `a; b` problem: I killed my one remaining remote process by exact pid and removed its checkout.

# Diagnosis round (Windows r2: the route test's teardown)

Cause (read from the code, to be confirmed by the Windows r3 request): the route test provokes a real refusal, which marks the home refused (`BootProgress::home_refused`), and `close_permit` then answers "do not close" at the store's close (decision 070dec1a: a refused home's connection is never closed, since closing a WAL database unlinks `-wal` and `-shm` by the path it was opened at). The store's handle on `loom.db` therefore stays open until the process ends. Linux deletes an open file; Windows cannot (os error 32), so `TempHome::remove`'s strict removal failed after 200 tries. It is a consequence of the designed behaviour, not a leak in the pre-purge backup or the delete path: the refused job asserted at its first stage and opened nothing. Nothing about it is new to this card; any runtime refusal marks the home refused (card 300fcdd7).

Fix: the test's home is `TempHome::leaving_the_store_open`, which tries the removal once and never fails the test (the files stay until `cargo clean`), and the test now asserts `progress.home_refused()` so the reason is pinned. Not run on Windows: `windows/cargo-r3.json` (windows + linux) and `windows/m8431-served-state-guard-fails-open-r3.json` are validated and ready for the Lead.

Legs on the merged tips (first `EXIT=`): after merging rust-port at `e020e6244`: `box-11` fmt 0, clippy 0, loom-store 0, loom-gateway 0, loom 101 (one failure, below), m8360 and m8431 101 (kills at `backup_guard.rs:220` and `boot_order.rs:1972`, "HTTP/1.1 200 OK"). After merging rust-port again at `e8959dac7` (b96529d1 landed): `box-15` fmt 0, clippy 0, loom-store 0, loom-gateway 0, loom 0 (route test `ok`), m8360 101 (`backup_guard.rs:220`), m8431 101 (`boot_order.rs:1972`). Lowest disk free 150 GiB.

The one red loom leg (`box-11-test-loom`): `resume::tests::recycle_settle::halted::hand_back::the_watch_retries_a_refused_hand_back_marker_on_its_next_tick_and_files_everything_once` ("timed out waiting for the degraded alert or the watch's end", `recycle_settle.rs:87`), a module this card never touched. It passes alone on this tip (`box-12a`) and on the rust-port tip (`box-12p`), the whole loom suite passed on the rust-port tip (`box-12p-test-loom`) and twice on this tip (`box-13a`, `box-13b`). So it is intermittent under the full suite's load (1 red in 4 full runs on this tip, 0 in 1 on the parent), and I did not show it red at the parent: its cause is undiagnosed.
