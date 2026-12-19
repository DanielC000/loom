# 0cce76a6 — one owner for the pause latch and usage read, and the two tickers that take them

Card `0cce76a6` starts the schedule runner (boot-order row 20) and the wake ticker (row 15a) with the real gates. TS: `index.ts:1243-1244` and `:1538-1558` (the scheduler gate), `:957-968` and `:1608-1610` (the wake service and its start), `:2144` (the stop order), `orchestration/wake.ts:195-262` (`tick`), `sessions/service.ts:12898-12956` (`resumeForWake`).

## What `main` does now

`loom::orchestration::Orchestration::new` makes the ONE `PauseLatch` and the ONE `usage::ClaudeUsage` (over `<home>/tmp/claude-usage.json` and the live `platform.rateLimit.recencyWindowMs`). `main` takes the latch from it for the recycler's lifecycle, the crash watcher's recoverer and the wake host; `Orchestration::start` hands the same latch and read to the schedule runner and the wake ticker; `Orchestration::context` gives the gateway the same latch and `schedulerEnabled` from whether the runner actually started (boot-order row 20 (g)), never the knobs alone. `Tickers::stop` ends the schedule runner, then the wake ticker. `main` calls `Tickers::stop` first after serving, before the recovery pass, the watcher and the session sweep.

`PauseLatch::new` is disallowed in `clippy.toml`, and `PauseLatch` has no `Default`, so a private latch for one consumer does not pass `clippy -D warnings`. The only allowances: the `#[expect]` on `Orchestration::new`, the `#[expect(clippy::new_without_default)]` that keeps `new` the only constructor, and the existing crate-level test allowances. A seeded `main.rs` mutant (a private latch for the recoverer) fails `clippy` (`judge/runs/0cce76a6/leg.sh clippy-private-latch`).

## Verdicts

| TS record | Verdict |
|---|---|
| e6277d9c a deferred park wake is re-inserted, never dropped | KEEP, and extended: the re-insert is one store transaction that leaves a park's own wake deleted when a resume ended the park since the claim (M1) |
| 9edfc663 an initial tick must not end the ticker | KEEP (`WakeScheduler::run`, unchanged) |
| 61a012ce the wake dispatch is durable | KEEP (`DurableNudges`) |
| 5a6b882f the schedule runner's stop never loses a claimed slot | KEEP, unchanged; the wake ticker's stop is the simpler bound-and-leave of the recovery pass |

## Intentional differences from the reference

- **The wake ticker starts after the recovery pass has ended.** The reference starts it before the recovery (`index.ts:1609`, recovery at 1904 and 1961). Starting later means a due wake never resumes a session the recovery is about to resume (no double resume). Test: `orchestration::tests::the_wake_ticker_waits_for_the_recovery_to_end`.
- **A plain wake is NOT held by the pause (parity, deliberate).** Only a parked worker's wake checks the pause, against its manager. A plain wake is a session's own note-to-self; `resume()` has no pause check in the reference, and a worker that was killed is refused by its retirement (acc6c907 retires before it stops) and, for a start decided before the kill, by the kill epoch at the claim, not by the latch. Tests: `park_wake::a_plain_wake_resumes_while_orchestration_is_paused` pins the host-level check only (it runs over a fake pause; mutant w13r dies on it); the claim-level exemption is `kill_in_flight::a_park_wake_is_held_by_a_pause_latched_after_its_own_check_and_a_plain_wake_is_not` (mutant w25).
- **A wake for a session whose run has ended while its exit row is still being written waits** (`Presence::Exiting`): the wake is put back, nothing is resumed or nudged, and it fires once the exit is done. The reference resumes (its pty is simply not alive). Here the registry still holds the id, so a resume is a no-op and the note would go to a dead session and be consumed. Test: `wake::tests::a_due_wake_for_a_session_whose_exit_is_being_written_waits_and_fires_once_the_exit_is_done`. **Named residual:** a start that begins after the tick's `presence` read and before its claim is judged by the resume, not by this read.

## Do not

- Do not add a pause check to `resume_plain`; the parity is deliberate and tested.
- Do not make a second `PauseLatch` (or a `Default`) anywhere: one latch per daemon, from `Orchestration::new`.
- Do not build the claim builder, the recycler's lifecycle, the crash watcher's recoverer or the wake host from anywhere but `Orchestration::{claims, lifecycle, recoverer, wake_host}`: the wake host decides at its latch's kill epoch, so a host over another latch decides at epoch 0 and, once a kill-all has run, is refused as killed on every wake from then on (and 2f667dc3 retires a worker a Killed halt refuses).
- Do not reorder `background::ORDER` (the stop sequence after serving); `background::tests` pins it. Do not let the stop of the wake ticker run before the schedule runner has been told to end: `Tickers::scheduler_stopping` is the signal a test anchors on.
- Do not start the wake ticker before the recovery pass has ended, and do not stop it before the schedule runner.
- Do not put a deferred park wake back with a bare `wake_insert`: use `wake_put_back`, which checks the park in the same transaction.
- Do not report `schedulerEnabled` from the settings: it is whether the runner started.
- Do not spend a `wake_me` on `Superseded`: only the park's own wake (`Store::wake_is_park_own`) is spent by another path's resume; any other wake delivers its note to the live session (TS deletes only the park's wake, service.ts:5423).
- Do not drop a wake for a stop: a stop after the claim, and `StartError::Closed` on either resume path, put the wake back (`Deferred`).
- Do not split the unpark or the retirement into separate store calls: `wake_end_park` (delete the park's wake and file `worker_unparked`) and `worker_retire_killed` (cancel the wakes, file `worker_retired` and close an open crash episode) are one transaction each. An earlier version of this record claimed `put_back` alone closed the resurrection window; it did not while the unpark's delete and event were two calls.
- Do not make `resume_held` answer `ExitPending` inside the exit window. The code review's nit asked for it, and it was resolved the other way (Lead ruling): decision 5e4b0230 keeps `AlreadyLive` for every caller there (a human resume of a session whose exit row is being written is the no-op), so the wake host checks `ResumeService::is_exiting` itself and defers. The wake path is the only one that spends something on the answer.
