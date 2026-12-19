# Card fd51f411: the db-backup boot snapshot and periodic ticker (P8-2 exit blocker)

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only here; the Windows run is the Lead's (`request-cargo.json` and `request-scenarios.json` are the two requests to push, tree of the tip below).

Final code tip: `d7d6905910dbeab8ae4d8bf772185506c1fcb4b1` (the db-backup branch with local rust-port `f4fa85542`, the shutdown marker, merged in). `mutants-m5793-final.txt` is one mutant re-specified afterwards at `9e236e19c`, which differs from the code tip only in `mutants.json`. Every `*-final.txt` is that tip; earlier tips' logs were superseded and are not committed.

| Log | What it shows |
| --- | --- |
| `fmt-red-1.txt` | RED, first tip: two rustfmt diffs (an import order and one array layout), fixed by hand. |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt` | All EXIT=0. `cargo test --workspace --locked --no-fail-fast` with `LOOM_TEST_NO_SKIP=1`: 2451 passed, 0 failed, 0 ignored; the command is echoed on the log's `COMMAND:` line. `cargo xtask ci` EXIT=0. |
| `scenarios-rust-linux-parent-red.txt` | The Rust binary built at the PARENT `c2c5fd492`: `db-backup-b` FAILS on the four checks of the card (rotation left 6 with the planted files, no periodic snapshot, no boot snapshot for "interval 0" and "disabled"); `db-backup-a` fails (its three task-create setup steps get 404 and the boot snapshot check); `db-backup-c` passes. |
| `scenarios-rust-linux-final.txt` | `db-backup-b`, `db-backup-c` and `shutdown-marker-records-an-intentional-stop-with-its-reason-and-pid-and-the-next-boot-consumes-any-marker-valid-or-not` against the Rust binary, all three PASS (the third shows the merge with the stop path broke nothing). `db-backup-a` is not in this run: it fails only on the board's `POST /api/projects/:id/tasks` 404 (see the earlier run `scenarios-rust-linux-parent-red.txt` for the parent, and the note below). |
| `mutants-store-final.txt`, `mutants-boot-final.txt`, `mutants-scenarios-final.txt`, `mutants-m5793-final.txt`, `mutants.json` | m5780 to m5799 and m5834, m5840 to m5842: 24 mutants, each KILLED by an assertion with a green control first. m5834 (the copy written under the final name) is killed by `a_snapshot_is_never_visible_under_its_final_name_before_it_is_complete`; m5840 and m5841 (the in-flight mark dropped when the job starts, or released when the job is abandoned) by `an_abandoned_snapshot_keeps_the_ticker_busy_until_its_job_returns`; m5842 (the sweep leaves the SQLite companions) by `only_an_abandoned_partial_is_swept`; m5788 (first tick at the start) is killed by two tests now that the first one yields before it advances the clock. m5798 and m5799 are the scenario-level kills of `db-backup-b`. |
| `mutants-hang-before-timeout-helper.txt` | History, tip `45bf171bb`: m5780 to m5788 KILLED, and m5789 (the in-flight flag never released) did not fail, it HUNG: a paused-clock test waited forever for a tick that never came, until `RUN-TIMEOUT`. The tests now wait through a one-hour timeout, so that mutant is killed by an assertion (`mutants-store-final.txt`). |

Survivor found and fixed on the way: m5796 (the ticker keeps one snapshot instead of the stored `keep`) SURVIVED the first version of `the_ticker_prunes_the_snapshots_to_the_stored_keep_by_modified_time`, which waited for "two files and none planted" and caught the instant a new snapshot sits beside the one rotation is about to remove. The test now takes the lowest file count seen across six distinct snapshots; m5796 is KILLED.

## What the checks do not cover

- `db-backup-a` cannot go green until the tasks route lands (P8-3); this card's part of it is checked.
- The Windows legs (`request-cargo.json`, `request-scenarios.json`) are not run here: no cargo on this host.
- `MissedTickBehavior::Skip` is kept although Node's `setInterval` reschedules from the callback's start (tokio's `Delay`); the two differ only when the ticker task itself runs late, which is not observable at minute cadence (each tick runs as its own task): no mutant for it.
- Real wall-clock timing of the 60-minute default is not run; the paused-clock tests pin the schedule, and `the_ticker_writes_a_snapshot_of_the_live_database` runs the wiring at a 50 ms cadence.
- A refused second boot still writes one snapshot before the home lock refuses it (named gap, `docs/cutover-notes.md`).
