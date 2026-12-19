# Card 74f0c202: cutting the full judge run's wall time

## What changed

- `lib/shards.mjs`: `adaptiveJobs` and `resolveJobs`. A full unfiltered run's shard count is `--jobs`, else `LOOM_JUDGE_JOBS`, else clamp(min(floor((free RAM - 4 GiB) / 1.5 GiB), floor(CPUs / 2)), 2, 6). Any other run is one process. The header line prints the value, its source and the inputs. `tools/jobs-selftest.mjs` pins the clamp edges, the precedence and the refusals, and catches seven mutants (clamp, ceiling, floor, RAM term, env over `--jobs`, env ignored, env on a filtered run).
- The summary line of a sharded or in-process run ends with its wall time (`N s wall`). It covers the scenarios only: it excludes the build and the pre-run selftests.
- `--jobs` and `LOOM_JUDGE_JOBS` accept only a plain decimal integer 1-8 (`^[1-8]$`; `1e1`, `0x3`, `03` and 9+ exit 2). The CPU term uses `os.availableParallelism()`, the RAM term `os.freemem()`. The header prints whenever the run is not in-process by default (a full run, or any `--jobs`), with the RAM and CPU figures only when the count is adaptive.
- A whole-control or unfiltered mutant run passes `--jobs 2` explicitly (today's count; the box's lane admission is sized for it), pinned in `jobs-selftest`.
- The box shard-count knob (`BOX_FILTER_JOBS`) added earlier for the dropped box measurement is removed; `box-job.sh` and `ssh-run.mjs` are byte-identical to before the card (the missing space of c824f0f61 was my own bug in b6f40436f, so before the card nothing needed fixing).
- Request key `jobs` (integer 1-6, `scenarios` mode only): `request.mjs` plans it into the job entry, `judge-remote.yml` hands it to the runner as `JUDGE_FILTER_JOBS`. Selftest cases and a control that removes the range check are in `ci/modes-selftest.mjs`.
- Untouched on purpose: `MAX_START_RETRIES`, `MAX_TEARDOWN_RETRIES`, `KILL_QUIET_MS`, the late-spawn window, every timing band.

## Profile (card 65d13c57's full TS run: snapshot 06f87a3e8, 1386 scenarios, 40 chunks at one job each)

Per-scenario times come from the `PASS ... ms` lines of each chunk log; numbers are as measured on a hosted runner at one job per chunk. Windows has 39 of 40 chunks (chunk 9 was being re-run), so its figures are low by about one chunk (17 min).

| | linux | windows |
| --- | --- | --- |
| scenarios | 1386 | 1351 (39 chunks) |
| sum of scenario times | 579 min | 668 min |
| median scenario | 10.0 s | 12.9 s |
| top 10 / 30 / 100 / 300 share of the sum | 6% / 14% / 34% / 67% | 6% / 13% / 33% / 65% |
| chunk max / mean | 21.9 / 14.5 min (1.51) | 26.1 / 17.1 min (1.52) |

- Windows families by time: merge 163 min (222 scenarios), db 100 (220), pty 88 (117), mcp 69 (171), worker 52 (46), idle 35 (23).
- Slowest Windows scenarios: `worker-report-reminder-is-sent-once-per-episode...` 407 s, `db-boot-sweep-files-one-finalize-withheld-event...` 277 s, `merge-solo-landing-commit-message-follows-the-two-project-switches` 233 s, `batch-merge-lands-oldest-work-first...` 232 s, `worker-turn-end-without-a-report-draws-a-reminder...` 210 s. Ranks 6-30 are 137-208 s.
- These are waits on real daemon timers (the 2-minute reminder, idle windows), not CPU, so they overlap across shards almost for free. They cannot be shortened without widening a band.
- Both OSes show the same 12 reds: `contract-tools-list-*` (11) and `contract-responses-orchestration-project`. Same ids on both OSes, so they are not load flakes and not jobs-related; they are not part of this card.
- Model: wall is about sum / jobs plus the serial pre-run selftests. Windows 668 min / 2 = 334 min, near the R14 gate's 355 min.

## Expected effect of the adaptive default

EXTRAPOLATED, not measured on Windows. The one measured scaling figure is the box doc's 2.2x at 3 shards (73% efficiency).

| jobs | expected wall of the Windows full run |
| --- | --- |
| 2 (before) | about 355 min (measured, R14) |
| 4 | about 200-215 min |
| 6 | about 165-185 min |

On this host (16 CPUs) the rule gives 6 when free RAM is 13 GiB or more. On a GitHub Windows runner (4 vCPU / 16 GB) the CPU term gives 2.

