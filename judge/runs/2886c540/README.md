# Card 2886c540: the agent-session home refusal is re-checked after the home claim

Record: `docs/decisions/2886c540-real-home-refusal-is-re-checked-after-the-home-claim.md`. Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on test legs). Platform run: Linux (judgebox) only; the Windows run is `windows-cargo-request.json` (validated with `judge/ci/request.mjs`, 2 jobs), which the Lead pushes. Until it returns the junction variant of the swap test is UNRUN on Windows.

| Log | What it shows |
| --- | --- |
| `box-fmt-1-red.txt` | `cargo fmt --check` RED on `24fbddb8b`: one assert wrapped wrongly. Fixed. |
| `box-test-1-red.txt` | `cargo test --workspace` RED on `b52ed2db3`: 1 failure, `boot_order::at_every_pause_a_probe_is_refused_exactly_when_the_boot_marks_the_home_locked`. The re-check was an await between the claim and its mark, and that test pins them as one step. It caught the design flaw; the fix is the second flag `home_cleared` (see the record), the test is unedited. |
| `box-fmt.txt`, `box-clippy.txt`, `box-test.txt`, `box-xtask.txt` | On `cd4916a6d`: fmt, `clippy --workspace --all-targets -D warnings`, `cargo test --workspace` (1043 lib tests and every integration target, 0 failed, including the unedited pause test) and `cargo xtask ci`: all EXIT 0. |
| `box-control.txt`, `box-control-stopping.txt` | The targeted tests unmutated: `boot::tests::` 3 ok, `stopping::tests::` 16 ok. |
| `box-mutant-m1.txt` | M1, the re-check after the claim removed (the grep count line shows one `check_home` left): `a_home_swapped_for_a_link_..._is_refused_before_any_store_opens` FAILED at `unreachable!("the swapped home was not refused at the re-check: the boot went on")`. |
| `box-mutant-m2.txt` | M2, the re-check moved to right after the first check (two calls before the claim): the same test FAILED with the same message. |
| `box-mutant-m3.txt` | M3, the shutdown-marker gate ignores `home_cleared`: `stopping::tests::a_signal_during_the_recheck_window_writes_no_marker` FAILED ("a marker was written into a home the boot had not cleared"). |

An existing test was adapted, not weakened: `stopping::tests::a_signal_during_a_pending_boot_after_the_lock_ends_it_with_a_signal_marker` now also calls `mark_home_cleared()`, because the marker contract is now "locked and cleared"; the new test above pins the other half.

## Round 2 (review findings), code tip `bc3af2001`

The swap test now records whether its hook ran apart from whether the link succeeded (`Cell<Option<bool>>`): a hook that never ran FAILS with a named message, a failed link still skips (and fails under `LOOM_TEST_NO_SKIP`). M2 is rebuilt so the re-check sits between the hook and `HomeLock::acquire`. The record gained the live-daemon and swap-in-and-out residuals (the latter deferred to card `9b812231`).

| Log | What it shows |
| --- | --- |
| `box-fmt-r2.txt`, `box-clippy-r2.txt`, `box-xtask-r2.txt` | fmt, `clippy --workspace --all-targets -D warnings`, `cargo xtask ci` on `bc3af2001`: EXIT 0. |
| `box-test-r2-red.txt` | `cargo test --workspace` on `bc3af2001`, RED: ONE failure, `real_home::tests::physical::posix::a_symlink_dotdot_spelling_contends_with_the_plain_home_it_names_lexically` ("control: once released, the same spelling locks", physical.rs:99). A different test, file and code path from this card's change. NOT shown pre-existing: I could not reproduce it. |
| `box-test-r2.txt` | The same leg re-run on the same tip: EXIT 0, 1043 lib tests and every integration target ok. |
| `box-rh-loop-tip.txt`, `box-rh-loop-parent-d24ddab7d.txt` | The 11 `real_home::tests::physical::` tests run 10 times in isolation: 10/10 green on the tip and 10/10 on the parent `d24ddab7d`. So the red is intermittent and appears only in the full lib run; its cause is unknown (a suspect, untested: a child forked by a parallel test while the lock fd is open, as `home_lock_fork.rs` shows a copy holds a claim). A named gap, not a pass for that test. |
| `box-mutant-m1-r2.txt` | M1 (re-check after the claim removed): the swap test FAILED at boot.rs:490, `unreachable!` "the swapped home was not refused at the re-check: the boot went on". |
| `box-mutant-m2-r2.txt` | M2 (re-check between the hook and `acquire`): the swap test FAILED at boot.rs:464, `names_in`'s `read_dir(&stamp)` `unwrap()`: `Os { code: 2, kind: NotFound }`. The early re-check sees the link and refuses (`RealHome`) before `acquire` ever creates the stamp directory, so the "only `daemon.lock` reached the swapped-to home" assertion has nothing to read. It dies on the missing stamp, not on a named assertion; `names_in` is unchanged on purpose. |
| `box-mutant-m3-r2.txt` | M3 (marker gate ignores `home_cleared`): `a_signal_during_the_recheck_window_writes_no_marker` FAILED at stopping.rs:352, "a marker was written into a home the boot had not cleared". |

## Windows r1 (before the hook-ran assert): `win-r1/`

Hosted run 49719042981, snapshot `4acd0730a11a6083287293d4bc7c728831c9d346` of the Lead's merge `b226a6162` (rust-port `4b891f2c8` + `51bea8f19`, i.e. BEFORE the round-2 test change), collected with `collect.mjs --snapshot`. `win-r1/SUMMARY.txt`: windows-cargo EXIT=0, 20 passed, 0 failed, 0 ignored, `junction=ok`; linux-cargo EXIT=0, 20 passed. All four expected tests read `ok` on Windows: `boot::tests::a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens` (the junction swap, so it ran and was not skipped), `a_missing_home_created_between_the_check_and_the_claim_still_boots`, `stopping::tests::a_signal_during_the_recheck_window_writes_no_marker` and `at_every_pause_a_probe_is_refused_exactly_when_the_boot_marks_the_home_locked`. ## Windows r2 (the certifying run, after the hook-ran assert): `win-r2/`

Hosted run 49725444079, snapshot `45385d00ec793e4ad28c0864f71f3470c70b4018` (a merge of rust-port `4b891f2c8` and this branch's tip `29f47606c`, which carries the round-2 test change), tag `2886c540-cargo-2`, collected with `collect.mjs --snapshot`. `win-r2/SUMMARY.txt`: windows-cargo EXIT=0, 20 passed, 0 failed, 0 ignored, `junction=ok`; linux-cargo EXIT=0, 20 passed. The same four tests read `ok` on both OSes, including the junction swap test with the hook-ran assert in place. This, not r1, is the Windows run that certifies the final code.

## Not covered

- Nothing Windows-only is left unrun for this card's tests. The intermittent `real_home::tests::physical::posix::a_symlink_dotdot_...` red is unexplained (see Round 2).
- The claim's own `create_dir_all` and `daemon.lock` at the swapped-to location, and a swap after the re-check (the DB open by path string), are named residuals in the record, not tested.
- The test home is a scratch stamp only; the real account home is read by `real_home::check` (never written, never named by the test).
