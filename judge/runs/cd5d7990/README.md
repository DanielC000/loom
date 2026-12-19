# Card cd5d7990: assert the home pin before the shutdown marker read and the loopback secret

Rows B1 and B2 of `docs/decisions/d13d92cd-runtime-by-path-writes-after-the-store-opens.md`. Round 1 code is tag 4 below; the fix round (tag 6) changed the marker's guard. The tag in a log name is the round that ran it, the commit it ran is the first line of the log.

## What changed

- `boot.rs`: the loopback secret is written by a `held(&share, ..)` blocking job whose first statement asks the stage `the loopback secret`. The marker read is a `held` job too, and its stage `the shutdown marker read` is asked by `shutdown_marker::take` itself (below). Both stages use a clone of the stage guard taken before the store open consumed it (`after_open`, a local of `run`: moved into the secret job, cloned into the marker job, dropped when the boot returns; it holds no `HomeLock` share and no pin of its own beyond the one the stage closure already captures).
- `shutdown_marker.rs`: `take` asks its guard under the `NEWEST` file lock, after the ticket check and before any filesystem call, the same place `store` asks its own (CR M1; `070dec1a`). `read_and_clear_job(home, guard)` takes the ticket when the work is asked for and returns the blocking job; `read_and_clear` is built on it with an always-agreeing guard. `read_and_clear_holding` is gone (its only caller was the boot).
- A refusal marks `home_refused` through `HomePin::assert`'s `on_refusal`; no call-site marking.
- **`read_and_clear` stays `pub` and unguarded (CR N1).** `tests/boot_order.rs` is an integration test and cannot see a `cfg(test)` item, and the crate has no test-support feature; it carries a loud doc line saying production code must use `read_and_clear_job`. No production caller exists.
- Behaviour change: a marker-job panic now FAILS the boot (it was `.ok().flatten()`, which read a panic as "no marker"). Safe, and unreachable in practice: `take` has no panic path.
- Behaviour change: a refused marker or secret stage ends the boot with `RealHomeRefused{stage}`; before, neither asked.

## Legs (first `EXIT=` of each log; the tag is the round)

Tag 4 (round 1 code): fmt, clippy, pin tests (85), `cargo test -p loom` (1327 lib plus every integration binary), `cargo xtask ci`, clean: all `EXIT=0`. Tags 1 to 3 are earlier rounds (`box-1-fmt` was red on formatting).

Tag 6 and 7 (the fix round, tip `5bdbd44d3`; the box ran at a load average of 25 to 38 from other cards, so each leg is sized to finish inside 570 s):

| Leg | Log | First `EXIT=` |
| --- | --- | --- |
| fmt, clippy, build | `box-6-fmt`, `box-6-clippy`, `box-6-build-loom` | 0, 0, 0 |
| pin tests + `shutdown_marker::` (91 passed) | `box-6-test-loom-boot` | 0 |
| `cargo xtask check` | `box-7-xtask-check` | 0 |
| lib, everything but `resume::`, `spawn::`, `rate_limit::`, `recover::` (592 passed) | `box-7-test-loom-lib3` | 0 |
| lib, `spawn::` `rate_limit::` `recover::` (452 passed) | `box-7-test-loom-lib2` | 0 |

GitHub runs on the fix round's final tip `c6cd5a629` (collected with `--snapshot`, which checks the snapshot's source tip and tree):

| Run | Dir | Result |
| --- | --- | --- |
| 50463608844: the whole `loom` package on linux, no filter (lib incl. `resume::`, plus every integration binary) | `gh-full/` | `EXIT=0`, 1546 passed, 0 failed |
| 50463608355: `windows/cargo.json`'s filter on windows and linux, 16 expected tests | `gh-win2/` | `EXIT=0` on both OSes, all 16 expected tests `ok` |

These replace the box legs that could not finish: the lib's `resume::` group and the integration binaries hit the run limit on the loaded box and are now covered by `gh-full/`. `cargo xtask ci` was not re-run (`cargo xtask check`, `box-7-xtask-check`, is the landing check). `box-6-test-loom-lib1.txt` ends in `EXIT=124`: it is an ABORTED leg, kept only because it was committed before it was known to be one, and is never cited. `cargo xtask ci` (a superset of `xtask check`) also timed out at the same limit and was not retried.

## Mutants m8610 to m8619 (patches under `mutants/`), re-run on the fix round's tip

Kill lines are the real assertions only. A kill at a `this test proved nothing` guard (`pin_tests.rs:146`, `:320`, `:343`) means the stage was never reached and is a premise failure, not a behaviour kill: it is listed in the logs but not counted here.

| Mutant | Mutation | Real kill |
| --- | --- | --- |
| m8610 | marker stage not asked | `pin_tests.rs:158` (stage name), `:189` (stage order) |
| m8611 | secret stage not asked | `:151` (boot went on), `:189` |
| m8612 | marker guard asked after the unlink | `:104` (the planted marker was removed), `shutdown_marker.rs:357`, `:370` |
| m8613 | secret stage asked after the write | `:104`, `:107` (the planted empty key was rewritten) |
| m8614 | marker refusal discarded | `:158`, `:345` |
| m8615 | secret refusal discarded | `:151` |
| m8616 | marker stage has another name | `:158`, `:189` |
| m8617 | secret written on the async side | `:191` (the stage ran on the test thread) |
| m8618 | post-open stages get an always-`Ok` guard | `:151`, `:189` |
| m8619 | marker guard asked before the file lock | `shutdown_marker.rs:361` (not under the lock), `:377` (asked after a newer ticket) |

## What the tests do not cover

- **Away-and-back REFUSAL at these two stages is not tested, on purpose (DoD deviation).** The pin compares `{dev, ino}`; a home sent away and back leads to the same directory again, so a path-only stage correctly passes it. The existing away-and-back tests (`f7c02809`) exist for the OPENED-handle compare. The positive case is pinned instead: `a_home_sent_away_and_back_before_the_marker_stage_reads_the_marker_from_the_claimed_home` (the boot succeeds, the marker is read and unlinked from the claimed home, the files planted in the other homes are untouched). The refusal tests use the semantics of the existing swap tests: a home still retargeted when the stage asks.
- **The thread check (control test) pins only "off the async test thread", i.e. on a blocking-pool thread.** The split-job shape, a stage asserted in one `held` job and the write done in a second job, passes every test here and is UNPINNED.
- A retarget landing between a stage's assertion and its effect inside the same job (the window `070dec1a` and `f7c02809` already name). For the marker the assertion and the unlink are now under one lock, which narrows the window and does not close it.
- Windows: covered by `windows/cargo.json` (16 expected tests), run on GitHub (`gh-win2/`); the box is linux only.
