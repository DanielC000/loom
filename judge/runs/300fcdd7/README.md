# Card 300fcdd7: the boot's home pin handed to runtime code as a shared guard

Record: `docs/decisions/d13d92cd-runtime-by-path-writes-after-the-store-opens.md` (which this card makes reachable; B3-B6 wire it in their own cards). No call site changes behaviour.

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` on code tip `8edd409d5` (Linux). Mutant legs have their own target dir (`300fcdd7-mutant-target`). Every leg refuses below 40 GB free; no log contains `error[E`. This host ran only `cargo check -j 2 --all-targets` (exit 0, no warnings), which compiles the Windows paths.

| Leg | Log | Result | Disk free GiB |
| --- | --- | --- | --- |
| fmt | `box-fmt-1` (red: two long assertions, fixed) / `box-fmt-2` | exit 0 | 130.7 / 131.5 |
| clippy | `box-clippy-1` | exit 0 | 145.0 |
| control (`boot::`, `real_home::`, `stopping::`, `shutdown_marker::`, `backup::`) | `box-control-1` | 131 passed, the 8 `home_guard` tests among them | 160.5 |
| loom-gateway | `box-test-gateway-1` | 703 + 17 passed | 154.3 |
| loom-store | `box-test-store-1` | 1219 passed | 150.5 |
| loom (all targets, includes `boot_order`) | `box-test-loom-1` | exit 0 (1274 lib passed) | 141.3 |
| xtask ci | `box-xtask-1` | exit 0 | 126.7 |

## Mutants (ids m8190 to m8193 used; m8194 to m8199 released)

| Mutant | Mutation | Kill |
| --- | --- | --- |
| m8190 | a fresh pin taken at runtime instead of the boot's | `home_guard.rs:19` (a held lock moved along with a retargeted home PASSED the guard) and `:21` (a swap to another plain home refused as `LockNotAtHome`, not `HomeMoved`) |
| m8191 | a write after the store closed passes | `home_guard.rs:150` ("the guard passed after the store closed") |
| m8192 | `assert_opened` drops the opened-file compare | `home_guard.rs:112`, link and rename shapes (a handle opened in the other home passed) |
| m8193 | a write after the close marks the home refused | `home_guard.rs:153` ("a write after the close marked the home refused") |

## Windows

`windows/cargo.json` (windows + linux) and `windows/m8190.json` to `m8193.json` (Windows only), validated by `validateRequest`: `cargo expectTests=9 testFilter=3 []`, each mutant `expectTests=1 testFilter=1 []`. The rename-shape test is `cfg(unix)` and runs on the box only. Round 1 ran on Windows at source tip `5457df795` (collected under `win-r1-*/`, each with a SUMMARY.txt): `win-r1-cargo` windows 9 passed `EXIT=0` and linux 10 passed `EXIT=0`; `win-r1-m8190` (2 failed), `-m8191`, `-m8192`, `-m8193` (1 failed each) all `EXIT=101`, the named kills. The lock-carry test renames the HELD lock file on Windows, as `pin_tests::a_held_lock_moved_along_with_a_retargeted_home_is_refused_by_the_pin_alone` already does, and passed there.

## Round 2 (review fixes; code tip `e8a2299f3`, box logs `box-r2-*`, Linux)

The released-pin arm is one private helper (`HomeGuard::on_pin`) that `assert` and `assert_opened` both call; the inherent `assert`/`assert_opened` are gone (the trait is the only surface); `BootProgress::pin` and `real_home::claim_and_pin` are `pub(crate)` (no other crate calls either); `boot_guard_of`/`opened_check_of` adapt a `HomeAssert` for `take_backup_guarded`; both trait methods are in `clippy.toml` `disallowed-methods`. Patches m8190 to m8193 above are for the round 1 code (the `assert` arm they edit moved into the helper); m8194 is the round 2 mutant.

| Leg | Log | Result | Disk free GiB |
| --- | --- | --- | --- |
| fmt | `box-r2-fmt-1` (red: three formatting diffs, fixed in `e8a2299f3`) / `box-r2-fmt-2` | `EXIT=1` / `EXIT=0` | 157.5 / 159.5 |
| clippy | `box-r2-clippy-1` (tip `00270b494`) / `box-r2-clippy-2` | `EXIT=0` / `EXIT=0` | 169.7 / 158.8 |
| loom-store | `box-r2-test-store-1` | `EXIT=0` (1221 passed, both adapter tests) | 146.7 |
| loom-gateway | `box-r2-test-gateway-1` | `EXIT=0` (703 + 17 passed) | 139.1 |
| loom (all targets) | `box-r2-test-loom-1` | `EXIT=0` (1275 lib passed, `boot_order` included) | 133.1 |
| xtask ci | `box-r2-xtask-1` | `EXIT=0` | 120.6 |
| m8194, the helper's `None` arm returns `Ok` | `box-r2-mutant-m8194-released-pin-arm-passes` | `EXIT=101`, killed at `home_guard.rs:152` (`assert`) and `:171` (`assert_opened`, the new test) | 155.5 |

Windows round 2 (source tip `6fb831692`, collected under `win-r2-*/`, run ids and snapshot shas in `win-r2-SNAPSHOTS.txt`): `win-r2-cargo` windows 11 passed `EXIT=0` and linux 12 passed `EXIT=0` (all 11 expected tests on both); `win-r2-m8194`, `-m8190-r2`, `-m8193-r2` (2 failed each) and `-m8192-r2` (1 failed) all `EXIT=101` at their predicted tests (m8194 and m8193-r2 at the two released-pin tests, m8190-r2 at the lock-carry and plain-swap tests, m8192-r2 at the opened-check test), no `error[E`.

Re-derived round 1 mutants (same ids, new `-r2` patches against the final code, logs `box-r2-mutant-<name>-r2`, all `EXIT=101`, no `error[E`; mutant legs share `300fcdd7-mutant-target`, separate from the non-mutant target):

| Mutant | Mutation | Kill | Disk free GiB |
| --- | --- | --- | --- |
| m8190-r2 | `assert` asserts a pin taken NOW (`retaken`) | `home_guard.rs:20` (the lock-carry swap passed the guard) and `:22` (the plain swap refused as `LockNotAtHome`, not `HomeMoved`) | 139.0 |
| m8192-r2 | `assert_opened` drops the opened-file compare | `:113`, link and rename shapes (a handle opened in the other home passed) | 143.7 |
| m8193-r2 | the empty-slot arm marks the home refused | `:155` (`assert` after the close) and `:174` (`assert_opened` after the close) | 137.9 |

m8191 (a write after the close passes) is covered by m8194, which edits the same arm in the shared helper; it was not re-run. Windows requests for the three: `windows/m8190-r2.json`, `m8192-r2.json`, `m8193-r2.json`, validated, not run.

No log contains `error[E`. Windows requests for this round, validated: `windows/cargo-r2.json` (`expectTests=11 testFilter=3 []`) and `windows/m8194.json` (`expectTests=2 testFilter=1 []`); not yet run.
