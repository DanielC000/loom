# e77c8572: a directory at the Rust trust-lock path

Decision record: `docs/decisions/e77c8572-a-directory-at-the-trust-lock-path-is-not-a-lock.md`. Code: `crates/loom-engine/src/trust_lock.rs` (guards in `with_lock`), `crates/loom-pty/src/sys.rs` (`FileStat::is_dir`).

## Round 1 (code tip `67421358c`) and what the Windows run showed

Round 1 added `is_dir` and one guard after the `stat`. Linux was green. The Windows run (`win-r1-clean/`, `win-r1-m2/`, collected with `collect.mjs --tree ... --request request-*-r1-as-run.json`) was RED on the two real-directory tests: on Windows `std`'s `create_new` has no backup semantics, so a create over a directory fails with `ERROR_ACCESS_DENIED` (`PermissionDenied`), not "exists". The transient retry spent about 360 ms (at the default retry limit of 12) on it and the acquire degraded as "unexpected error (PermissionDenied)"; the guard was never reached. Node got `EEXIST` only because libuv always opens with backup semantics, so the Node measurement below describes TS, not Rust. In the same run M2 was killed only by `sys::tests::a_stat_says_whether_the_path_is_a_directory` (sys.rs:260); the two real tests failed on the clean tree too, so they were not credited as killers.

## Round 2 (code tip `533bfe57f`, merge of rust-port `637e32a20`; logs at `00807d6f5`)

On the first `PermissionDenied` of a create, the path is stat-ed once before any retry is spent: a directory degrades with the same reason through one helper (`directory_reason`), anything else retries as before. The same guard runs after a break's mismatch re-stat, so a directory is never memoised in `known_stuck`. The create itself is not changed (no backup semantics).

| Log | Tip | Result |
| --- | --- | --- |
| `red-r2-testf-at-67564a337.txt` | `67564a337` (tests, no fix) | RED: `a_directory_whose_create_is_access_denied_...`, `an_access_denied_create_over_a_directory_under_require_lock_...`, `a_directory_met_at_the_re_stat_after_a_mismatch_...` fail; the "access-denied over a plain file still retries" control passes |
| `fmt-`, `clippy-`, `test-`, `xtask-at-00807d6f5.txt` | `00807d6f5` | `EXIT=` lines in each log |
| `mutant-m1-`, `mutant-m3-`, `mutant-m4-at-00807d6f5.txt` | `00807d6f5` + the patch | each `MUTANT ... killed` with the failing tests and their panic messages |
| `win-r2-clean/` (run 49711882949, snapshot `2cc5bb2c6b20`) | the Lead's trial tree `de887ae03` (rust-port + this branch) | `linux-cargo` EXIT=0, 57 passed; `windows-cargo` EXIT=0, 56 passed, 0 failed, with every expectTest run |
| `win-r2-m2/` (run 49711882907, snapshot `bf0788d3ac37`, mutant M2) | `639e4cd00` | `windows-cargo` EXIT=101, 3 failed (below): KILLED |
| `win-r2-m3/` (run 49711883271, snapshot `5fdc95b5fc1d`, mutant M3) | `89c8cad5f` | `windows-cargo` EXIT=101, 3 failed (below): KILLED |

Windows kills, quoted from the collected logs (`win-r2-*/judge-windows-cargo/windows-cargo.txt`):

- **M2** `failedTests=` the two real tests and the sys test. Panics: `trust_lock::tests::real::a_young_real_directory_at_the_lock_path_degrades_and_is_left_alone` at `crates\loom-engine\src\trust_lock\tests\real.rs:218:5` ("acquire failed with an unexpected error (PermissionDenied) — proceeding best-effort (possible clobber)"); `trust_lock::tests::real::an_old_real_directory_at_the_lock_path_is_not_moved_aside_and_loses_nothing` at `real.rs:218:5` (same message); `sys::tests::a_stat_says_whether_the_path_is_a_directory` at `crates\loom-pty\src\sys.rs:260:9` ("a directory reports is_dir"). The real tests do kill M2 after the round-2 fix.
- **M3** `failedTests=` `trust_lock::tests::a_directory_whose_create_is_access_denied_degrades_at_once_with_no_retry_spent` at `crates\loom-engine\src\trust_lock\tests.rs:276:5`, and both real tests at `real.rs:218:5`; each message is "acquire failed with an unexpected error (PermissionDenied) — proceeding best-effort (possible clobber)".

Round-1 box logs (`*-at-67421358c.txt`, `red-testf-at-24b6862a7.txt`, `fmt-at-1dc4b379f-failed-formatting.txt`) stay as history of the first design.

## Mutants (`mutants/`)

- **M1** `m1-no-directory-guard.patch`: both `stat.is_dir` guards deleted. Killed on Linux by the young/old/`require_lock` fake tests, the mismatch test and the real directory and symlink tests.
- **M2** `m2-windows-is-dir-always-false.patch`: Windows `handle_stat_impl` ignores `FILE_ATTRIBUTE_DIRECTORY`. Windows only. Round 1 credited only `sys::tests::a_stat_says_whether_the_path_is_a_directory`. In round 2 (`win-r2-m2/`) the two real directory tests kill it as well, because the stat on `PermissionDenied` then reads `is_dir == false` and the create retries: all three are credited.
- **M3** `m3-no-access-denied-stat.patch`: the `PermissionDenied` to stat check removed, so a directory goes back into the transient retry. Killed on Linux by the fake Windows-model tests (`a_directory_whose_create_is_access_denied_...`, `an_access_denied_create_over_a_directory_under_require_lock_...`: reason "unexpected error (PermissionDenied)"), and on Windows by the real tests.
- **M4** `m4-no-directory-guard-after-a-mismatch.patch`: only the guard after the mismatch re-stat deleted. Killed by `a_directory_met_at_the_re_stat_after_a_mismatch_is_not_remembered_as_stuck`.

## Measurement (Node, TS only)

`dir-at-lock.mjs`, `dir-at-lock-win32.txt` (node 22.16) and `dir-at-lock-linux.txt` (judgebox, node 22.23): the create over a directory is `EEXIST` on both, `statSync` succeeds, `readFileSync` throws EISDIR, `renameSync` succeeds, `rmSync(force)` throws ERR_FS_EISDIR.

## Requests (round 2; the Lead builds the snapshots)

`request-clean-r2.json` (windows + linux, 10 expectTests) and `request-mutants.json` (windows, 4 expectTests; build one snapshot per mutant, M2 and M3, from the same request). Both pass `validateRequest` and `planMatrix`.

## Not covered

The window between a "file" stat and the break's rename, and the release path (a pre-existing race shared with TS); a Windows directory symlink or junction at the lock path (followed by the stat, no test). The late-directory window: the check at `trust_lock.rs:266` runs only while `transient_attempt == 0`, so a directory created at the path AFTER a first transient failure skips the stat; the rest of the retry budget burns and the reason reads "unexpected error (PermissionDenied)". Bounded, never memoised in `known_stuck`, never renamed.
