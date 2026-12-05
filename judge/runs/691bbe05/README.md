# Card 691bbe05 run logs

Every log is one `node judge/tools/gated-run.mjs <log> -- node judge/run.mjs --scenario-id db-a-worker-spawn-that-throws-leaves-an-exited-unarchived-row-and-frees-its-slot` on Windows, copied unedited and already scrubbed by gated-run. The first line of each is its RAM reading in raw KB. The lines above the scenario's own result are the judge's tool selftests.

Tree for every run: the task tip at its parent (b91635280) plus the node-pty carry b108e7e73, cherry-picked as scratch commit ecda05d29 on a throwaway branch (since deleted). Edits on top of it were uncommitted.

| Files | What ran |
| --- | --- |
| `diag-1..4.txt` | Original scenario, no delay, with a temporary diagnostic line `DIAG-LIVE` printing the manager's worker rows just before and after the retry spawn. The row before it shows the successor still live. All four passed. |
| `red-mutant-no-wait-delay3000.txt` | Original scenario (no wait), with a scratch-only edit in pty/host.ts that fires the stopping session's `onExit` 3000 ms late (`SCRATCH_SEED_EXIT_DELAY_MS=3000`). RED. |
| `pass-fixed-delay3000.txt` | The fixed scenario (commit 2b2566d8b), same seeded 3000 ms delay. PASS. |
| `green-1..8.txt` | The fixed scenario, no delay. 8 consecutive PASS. |

The seeded delay and the diagnostic exist only in the scratch tree, never on the task branch. The RED covers the first scenario's missing wait only: it needs a delay at least as long as the one seeded, and it does not exercise the wait added to the recycle-throws scenario. The scenario is win32-only, so no Linux run exists.
