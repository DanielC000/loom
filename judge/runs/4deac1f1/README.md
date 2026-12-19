# 4deac1f1: the Rust rate-limit producer, resume and clear routes

Evidence for `docs/decisions/4deac1f1-rate-limit-producer-resume-and-clear.md`. Everything ran on judgebox (Linux, rustc 1.99.0) through `box.sh` and `legs.sh`; each log's header names the source sha of the uploaded archive.

## Last round: code tip 571d3fded (reverts the drain exception of the round below)

The final CR found that the daemon's own stop writes no exit row (`RunEndRecorder::end_run_then` returns before the inner recorder once the registry is shutting down, and `end_all` sets `closed` before any kill), so the `daemon_stopping` exception only changed per-session exits during the drain window. The exit row's episode clear is unconditional again. The episode-level pins: `a_session_alive_at_stop_is_ended_...` now seeds a parked session and asserts park, deadline, bail marker and re-cap streak survive `end_all`; its twin `a_parked_session_whose_own_process_exits_loses_its_usage_limit_episode` asserts they clear on the session's own exit. The ticket pin compares `hooks_delivered()` (no sleep). Also: an oversize file in the way counts as already held (`blocked`), the start-level mark test waits until the store thread is really held.

| Leg | Source | Log | Result |
|---|---|---|---|
| fmt | 571d3fded | `fmt-r110.txt` | clean (`fmt-r100.txt`: red on one line at 17f7de913, wrapped in a new commit) |
| clippy | 571d3fded | `clippy-r110.txt` | clean, no `error` lines |
| loom-store | 571d3fded | `test-loom-store-r110.txt` | 1227 passed |
| loom-session | 571d3fded | `test-loom-session-r110.txt` | 219 passed |
| loom | 571d3fded | `test-loom-r110.txt` | 1453 passed, 0 failed |
| loom-gateway | 571d3fded | `test-loom-gateway-r110.txt` | 720 passed |
| loom-engine `claude_usage` | 571d3fded | `test-engine-r110.txt` | 65 passed |

Workspace artifacts were purged from the normal target first; the mutant legs ran in their own target (`legs.sh` now picks it for `mutant`), deleted after. Disk free before the legs: 170 GB (purge), 136 GB (`df-r110.txt`); 130 GB after the mutants. The mutant logs were each grepped for `error[E` (none).

Mutants (ids m7981 to m7984, patches in `mutant-patches/`):

| Id | Mutation | Killed at |
|---|---|---|
| m7981 | the cap ticket taken after the hook is delivered (the m7941 patch) | `hook_consumer/tests.rs:445`, the `hooks_delivered` comparison |
| m7982 | `end_run_then` writes the exit row during shutdown | `start/tests.rs:496`, the assertion that the row is still live and busy (the row-state check fires before the episode assertions, which would fail for the same fact) |
| m7983 | the exit row does not clear the episode (the m7786 patch) | `start/tests.rs:406`, the per-session twin |
| m7984 | the watcher given its own `CapsInFlight` (the m7943 patch) | the TIMEOUT of the awaited mark (`start/tests.rs:184`), not an assertion |

Not covered: `main.rs:180`, the watcher's own construction from `caps_in_flight`.

## Previous round: code tip 66ed2dedd (its drain exception was reverted by the round above)

The daemon's own stop no longer clears a session's usage-limit episode, plus the review's test pins. Each leg ran on the box with the disk reading in `df-r70.txt`, `df-r80.txt`, `df-r90.txt` (free 143, 129, 130 GB; the rule is at least 40).

| Leg | Source | Log | Result |
|---|---|---|---|
| fmt | 66ed2dedd | `fmt-r90.txt` | clean (`fmt-r60.txt` is the first try, red: four lines rustfmt wanted wrapped; fixed in a new commit) |
| clippy | 752e106e4 | `clippy-r70.txt` | clean (only test files changed after it) |
| loom-store, whole package | 752e106e4 | `test-loom-store-r70.txt` | 1228 passed |
| loom-session, whole package | 752e106e4 | `test-loom-session-r70.txt` | 219 passed |
| loom, whole package | 66ed2dedd | `test-loom-r90.txt` | 1452 passed, 0 failed (`test-loom-r70.txt`: 1 failed, my new start test, which never drained the hook queue; `test-loom-r80.txt` on d0b63eea6: 1452 passed) |
| loom-gateway, whole package | d0b63eea6 | `test-loom-gateway-r80.txt` | 720 passed |
| loom-engine, `claude_usage` | d0b63eea6 | `test-engine-r80.txt` | 65 passed |

