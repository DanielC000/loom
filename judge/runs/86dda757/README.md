# Card 86dda757: pin the Rust home and assert it before every boot write until the store opens

Record: `docs/decisions/86dda757-rust-home-is-pinned-and-asserted-before-every-boot-write.md`. Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on test legs, one shared build folder under the judge home, removed by the `clean` leg, `df -h` printed first). Mutants are patch files under `mutants/`, committed, applied to the archive by `leg.sh mutant-<name>`. Platform for every log here: Linux (judgebox) only. Windows: not run by me (requests below).

## Code tips

- Mutant and control legs: `ff86ea797` (the code of this card, before the forward merge).
- Final legs: the merge of rust-port `263f87e5a` into this branch (`a806569db`), code only forward-merged (rust-port moved by two commits; 2f667dc3's gateway, session and resume files merged without a conflict). `box-final-test-3.txt` ran on `ce750c3e6`, which differs from `a806569db` only in this directory.

## Fix round (RPR 5329dcd3 and CR 3f7dd838)

Code tips: mutants `box-control-2`, `box-mutant-m1-pin-compare-2`, `m14`, `m15` ran on `5e2ac9499`; the final legs below ran on `de665567d` (adds only a message text, a doc comment and rustfmt wrapping after that). Legs: `box-final2-fmt-1.txt` is RED (three assertions to wrap, fixed in `de665567d`); `box-final2-fmt-2.txt`, `box-final2-clippy-2.txt`, `box-final2-xtask.txt` EXIT 0; `box-final2-control.txt` 87 passed (3 new); `box-final2-store.txt` 22 passed; `box-final2-test.txt` `cargo test --workspace` once, EXIT 0, 5238 passed, 0 failed. Linux (judgebox) only. Windows requests: `windows-cargo-request-2.json`, `windows-mutant-request-2.json` (supersede the first pair; run each patch of `mutants/` except `m3-lock-leg.patch`). Windows: see "Windows verification, round 2" below (the carry test's premise held there).

**Item C (the ABA handle) is NOT built; it is held for a ruling.** `file_control(HasMoved)` was the first candidate but does not see a retargeted parent link (SQLite stores the symlink-resolved path at open), so it was not built; the ABA stays an OPEN residual on both OSes, tracked by card `f7c02809` (which holds the POSIX parent-of-`Connection::path()` route; Windows needs `SQLITE_FCNTL_WIN32_GET_HANDLE` through `unsafe`, which the workspace denies). The record names it.

## Legs (round 1)

| Log | What it shows |
| --- | --- |
| `box-fmt-1.txt`, `box-fmt-2.txt` | fmt RED once (seven wrapped or ordered lines), fixed in `1a8380a5a`, then EXIT 0. |
| `box-clippy-1.txt` | `clippy --workspace --all-targets -D warnings`: EXIT 0 (on `1a8380a5a`). |
| `box-control-1.txt` | `cargo test -p loom --lib -- boot:: real_home:: stopping::` unmutated: 84 passed, 0 failed (`LOOM_TEST_NO_SKIP=1`), all 14 `boot::pin_tests::` among them. |
| `box-final-fmt.txt`, `box-final-clippy.txt`, `box-final-xtask.txt`, `box-final-store.txt` | On the merged tip: fmt, clippy `-D warnings`, `cargo xtask ci` EXIT 0; `loom-store` `backup::` and `home_lock::`: 22 passed. |
| `box-final-test-1.txt`, `box-final-test-3.txt` | `cargo test --workspace --no-fail-fast` twice: EXIT 0, 5235 passed, 0 failed each. |
| `box-final-test-2.txt` | **VOID, never cited as a result.** EXIT 101: `spawn::attribution::tests::the_matcher_is_the_one_the_reference_builds_from_its_own_table` and seven `build_script::` tests failed with `No such file or directory` and `build.rs did not compile`. Cause: the shared build folder reused a test binary built in the previous leg's (deleted) checkout, whose `CARGO_MANIFEST_DIR` it had baked in; `git archive` stamps every file with the commit time, so cargo saw nothing newer. Not a product failure; `leg.sh` now touches the archive first and `box-final-test-3.txt` ran with that. The same tree passed in `box-final-test-1.txt`, where a fresh compile had been forced by the merged sources. |
| `box-clean.txt` | The shared build folder removed. |

## Mutants (Linux; each read at its panic line)

| Mutant | Log | Died at |
| --- | --- | --- |
| m1 pin compare always matches | `box-mutant-m1-pin-compare.txt` (round 1, superseded by the row below for the claim) | `pin_tests.rs:104` kind assertion in both `a_swap_to_another_plain_home_...` tests: refused as `LockNotAtHome(Elsewhere)` instead of `HomeMoved`. In those tests the lock compare also refuses, so they kill by NAME only. |
| m1 again, fix round | `box-mutant-m1-pin-compare-2.txt` (on `5e2ac9499`) | The same two name kills, PLUS `a_held_lock_moved_along_with_a_retargeted_home_is_refused_by_the_pin_alone` at `pin_tests.rs:333` `unreachable!`: "was not refused: the boot went on". A BEHAVIOURAL kill: the lock moved along passes `check` and the lock compare, so only the pin refuses, and without it the boot goes on. (Round 1's claim that the lock compare subsumes the pin was wrong.) |
| m14 verdict discarded at `EnsureDirs` (`let _ = stage("EnsureDirs")`) | `box-mutant-m14-verdict-discarded.txt` | `a_swap_to_the_protected_home_before_ensure_dirs_is_refused` at the stage assertion (`pin_tests.rs:114`): the refusal came at `SeedGlobalSkills`, not `EnsureDirs`. Died by assertion on the verdict, not at the premise line. |
| m15 boot-phase marker write unguarded (`Some(_) => true`) | `box-mutant-m15-marker-unguarded.txt` | `a_stop_between_two_stages_after_a_swap_writes_no_marker_into_the_swapped_home` at `pin_tests.rs:312`: "a stop marker was planted in the swapped-to home" (the real marker file). |
| m2 real-home predicate dropped from the assertion | `box-mutant-m2-predicate.txt` | `pin_tests.rs:104`: seven protected-home swap tests refused as `HomeMoved`, not `RealHome`. |
| m3 lock compare dropped from the assertion | `box-mutant-m3-lock-leg.txt` | `pin_tests.rs:267` (`unreachable!`: the swapped lock file "was not refused"). Unix only on the box. On Windows the PREMISE was measured (card `070dec1a`, `judge/runs/070dec1a/win-r1-cargo-a/`): a held lock file CAN be renamed aside there, and the leaf-lock test passes under `LOOM_TEST_NO_SKIP=1`. The m3 MUTANT itself never ran on Windows, so no Windows kill of it is recorded. |
| m4 the after-open assertion moved below `migrate::run` | `box-mutant-m4-migrate-guard-late.txt` | `pin_tests.rs:74` "loom.db in the swapped-to home was written" (len 724992, expected 0), in `a_swap_during_the_db_open_...`. |
| m5 backup-source assertion removed | `box-mutant-m5-source-guard.txt` | the order control (`pin_tests.rs:133`) and "the stage the backup source was never reached" (`:93`). No test reaches the destination write behind it: the hook never fires. |
| m5b backup assertion (before the first write) removed | `box-mutant-m5b-backup-guard.txt` | `:133` and `:93`, as m5. |
| m6 `EnsureDirs` assertion removed | `box-mutant-m6-dirs-guard.txt` | `:93` and the order control `:133`. |
| m7 `SeedGlobalSkills` assertion removed | `box-mutant-m7-skills-guard.txt` | Its one real kill is the order control (`:133`, round-1 line numbers; the stage list lacks `SeedGlobalSkills`). The other deaths in that log (`:93` stage-reached gates, the leaf-lock reachability gate, `a_stop_after_a_pin_refusal_writes_no_marker`) are premise deaths: removing the assertion removes its hook, so a test that needs the hook never fires. |
| m8 `home_refused` dropped from the marker gate (`may_write_marker`) | `box-mutant-m8-marker-flag.txt` (regenerated on `1fef2057a` for the final code; the round-1 patch and log are `*-superseded`) | `pin_tests.rs:255` `a_stop_after_a_pin_refusal_writes_no_marker` only: `["SIGTERM"]` was written (the pin is already dropped after a refused boot, so only the flag blocks it). |
| m8b `on_refusal` never called | `box-mutant-m8b-on-refusal.txt` | ten tests at `:108` ("a refusal past the clearing must stop the shutdown marker") and `:235`. |
| m9 a second await before the pin | `box-mutant-m9-split-await.txt` (regenerated on `1fef2057a`; round-1 patch and log are `*-superseded`) | `pin_tests.rs:399` `the_claim_checks_and_the_pin_are_one_awaited_job`: "an await between the claim and the guard". |
| m13 "the DB open" assertion removed | `box-mutant-m13-open-guard.txt` | `:93` for the two tests that name it, and the order control `:133`. |
| m7' the store and backup-source handles closed on refusal (`ManuallyDrop` removed) | none | **Not killable, recorded as such**: an unqueried SQLite handle closes without writing (the rule is defence in depth), so no test can see it. |

## Windows requests (not run by me)

`windows-cargo-request.json` (both OSes, 15 expected tests, the two plain-boot controls included; the Unix-only leaf-lock test is deliberately not expected) and `windows-mutant-request.json` (Windows, the pin tests plus `stopping::`, to be run with each patch of `mutants/` applied except `m3-lock-leg.patch`, which has no Windows kill). Both validate with `validateRequest`. Windows swaps are a RETARGETED junction (`x -> t1` to `x -> real`), because the claim's open lock file blocks renaming or removing a plain directory there; the swap tests check with `std::fs` that the link really reaches the other home before they assert anything, and the hosted result says whether `junction=ok`. The seven `a_swap_*` tests on Windows leave the open `loom.db` handle of a refused boot open (by design), so the temp folder of a refused test may stay behind there.

## Windows verification, round 2 (hosted runs; the Lead pushed the snapshots, collected here with `collect.mjs --snapshot`)

Source: merge `358a140d8` (rust-port `5466f91e3` + tip `7ef121d7a`); its crates equal `ae6040d8d`. The 18-test cargo request was over the snapshot limit of 16 expectTests, so it ran as `windows-cargo-request-2a.json` and `-2b.json` (9 each); `windows-cargo-request-2.json` is the unsplit original. Mutants ran Windows-only from `windows-mutant-request-2.json` (tag `86dda757-<name>-2`, 16 expectTests). The seven `a_swap_*` tests leave the open `loom.db` of a refused boot open on Windows by design.

Cargo (both OSes, `expectok` on every expected test): `win-r2-cargo-2a/` run `49909086213`, snapshot `5bb6b515d`; `win-r2-cargo-2b/` run `49909082108`, snapshot `de219d588`. Windows 9/9 and 9/9, Linux 9/9 and 9/9, EXIT 0, `junction=ok`, `dirSymlink=ok`, `fileSymlink=ok`. **The carry test `a_held_lock_moved_along_with_a_retargeted_home_is_refused_by_the_pin_alone` passed on Windows (2b), so its premise held: a held lock file CAN be moved into another directory on Windows (the lock is opened with `FILE_SHARE_DELETE`) and a junction can be retargeted after it.** The record's "plausible on Windows" is now measured.

All 13 mutants KILLED on Windows. "Behavioural" = a test asserting on what the boot did; "premise" = the `pin_tests.rs:102` "stage never reached: this test proved nothing" line (removing an assertion removes its hook), which dies alongside but is not a kill of the behaviour. Lines are the final-code `pin_tests.rs` lines of the Windows logs (they shift by about nine from the Linux round-1 numbers).

| Mutant | Run, snapshot, dir | Windows kill |
| --- | --- | --- |
| m1 pin compare always matches | `49909086124`, `0b8efa88e`, `win-r2-m1/` | behavioural `:343` `a_held_lock_moved_...` ("was not refused: the boot went on"), plus `:113` kind (refused as `LockNotAtHome(Elsewhere)`) in both `a_swap_to_another_plain_home_...` tests. 31 passed, 3 failed. |
| m2 real-home predicate dropped | `49909081844`, `facb94812`, `win-r2-m2/` | behavioural `:113` "refused for the wrong reason" in seven protected-home swap tests, plus `:232` in `a_stop_after_a_pin_refusal_...`. 26 passed, 8 failed. |
| m4 post-open assertion below `migrate::run` | `49909084140`, `723c1deda`, `win-r2-m4/` | behavioural `:83` "loom.db in the swapped-to home was written" in `a_swap_that_stays_in_place_...`. 1 failed. |
| m5 backup-source assertion removed | `49909086468`, `278cea304`, `win-r2-m5/` | behavioural `:143` order control; premise `:102` ("the backup source was never reached"). 2 failed. |
| m5b backup assertion removed | `49909085073`, `bb87e85be`, `win-r2-m5b/` | behavioural `:143`; premise `:102` ("the backup"). 2 failed. |
| m6 `EnsureDirs` assertion removed | `49909082842`, `78644a5c9`, `win-r2-m6/` | behavioural `:143` order control ONLY; the other three deaths are premise-class: `:102`, and `:292` "the stop ended the boot" in both `a_stop_between_two_stages_...` tests (their hook is gone with the assertion, so no stop is sent). 4 failed. |
| m7 `SeedGlobalSkills` assertion removed | `49909085393`, `65fe42694`, `win-r2-m7/` | behavioural `:143` order control only; the other four deaths (`:102` x2, `:335` carry test, `:226` `a_stop_after_a_pin_refusal_...`) are premise deaths: their swap hook sits in the removed assertion. 5 failed. |
| m8 `home_refused` dropped from the marker gate | `49909829045`, `c0c9f5648`, `win-r2-m8/` | behavioural `:255` `a_stop_after_a_pin_refusal_writes_no_marker` ("a marker was written ... [SIGTERM]"). 1 failed. |
| m8b `on_refusal` never called | `49909084029`, `6a24c91d3`, `win-r2-m8b/` | behavioural `:255` and `:118` ("a refusal past the clearing must stop the shutdown marker") in nine swap tests, plus `a_stop_between_two_stages_after_a_swap_...` (`:298` the stage job still holds the claim; a hook thread panicked at `:286` "neither refused nor recorded"). 11 failed. |
| m9 a second await before the pin | `49909825483`, `fb666e686`, `win-r2-m9/` | behavioural `:399` `the_claim_checks_and_the_pin_are_one_awaited_job`. 1 failed. |
| m13 "the DB open" assertion removed | `49909086718`, `48a2d6513`, `win-r2-m13/` | behavioural `:143` order control; premise `:102` x2. 3 failed. |
| m14 verdict discarded at `EnsureDirs` | `49909083999`, `826441ae7`, `win-r2-m14/` | behavioural `:114` "refused at another stage than the swap" (not a premise line). 1 failed. |
| m15 boot-phase marker unguarded | `49909082838`, `bda881117`, `win-r2-m15/` | behavioural `:319` "a stop marker was planted in the swapped-to home". 1 failed. |

Not run on Windows: the m3 mutant (the leaf-lock test was `cfg(unix)` here; card `070dec1a` removed that gate and moves the held lock by rename. Its Windows run measured the premise: a held lock can be renamed and the test passes. The mutant itself was never run there, see its row). Each directory also holds a `SUMMARY.txt` from the collect step.

## Not covered

- The `-wal`/`-shm` by-path window after the open assertion, on both OSes (a junction retarget with a file held open was measured by the CR); no test swaps between the assertion and the first statement.
- A swap undone before the post-open assertion (ABA): the assertion reads the path, not the opened handle. No test, no fix yet (see item C above); tracked by card `f7c02809`.
- The boot-phase marker gap was NOT a microsecond: the assertion (`may_write_marker`) and the write (`record`) were two blocking jobs with an await between them. Three gaps this round left open are closed by card `070dec1a` and are not covered by THIS run's logs: the teardown marker (`signal`/`serve` → `MarkerWriter::record`) was unguarded, that await, and the store's close on a refusal (a dropped Store closes the connection by the stored path). A refusal landing after `BACKUP_TIMEOUT` in `loom-store/src/backup.rs:74` is lost; a reverted swap lets the boot go on with only `home_refused` set (fail-safe for the marker).
- Writes after the store opens (`seed_boot`, the marker read and delete, the loopback key, the backup ticker).
- `InstallCrashHandlers` does not exist yet (P8-11): the rule that a refused home writes no `crash.log` is a Do-not in the record, with no test beyond "nothing but the control's listing reached the protected home".
- A swap during a stage's own duration (the skill seed loop, the backup body).
- The one-await test reads `boot.rs` source text: it pins the shape, not an await's absence by execution.
