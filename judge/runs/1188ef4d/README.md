# Card 1188ef4d: the Rust resume and recycle-settle tests wait on the facts they assert

Code tip for every cargo leg: `5fb802af5` (the later commits touch only `judge/runs/1188ef4d/`; the legs ran on `89a0fd7ba`, `cb99ff489` and `6e5647840`, each one's archive carrying the same sources). Legs ran through `leg.sh` and `judge/tools/gated-run.mjs --remote judgebox`, one log each, foreground, `LOOM_TEST_NO_SKIP=1`. Linux only on the box (load average 10 to 14 from other runs throughout); `windows/cargo.json` is validated by `judge/ci/plan.mjs` and is not run (the Lead pushes it).

## What changed (`5fb802af5`, tests only)

- `a_caller_that_is_dropped_after_the_flip...`: the wait was on `!busy`, which `flip_fresh_live` clears before the launch, so it passed on the first read. It now waits on `resumability == "resumable"`, the fact `after_start` writes last, bounded, then keeps the whole-value assertion.
- `every_episode_of_a_reopened_pair...`: the test's own env now sets the settle timeout out of reach. Its settles (the forward settle and the halted watch both read `LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS`, default 55 s) could file a second `recycle_fleet_unresolved` (reason `timeout`, `halted: true`) while the test was slow.
- `recycle_settle.rs`'s `until` uses the shared `WAIT_BOUND` (20 s, was 10 s). The waits already anchor on the asserted fact; the bound only caps failure latency.

## Proof (old test RED, fixed test GREEN, same patch)

| Check | Log | Result |
| --- | --- | --- |
| dropped-caller, old test + 500 ms delay before the resumability write (`delay-resumability-write.patch`, `old-tests.patch`) | `box-2-red-dropped` | RED: left `("live", None, "dead")`, right `"resumable"` (the 2ed7a0d0 failure) |
| same delay, fixed test | `box-3-green-dropped` | GREEN |
| owed, old test + 100 ms settle timeout + a 300 ms stall before the planted reclaim (`settle-timeout-100ms.patch`, `stall-before-reclaim.patch`, `show-alerts.patch`) | `box-6-red-owed-shown` | RED: the second alert is `{"reason":"timeout","halted":true}` |
| same mutants, fixed test | `box-7-green-owed` | GREEN |

`box-4-red-owed` (RED, 17 s) and `box-5-red-owed-shown` (GREEN, 0.34 s) are the same old test under the 100 ms timeout WITHOUT the stall: the race is only lost when the test stalls past the timeout between a proceeded recycle and the planted reclaim, which is why the stall patch exists.

## Gates

fmt `box-1`, `box-17`; clippy `--workspace --all-targets -D warnings` `box-8`; `cargo xtask check` `box-12`; `resume::tests::recycle_settle::` (88) `box-9`, `box-13`; `resume::` minus recycle_settle (201) `box-10`, `box-14`; `recycle::` (63) `box-11`, `box-15`. All EXIT 0, twice for the test legs. The second settle run took 128 s against 6 s the first time on the same code: the box load that starved the 10 s bounds.

## Not covered

No Windows run. The two `recycle_settle.rs` 10 s timeouts of 2ed7a0d0 were not reproduced red; they are judged load starvation of correctly anchored waits (condition read live, no missed event), and the bound change is the only edit. The 2ed7a0d0 tests (stop and crash-episode) are not in this base, so the `resume::` counts here are 289, not 292. `old-tests.patch` applies forward to the fixed tree to restore the old tests.
