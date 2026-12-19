# cbc2bb1e: failure dumps attributed per job

- `run-job-selftest-pre-fix.txt` and `run-job-selftest-fixed.txt`: raw, unedited gated-run logs of the new `judge/ci/run-job-selftest.mjs` (two concurrent jobs, one shared `out`). Pre-fix (exit 1): a scratch tree holding `judge/ci/run-job.mjs` as of d655c1ed6 (`git show d655c1ed6:judge/ci/run-job.mjs`) next to this branch's selftest, job-steps, gated-run and the two lib files it needs, run as `node judge/tools/gated-run.mjs <log> -- node <scratch>/judge/ci/run-job-selftest.mjs`. Fixed (exit 0): `node judge/tools/gated-run.mjs <log> -- node judge/ci/run-job-selftest.mjs` at the tip. The pre-fix log shows job-b's published files holding job-a's dump and job-a's none (which job sweeps first varies per run).
- `box-leg/`: a filtered mutants leg on the Linux box (two killed mutants plus the control, three parallel lanes, source tip `e6b7adb3a`). Each mutant's `-failure-<scenario>-<time>.txt` dumps name that mutant's own scenario (three each, one per confirmation run), and the control holds none. Both mutants are `killed` in their `report.json`.

Why a dir per job rather than job-tagged dump names: the dump names come from the judge (`<scenario>-<time>.log`) and the pruner keys on that shape, so a job-private directory leaves the judge untouched and needs no cross-job coordination.

box-lane.sh and box-phases.sh only schedule; box-run.mjs starts one run-job.mjs per job against one `out`, so the box lanes had the same shared dir and are fixed by the same change.

Not covered: the selftest runs the real run-job.mjs against a fake `judge/run.mjs`; the real judge's dump writer is not exercised there (the box leg covers it).
