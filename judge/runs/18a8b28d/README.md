# Card 18a8b28d: load runs of `batch-merge-red-gate-conflict-drop-order-and-authorship`

Every log here was run against the DIAGNOSTIC commit `c43a860e2aaefb7d8466f1b7d2f727884824ae27`, never against the task tip. That commit is task head `b91635280` plus a temporary log in `resolveBranchTip`'s catch and no-match paths (`packages/daemon/src/git/worktrees.ts`), on the throwaway branch `diag/18a8b28d`, since deleted. The instrumentation wrote to a file and stderr; it never fired in any run below.

Each `pN.txt` is one `node judge/tools/gated-run.mjs --min-kb 524288 <log> -- node judge/run.mjs <selector>` process; N of them ran at once.

| directory | host | processes | selector | outcome |
|---|---|---|---|---|
| `logs-n8a` | Linux box, git 2.43 | 8 | `--filter` the scenario | p1-p4 and p7 ran it, all green; p5, p6, p8 stopped in the preflight `scrub-selftest` ("no scenario was run") |
| `logs-n10a` | Linux box | 10 | `--filter` the scenario | p5, p6, p10 ran it, all green; the other 7 stopped in the preflight `scrub-selftest` |
| `logs-n10b` | Linux box | 10 | `--filter` the scenario `--skip-notes-check` | all 10 ran it, all green |
| `logs-pre6` | Linux box | 6 | `--scenario-id` the scenario plus the four scenarios that precede it in the failing chunk, `--skip-notes-check` | all 6 green, 5 of 5 scenarios each |
| `logs-w8b` | Windows, git 2.47 | 8 | `--filter` the scenario `--skip-notes-check` | all 8 green; p2 reports engines that outlived a stop and exits 0 |

An earlier Windows N=8 launch (`w8a`) ABORTED before running anything because free memory read under the 5 GB gate; it has no log and is not counted.

Counted runs of the scenario: 5 + 3 + 10 + 6 = 24 on Linux, 8 on Windows, 32 in total, 0 failures.