## Proposals dropped, with why

- B, cost-balanced shard dealing. At 2-6 shards the index split (`k % n`) is within a few percent of balanced, so the gain is under about 3% (3-8 min of a 200+ min run). At 40 GitHub chunks the spread is wider (max/mean 1.5 above), but that is the request's chunk plan, not `run.mjs`'s shard split, and the longest single scenario (407 s) bounds any rebalancing.
- C, running the pre-run selftests alongside the shards. It saves an estimated 3-6 min (their total time is not logged: unmeasured) and weakens the rule that no scenario runs before the checks pass.
- Sharing daemon boots: 478 scenarios are `own` and need their own env, so there is nothing to share.
- Teardown's late-spawn window (2 s per scenario that started sessions) and the process-table settle are soundness guards and stay.

## Measurement

- The judgebox scaling measurement (jobs 1/3/6 on a filtered set) was dropped. Every `ssh-run` leg has about 10 minutes of fixed overhead (the upload took about 3.5 min, then `pnpm install` and the build), and a foreground call is capped at 600 s. Evidence here: `merge-j3-judge.txt` (the judge's own log of 14 scenarios at 3 shards, 14/14 green; the whole leg took 9 min 47 s by the shell's clock, nearly all overhead, and its 6 MB install and build log is not kept) and `S-j1.txt` (7 scenarios at jobs 1, killed at the 580 s run limit before the judge started, EXIT=124). Neither is a scaling number.
- The scaling is measured on GitHub instead: three requests in this folder, one fixed Windows slice at `jobs` 1, 3 and 6.

## The Windows slice requests

- `request-windows-slice36-jobs1.json`, `-jobs3.json`, `-jobs6.json`: the same 36 scenario ids (merge 10, db 9, pty 6, idle 5, worker 6), `target` `ts`, Windows only. Each passes `node judge/ci/plan.mjs --request <file>`.
- A `scenarios` request is capped at 48 ids (`MAX_SCENARIOS`) and the ids travel in one environment variable and one command line, both limited to about 32 KB on Windows, so a few hundred scenarios do not fit in this mode. 36 ids were chosen so that one job at jobs 1 finishes inside the 3600 s run cap.
- Selection: ids that exist in the tree, were green in 65d13c57, are not `contract-*`, and took 15-150 s on Windows there, spread evenly by time within each family. Their Windows sum at one job was 36.2 min (the longest 132 s; Linux sum 32.7 min). Add about 3 min for the pre-run selftests that a `--scenario-id` run still performs.
- Expected wall (extrapolated): jobs 1 about 36-40 min; jobs 3 about 14-18 min; jobs 6 about 9-12 min. The floor is the longest scenario, 132 s.
- Runner ceiling: a hosted Windows runner has 4 vCPU and 16 GB. At about 1.2 GB per shard (a3deb23e's Windows peak), 6 shards need about 7 GB, which fits; the adaptive rule would stop at 2 on 4 vCPUs. Jobs 6 therefore oversubscribes the CPUs 1.5x on purpose: it is the stress point, and a red that appears only there is a finding and a cap on the CPU term, never a reason to widen a band.
- Read each result's `N s wall` summary line, plus start and teardown retries (the bounds of 3 and 8 are summed over the shards), and compare the three runs' per-scenario `ms`.

## Measured result (GitHub windows-2025, 4 vCPU / 16 GB; source tip c43fbc53d)

Collected by the Lead with `collect.mjs --snapshot` into `github-j1/`, `github-j3/` and `github-j6/` (each with its SUMMARY.txt). Every run: 36/36 scenarios green, 314 checks, 0 skipped, 0 start retries, 0 teardown retries, 0 engines outlived a stop or stuck.

| jobs | run | `s wall` (scenario phase only: excludes the build and the pre-run selftests) | speed-up vs jobs 1 |
|---|---|---|---|
| 1 | 50434450729 | 2131 s (35.5 min) | 1.00x |
| 3 | 50434451813 | 1003 s (16.7 min) | 2.12x |
| 6 | 50434452520 | 606 s (10.1 min) | 3.52x |

- All three fall inside the extrapolated bands above. Jobs 6 ran oversubscribed 1.5x on 4 vCPUs with no red and no retry, so on this slice the CPU term did not need to cap lower.
- This slice is 36 of ~1386 scenarios on a 4-vCPU runner. The real effect on the 6 h landing gate (355 min at 2 shards in R14) is measured only by the next GATED rust-port landing on the owner's host, which has 16 logical CPUs and picks up to 6 shards from free RAM.