Not rerun on 66ed2dedd: clippy, store, session, gateway and engine (their code did not change after the sha in the table; only `hook_consumer/tests.rs` and `start/tests.rs` changed). The target was purged of every workspace crate's artifacts before the last loom leg, because the mutant legs before it had built mutated crates into it.

New production mutants (ids m7940 to m7944; patches in `mutant-patches/`, logs in `mutants/`), each read to its panic line:

| Id | Mutation | Result |
|---|---|---|
| m7940 | the daemon-stop exception dropped (the exit always clears the episode) | killed at `session_exit.rs:227`, the "must survive the daemon's own stop" assertion (log at d0b63eea6) |
| m7941 | the cap ticket taken after the hook is delivered | SURVIVED first (`m7941-ticket-after-delivery-survived-r8.txt`: the actor had not published its hold yet); after a 100 ms pause in `begin()` killed at `hook_consumer/tests.rs:445` |
| m7942 | the fresh-live flip keeps the bail marker (the m7787 patch) | killed in the fresh start test (`fresh.rs:37`) and the recycle test (`recycle.rs:61`) |
| m7943 | the watcher given its own empty `CapsInFlight` | killed, but on the TIMEOUT of the awaited mark (`start/tests.rs:184`), not an assertion |
| m7944 | `RegistryHost::is_held` always false (the m7797 patch) | killed at the assertion `hook_consumer/tests.rs:482` (the old kill was a timeout) |

Corrections to earlier counts: m7710 is NOT a kill (equivalent in effect; it dies only on the ORDER pin), so it is counted nowhere; m7680 is cite-only, "an unrecorded 1-line `decide.rs` mutant killed", never a verified named kill; the reviewer's counter-mutant m7915 (`mem::forget` the ticket on `Err`) killed the failing-handler test: it ran outside this tree, so there is no log here (cited from the reviewer's report on the card). m7786's log reads `session_exit.rs:179` at the tip it ran on; the drain test inserted afterwards moved that line.

The m7940 and m7941-2 rows above were superseded by the last round (see the section above this one): the drain exception was reverted, so m7940 no longer applies.

## Windows (collected)

Round 1 (`windows-r1-*`, a merge object of rust-port 7a8ad50b0 and the fix tip 0c5a548dd): engine 63 tests on Windows, loom 92, session-gateway 52, all green; `windows-r1-wm-follow-the-link` and `windows-r1-wm-no-remove-dir-fallback` are the two Windows-only mutants, each killed (3 failed link tests).

Round 2 (`windows-r2-*`, a merge object of rust-port 9a53d3e1c and the fix round): engine windows 63 and linux 65 passed (the 5 `_on_windows` tests are absent on Linux, correctly), loom 375, session-gateway 52, store 36, all green; follow-the-link killed at `tests.rs:726` ("the link itself is gone"), no-remove-dir-fallback killed at `tests.rs:725` (unwrap of the clear: Access is denied). Every SUMMARY.txt names its run, image and source tip.

Round 3 (`windows-r3-store`, run 50009498822, snapshot d0d844584; `windows-r3-loom`, run 50009495478, snapshot eccf7a031): store 3/3 and loom 8/8 expected tests green on Windows. It is evidence for source tip 205710097 ONLY: its requests (r3) named the drain-exception test, which the last round removed, so it does not cover the final code.

Round 4 (`windows-r4-engine`, run 50020811987, snapshot b130de82f; `windows-r4-store`, run 50020812735, snapshot 32af38243; `windows-r4-loom`, run 50020815273, snapshot 9ab9a34b4): engine 3/3, store 2/2 and loom 7/7 expected tests green on Windows. This is the FINAL code (571d3fded): the run was on b0de142c3, which has identical crates.

The last round's changed code had three validated requests, not yet run: `windows-request-engine-r4.json`, `windows-request-store-r4.json` and `windows-request-loom-r4.json` (`validateRequest` returned `[]` for each; `planMatrix` planned one Windows cargo job each). The r3 requests (`windows-request-store-r3.json`, `windows-request-loom-r3.json`) stay as the record of what the collected r3 runs ran; one of them names a test that the last round removed.

