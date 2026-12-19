# f9e197c0: the boot-order recovery test that raced the home lock

Failure seen once by card 3666fd82: `recovery::the_early_settle_reconcile_runs_before_the_stale_reconcile_so_the_derivation_sees_the_corrected_lineage` failed with `claiming the home: another daemon already holds this home` (`judge/runs/3666fd82/merge-test-1-red.txt`, one failure in 56 tests, one run of 4.62 s). A re-run of the same commit passed.

## Root cause

A test-side race, not a product bug. The hypothesis "the store close releases the home lock late" is refuted.

- The home claim is `File::try_lock` (flock on Linux) on `<home>/daemon.lock` (`crates/loom-store/src/home_lock.rs:25-34`). A flock belongs to the OPEN FILE DESCRIPTION, not the process.
- The release is synchronous: the `loom-db` thread runs `drop(conn); drop(home); closed_tx.send_replace(true)` (`db_thread.rs:91-96`) and `Store::close` waits for that flag (`db_thread.rs:110-114`). Every other share of the claim (`boot.rs` `held`, the snapshot job, the marker job) is dropped inside its blocking closure before the job returns. `prepare` has returned by the time `close` is called.
- The `boot_order` test binary runs its ~56 tests as threads of ONE process, and some of them fork children (`git` at the nul-scan and seed tests, `mkfifo`, `cmd`). A fork copies the whole fd table; the close-on-exec flag only closes the copy at `exec`. So a child forked by a sibling test, between its fork and its exec, holds a copy of this test's lock description. When the test then closes its first store and boots the home again (`after_plant` in `boot_order.rs`, 25 sites like it), the second `HomeLock::acquire` sees `WouldBlock` and `prepare` fails with `HomeLocked`.
- `docs/cutover-notes.md` "The home lock and the fork window" (cards dcd9db61, 0b2e34db) already records this class. It fixed the sites that asserted an immediate re-claim in binaries that fork; the `boot_order.rs` reboot sites were not covered.

Not a product bug: production never re-claims its home in-process, and a forked child holds the copy only until its exec. TS comparison (reference copy `packages/daemon/src/home-lock.ts`): `acquireHomeLock` (:110-139) claims a net endpoint (`createServer`, `server.listen` :101-121) once and holds it for the process lifetime; `release` (:139) is only used on exit paths. TS has no in-process release-then-reclaim, so there is no equivalent point. `HomeLock` is unchanged (fcntl POSIX locks would avoid the fork copy but are per-process, so an in-process double claim would succeed).

## Reproduction (red before)

