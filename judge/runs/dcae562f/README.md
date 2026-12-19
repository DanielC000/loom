# Card dcae562f: the trust lock breaks and releases by incarnation

Ports primary `1e2bdb9c` (TS record `docs/decisions/1e2bdb9c-trust-lock-break-and-release-by-incarnation.md`) into `crates/loom-engine/src/trust_lock.rs` and the new child `trust_lock/removal.rs`; `loom-pty` gains `handle_ino`. Behaviour notes and decision verdicts: `docs/cutover-notes.md`, section "loom-engine: trust lock incarnation".

**Windows, previous tree:** run 47979898586 was GREEN on tree `4d6a045ef36388ce904f9b4fb2664dfecc2e70f5` (Windows 397 passed / 0 failed, Linux 400 / 0, all 10 `expectTests` ran), collected byte-identically into `windows-47979898586/` with `collect.mjs --tree 4d6a045e…` (the SOURCE tree; `completeness=UNCHECKED`, a `--tree` run has no request to plan from). **That run does not cover the final-round tree**; the final evidence is the next paragraph.

**Final Windows and Linux evidence (code tip `f9e1137db`):** run 47982946542, request `request-cargo.json` (12 `expectTests`), on the Lead's trial merge `75477100e9c79c5c4342a5eb95a034f0923492d2` of `b0b784260` onto `rust-port` `cf56e0bd5` (SOURCE tree `84404bd65b130c9cac01f8a089424cb4b312455d`). Windows EXIT 0 (399 passed, 0 failed, 0 ignored) and Linux EXIT 0 (402 / 0 / 0); all 12 `expectTests` ran `ok` on both, including the two final-round tests. Collected byte-identically into `windows-47982946542/` with `collect.mjs --tree 84404bd6…` and no `--request` (collect refuses the request file, which carries no `sourceTree`), so `completeness=UNCHECKED`. Mutant ids m6251 to m6262 and m6271 to m6272 were used; no others.

**Combined-tree (landing) evidence:** `rust-port` then moved to `4cbed0d65` (card 3a landed), and the Lead re-ran Windows on the trial merge `95cfbfd93863d0a9656b3231592cd0fb36b1d268` of `b0b784260` onto it (SOURCE tree `d63f47fa1fd54945601910c7fc67db81e92204bb`): run 47983830733, same `request-cargo.json`, Windows EXIT 0 and Linux EXIT 0, 12/12 `expectTests` `ok` on both, 0 failed. Collected byte-identically into `windows-47983830733/` with `collect.mjs --tree d63f47fa…` (no `--request`, `completeness=UNCHECKED`). This, not the run above, covers the tree that lands.

Every log is `judge/runs/dcae562f/leg.sh <commit> <leg>` through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, box `MemAvailable` at least 6815744 kB). **All Linux. Windows has NOT been run**: `request-cargo.json` is the Lead's Windows leg (10 `expectTests`, `expectOses: ["windows"]`).

**Final round (tip `f9e1137db8863d74734002c458ca577b9545ae5d`, all Linux on judgebox):** `fmt-r2.txt`, `clippy-r2.txt`, `test-r2.txt` (`LOOM_TEST_NO_SKIP=1`, 39 `test result: ok`, none failed or ignored) and `xtask-r2.txt` all EXIT 0; `mutants-r2.txt`: control green (46 tests, 0 failed), **m6271 KILLED** (`race::w1_after_a_mismatched_break_the_stuck_memo_is_keyed_on_the_live_holder_*`: `Ok(live) => stat = live` replaced by keeping the judged holder's stat) and **m6272 KILLED** (`the_stat_failure_backoff_restarts_at_one_millisecond_after_a_stat_that_succeeds`: the `stat_fail_attempt = 0` reset removed), each by an assertion, one failed test each.

Code tip of the first-round `fmt-final`, `clippy-final`, `test-final`, `xtask-final`: `7d1824984231f20186449c7776f31634fd4d200a` (`clippy-final` ran at it; the other three too). `mutants-1`/`mutants-2` ran at `68f7acdf`/`05f13737a`, whose code differs from the tip only by one `type` alias in a test file (not a mutated file).

| Log | Result |
| --- | --- |
| `check-1-red-lockfile.txt` | RED, history: `cargo check --locked` refused because `Cargo.lock` lacked the new `tracing` edge of `loom-engine`; fixed in a lockfile commit |
| `fmt-final.txt` | `cargo fmt --all -- --check` EXIT 0 |
| `clippy-final.txt` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT 0 (an earlier run was red on `clippy::type_complexity` in a test, fixed with a type alias) |
| `test-final.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`: EXIT 0, 39 `test result: ok` lines, no failure, no ignored test |
| `xtask-final.txt` | `cargo --locked xtask ci` EXIT 0 |
| `mutants-1.txt`, `mutants-2.txt` | m6251 to m6262: **12 of 12 KILLED by a failing test**, control green (44 tests, 0 failed). m6262 was MISBUILT in `mutants-1` (E2282: its `new` text left `break_failure` untyped), re-specified and KILLED in `mutants-2` |

## Mutants (predicted before the run; each is one fixed line)

| Id | Line mutated | Predicted killer | Killed (failed tests) |
| --- | --- | --- | --- |
| m6251 | break = bare `remove(lock)` | `w1_*` (the live lock is deleted) | yes (12) |
| m6252 | release = bare `remove(lock)` | `w2_*` (the next holder's lock is freed) | yes (8) |
| m6253 | break checks ino + content only, no abandonment re-verdict | both `x1_*` (the reused-inode and ino-0 locks) | yes (2) |
| m6254 | re-verdict ignores the ceiling age | the ceiling-break test (content `garbage`) | yes (2) |
| m6255 | re-verdict ignores a dead holder pid | the dead-holder break tests | yes (3) |
| m6256 | put back by a clobbering rename | `e1_*` (the third holder's lock) | yes (4) |
| m6257 | put-back `AlreadyExists` told from other failures by the wrong kind | `e1_*` (the aside copy is not dropped) | yes (2) |
| m6258 | a failed put-back deletes the aside copy | `l1_*` | yes (1) |
| m6259 | an all-unknown identity removes | both `u1_*` | yes (2) |
| m6260 | the holder nonce is a constant | the holder-content test, the real two-acquires test | yes (2) |
| m6261 | an unstattable lock retried with no sleep | the three `ghost` tests (the fake's spin guard) | yes (3) |
| m6262 | a failed removal retried with no sleep | the cannot-be-removed tests (spin guard) | yes (3) |

## Not covered

- **Windows**: nothing here ran on NTFS. `handle_ino == file_stat(path).ino`, the share-mode test (a lock handle held open does not block a rename-aside and delete) and the real-fs break and release tests are in `request-cargo.json` for the Lead's leg. The fake models rename (clobbers), link (never does) and inode reuse, not NTFS delete-pending.
- A real second process racing the lock: the races are phases of one thread ("another process" acts at a named operation). `claude_config::tests::concurrent_writers_never_lose_each_others_entries` is the only real multi-writer test, and only exercises the host path.
- The residual window the record names (a third process creating a lock while a mismatched one is aside) is narrowed, not closed; it needs a kernel lock.
- The metadata-only warnings are checked for content and nonce absence in the fake runs only; the real host's `tracing` output is not captured.