## Final code tip (fix round): f0ec275fc

All legs on one clean target (see the poisoning note below).

| Leg | Log | Result |
|---|---|---|
| fmt | `fmt-r51.txt` | clean |
| clippy | `clippy-r51.txt` | clean |
| loom, whole package (21 test binaries) | `test-loom-full-r51.txt` | 1439 passed, 0 failed |
| loom-session, whole package | `test-loom-session-r51.txt` | 219 passed, 0 failed |
| loom-store, whole package | `test-loom-store-r51.txt` | 1227 passed, 0 failed |
| loom-gateway, whole package (unit 703 + integration 17) | `test-loom-gateway-r51.txt` | 720 passed, 0 failed |
| loom-engine, `claude_usage` | `test-engine-r51.txt` | 65 passed, 0 failed |

Box artifacts, kept and explained:
- `test-loom-session-r50-poisoned-target.txt`: 5 of its 219 session tests failed (the hold-lift tests). The committed source was correct. A mutant leg had built a MUTATED `loom-session` into the shared target, the restore happened in that leg's own tree, and the next normal leg's `git archive` tree carries old mtimes, so cargo reused the mutated build. After purging the workspace crates' artifacts from the target, the same sha passes 219 (`test-loom-session-r51.txt`). Every final leg was rerun after that purge; none of the earlier r50 logs of other crates is kept.
- `test-gateway-r32-stale-binary.txt` (first round): 17 integration tests failed at the fixture copy because the shared target reused a test binary built in a deleted round directory (`CARGO_MANIFEST_DIR` is baked in). Box artifact; `test-gateway-r32.txt` is the rerun.
- Mutant legs and normal legs must not share artifacts carelessly: a mutant's `git checkout` restore is never rebuilt.

## Fix-round production mutants (m7780 to m7798; m7784 unused)

`mutants/<id>-<slug>.txt`, run with `mut.sh` against the then-current base, each kill read to its panic line. All killed except where noted.