`judge/runs/f9e197c0/before-loop.txt`: the unmodified `boot_order.rs` of `480747ea0` (the tree built is this branch with that one test file restored; `crates/` is byte-identical to `480747ea0`), whole binary, `--test-threads=16`, 6 niced busy loops, on judgebox. **78 runs, 12 failed** (budget cap 540 s), every failure `another daemon already holds this home`, across 8 different tests, all at a re-claim after a close (the card's own test was not among them that time): `recovery::the_archive_backstop_refreshes_an_older_snapshot_and_leaves_a_newer_one` 4, `recovery::the_archive_backstop_never_writes_through_a_link_out_of_the_archives` 3, two with 2, four with 1.

The card's single test alone cannot reproduce it (no sibling forks): `single-loop-tip.txt` runs it 250 times alone green. That loop is the DoD's literal one and proves nothing about the race; the whole-binary loop does.

## Fix

- `boot_order.rs`: `reclaim(deadline, attempt)` retries ONLY a `StoreError::HomeLocked` (downcast), fails at once on any other error, and fails loudly after the deadline (10 s `RECLAIM_DEADLINE`, 60 s for the dropped-boot waits) naming it. It returns the attempt count. `reboot`/`reboot_counting` (a full `prepare` over a released home), `reacquire` (the bare claim) and `wait_until_free` (now built on it) use it. All ~25 in-process re-claims go through it, including the polled boot in `a_boot_dropped_while_its_snapshot_job_runs...`. A refused boot writes nothing (decision 0fc40bfd), so repeating is safe.
- The retry would also hide the product bug the card feared, so the property is pinned with no retry, in its own test binary (nothing in it forks): `crates/loom/tests/close_releases_home.rs`, boot, `Store::close`, then the very next claim must succeed on the first attempt, 10 rounds, every OS. The helper's doc points a new immediate re-claim test there.
- Three tests for the helper: counted retry; any other error returned at once with exactly one call; a refusal that never ends fails at the deadline. And a unix-only test where a child holds the claim's description (`cat` with the lock file as its stdout): a bare `prepare` is refused, `reboot` waits and boots once the child is released, and the child is released only after the first refusal (a counter, not a timer).

## Evidence (Linux, judgebox; every leg through `judge/tools/gated-run.mjs --remote judgebox` via `leg.sh`)

| Log | What | Result |
| --- | --- | --- |
| `before-loop.txt` | unfixed `boot_order.rs`, whole binary, 16 threads, 6 burners | 78 runs, 12 failed (red) |
| `after-loop-tip.txt` | tip `daf2e9ca71`, same loop | 69 runs, 0 failed; all 69 runs waited out at least one refusal |
| `single-loop-tip.txt` | tip, the card's test alone, `--exact`, 250 runs | 250 green (does not exercise the race) |
| `new.txt` | `close_releases_home` + `boot_order` | 59 + 1 passed |
| `mutants.txt` | m7052, m7053, m7054, control green per filter | 3 KILLED |
| `fmt.txt` | `cargo fmt --all -- --check` | `EXIT=0` |
| `clippy.txt` | workspace, all targets, `--locked`, `-D warnings` | `EXIT=0` |
| `test.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked` | 4185 passed, 0 failed |
| `xtask.txt` | `cargo --locked xtask ci` | `EXIT=0` |

Every log here was written by `gated-run` itself at its in-tree path, all on `daf2e9ca71` (its `crates/` equal the earlier `47e004a2d`); the "before" tree is that commit with `boot_order.rs` restored to its `480747ea0` text and `close_releases_home.rs` removed. Earlier runs of the same legs, written to a scratch dir, are not committed and not cited.

## Mutants (m7052 to m7054; m7055 unused)

| Id | Seeded bug | Killed by |
| --- | --- | --- |
| m7052 | `reboot_counting` is a bare `prepare` | `a_reboot_waits_out_a_child_that_holds_the_claim_and_a_bare_boot_is_refused` (deterministic) |
| m7053 | the DB thread signals closed, then releases the claim 200 ms later | `close_releases_home.rs:44`, the pin test, which has no retry (`boot_order.rs` would have masked it) |
| m7054 | `reclaim` retries every error | `any_other_error_is_returned_at_once_and_a_refusal_that_never_ends_fails_at_the_deadline` (one call asserted) |

## Decision verdicts

- 0fc40bfd (single daemon per home, claim before any write): KEEP; untouched, and the retry relies on its "a refused boot writes nothing" clause.
- 08c81809 (early recycle reconciles before the stale reconcile): KEEP; this test still pins it, unchanged.
- be79aea2 (shutdown marker): untouched.

## Deviations and gaps

- The manager asked for a `pre_exec`-held child. `pre_exec` is `unsafe` and the workspace denies `unsafe_code`, so the test uses a child that inherits the description as its stdout: the same holder, not the same instant. The real fork-to-exec instant is not constructed; the 20/107 reproduction shows it happens.
- Windows: Rust opens files non-inheritable there, so no fork window is expected, and the helper and the pin test are cross-platform. The leg (`request-cargo.json`; the unix-only child test is not in `expectTests`) ran as GitHub run 48947070155 on a TRIAL MERGE, commit `e74d66bd1` (tip `988532351` plus `rust-port` `72a671575`, tree `153d7f890`), not on this tip alone. `crates/` of `988532351` equals that of `daf2e9ca7`. Collected with `collect.mjs --snapshot 5c6f94f1f8c4536d0ac01226ee3904247e6aadc9` into `windows-cargo/`: Windows 777 passed, 0 failed; Linux 788 passed, 0 failed; all six `expectTests` show `ok` on both OSes (checked by the lead).
- m7053's kill depends on its 200 ms delay; a delay-free reorder would be caught only statistically.
- An earlier version of this folder held scratch logs copied in with `cp`; they were removed and replaced by in-tree gated-run reruns, so no copied log is committed and no checksum table applies.
- `JUDGE_SCRUB_BARE_NAMES=<box user> node judge/ci/check-public.mjs --tree judge/runs/f9e197c0 --root .` over this folder, `windows-cargo/` included: exit 0.

## Commands

`sh judge/runs/f9e197c0/leg.sh <40-hex commit> <fmt|clippy|test|xtask|new|loop N THREADS BURNERS [exact test]|mutants ids>` through `node judge/tools/gated-run.mjs --remote judgebox --min-kb 524288 ... -- sh ...` with `JUDGE_WSL_EXE=none`; loops: `loop 400 16 6` (before and after), `loop 250 1 0 recovery::the_early_settle_...` (single).