| Id | Mutation | Killed at |
|---|---|---|
| m7780 | the watcher reads the store `busy` column again | three assertions in `rate_limit/tests.rs` (the live-session test among them) |
| m7781 | the in-flight skip removed | `a_session_whose_cap_is_being_handled...` and the interleave test (`tests/cap.rs`) |
| m7782 | the watcher ignores the actor's hold | `a_session_the_actor_still_holds...` |
| m7783 | the mark ends before the handler runs | `tests/cap.rs:211` ("the handler is mid-way and the session is marked") |
| m7785 | the old `_ => {}` for a non-cap StopFailure | `actor.rs:1123` (drained) |
| m7786 | the exit does not clear the episode | `session_exit.rs:179` |
| m7787 | the fresh-live flip keeps the bail marker | `session_lifecycle/tests.rs:29` |
| m7788 | the resume door flips with a plain state write | first run SURVIVED (the test's seeded marker never reached the row: an insert does not write it); `-r2` after the test fix kills it at `resume/tests.rs:312` |
| m7789 | the fallback arm ignores the hook's reset | `tests/cap.rs:173` |
| m7790 | no fallback arm | `tests/cap.rs:172` ("the account record is not armed") |
| m7791 | the refusal text names the path | `claude_usage/tests.rs:707` |
| m7792 | clear-hold swallows a failed row | `unwrap_err` on the call under test (behavioural) |
| m7793 | an unreadable record is not retried | `cap/tests.rs:67` and the sibling |
| m7794 | a directory-blocked write is named `write` | `claude_usage/tests.rs:684` |
| m7795 | the published snapshot never says held | `actor.rs:1110` |
| m7796 | `RegistryHost::is_busy` always false | `hook_consumer/tests.rs:441` |
| m7797 | `RegistryHost::is_held` always false | the `until` timeout of the awaited hold (the condition never held) |
| m7798 | the retry covers a link too | `cap/tests.rs:78` |

Re-runs of the first round's mutants whose target code moved, applied from their saved patches on the fix-round base (`mutants/<id>-<slug>-rerun.txt`, all killed): m7692, m7693, m7694, m7695, m7696, m7699, m7700, m7701 (cap, watcher), m7686 to m7691 (actor), m7702 to m7706 (clear), m7707 to m7709 (engine). Four patches no longer applied (their lines changed) and were redone by hand on the new code: m7697 as m7798, and `m7698-tick-returns-step-err-r2`, `m7711-hook-kind-flag-false-r2`, `m7712-sink-not-called-r2`, each killed. Not re-run, because their files are untouched: m7680 to m7685 (`decide.rs`), m7710 (`background.rs`), m7713 and m7714 (`usage_routes.rs`).

Weak or caveated:
- m7710 (the background ORDER swap) is weak: it pins the `ORDER` constant, not a behaviour.
- m7797 dies on a timeout of the awaited condition, not on an `assert!`.
- m7698 and m7792 die on an `unwrap`/`unwrap_err` of the call under test, the result being the behaviour.

## Saved mutant patches

`mutant-patches/m7681.patch` to `m7798.patch`. `rerun.sh` applies one on the box (`legs.sh` applies with `-C1 --ignore-whitespace`). m7680's patch was never saved: its kill log (`mutants/m7680-global-band-no-floor.txt`) stands but the mutant is not reproducible. m7681, m7696 and m7705 are the `-r2` mutations (the originals were overwritten); m7698, m7711 and m7712 are the fix-round versions.

## First-round mutants (m7680 to m7714)

33 verified kills at the first-round tip (35 ids, less m7710, which is not a kill, and m7680, whose patch was never saved), each read to its panic line. m7681, m7696 (first attempt: an index panic after an early return) and m7705 need their `-r2` logs; m7712's cut leg's partial log was deleted unread. See the decision record for the table.

## First-round final tip: b8909c93c

`fmt-r30.txt`, `clippy-r31.txt`, `test-loom-r30.txt` (93), `test-loom-full-r32.txt` (1427), `test-session-r32.txt` (219), `test-gateway-r32.txt` (720), `test-engine-r32.txt` (65). Earlier history: `test-decide-r15.txt`, `test-decide-r1.txt`, `fmt-r15.txt`, `clippy-r15.txt`, `fmt-r14.txt`, `clippy-r14.txt`, `test-loom-r12.txt`, `test-gateway-r12.txt`, `test-session-r4.txt`, `test-engine-r9.txt`, `test-hook-r13.txt`, `test-session-r3.txt` (red then fixed), and `fmt-r1`, `fmt-r4`, `fmt-r13`, `fmtfix-r13`, `clippy-r5`, `test-loom-r6`, `test-loom-r8`, `test-loom-hook-r4`, `test-session-r2`. Fix-round intermediates: `fmt-r40`, `fmtfix-r40` (the fmt patch applied with `git apply`), `fmt-r41`, `clippy-r41`, `test-loom-full-r41.txt` (217 failed: a nested transaction in my first `flip_fresh_live`, fixed), `test-loom-full-r42.txt`, `test-loom-store-r42.txt`, `test-loom-session-r42.txt`, `test-loom-gateway-r42.txt`, `test-engine-r42.txt` (one failure: a test still asserting the old "write" label for a directory, fixed).

## Windows requests

`windows-request-engine.json`, `-loom.json`, `-session-gateway.json`, `-store.json`: the four cargo requests of rounds 1 and 2 (their results are under "Windows (collected)" above), each validated with `validateRequest` and `planMatrix` from `judge/ci/request.mjs`. `windows-mutants/follow-the-link.patch` and `no-remove-dir-fallback.patch` are the two Windows mutants; the request modes cannot apply a patch, so each ran on a snapshot with the patch applied (apply with `git apply -C1 --ignore-whitespace`).

## NOT covered

No real engine. The final round's code has no Windows run yet (two validated requests only). No judge scenario was edited or run. The manager cap-queue drain is a seam (`NoCapQueue`, bb182fa4); there is no usage-status poller (`NoStatus`); the weekly sentinel is a986f05f. The fresh-start, recycle and resume doors of `session_flip_fresh_live` each now have a test that the bail marker is cleared at the flip. The event timestamps are not the cap's `now` (deferred). Not run on the final tip: the `loom-engine` tests outside `claude_usage`, and every other workspace crate (no production change touches them).
