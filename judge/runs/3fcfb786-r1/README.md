# Card 3fcfb786: cargo and scenarios modes of the remote judge

Code tip for these logs: `b806ff3ff` (`judge/ci/{request,job-steps,cargo-log,run-job,collect,provenance}.mjs`, `modes-selftest.mjs`, the workflow, the docs). Every log below ran on the Windows host through `node judge/tools/gated-run.mjs` (RAM gate 2621440 KB, a log of its own, `EXIT=` last). No cargo ran here, and nothing was pushed. Selftests are node only. Platform run: Windows. Linux: not run (the selftest has no Linux-only path; the Linux and Windows jobs of the real runs are the proof of that).

## Selftests

| Log | Result |
| --- | --- |
| `modes-selftest-at-b806ff3ff.txt` | `judge/ci/modes-selftest.mjs`: 83 PASS, 0 FAIL, `EXIT=0` |
| `selftest-at-b806ff3ff.txt` | the existing `judge/ci/selftest.mjs`: 162 PASS, 0 FAIL, `EXIT=0` (its box-lane section prints SKIP: needs bash and flock). One check there read `run-job.mjs` for `--control-filter`; the command line moved to `job-steps.mjs`, so that check now reads the new file, still asserting the flag is handed to `run-mutants` |

## Mutants

The mutants mutate CI tooling, not the daemon, so they are not in `judge/mutants/mutants.mjs` (the precedent of dc8c238b and 26ff2ea5). `run-mutants.mjs` builds each one from a scratch copy of `judge/{ci,lib,mutants,tools}` and the workflow taken with `git show b806ff3ff:<path>`, applies one text edit (the worktree is never touched), writes its `diff -u` to `<id>.diff.txt`, and runs `modes-selftest.mjs` in the copy through `gated-run` into `<id>.txt`. A mutant is killed when its log shows a FAIL line and `EXIT=1`. `control.txt` is the same run of an unmutated copy: 83 PASS, no FAIL, `EXIT=0`.

| Mutant (whole id) | The edit | Killed by (selftest assertion that went FAIL) |
| --- | --- | --- |
| `m5105-cargo-test-drops-locked` | `--locked` removed from the cargo test argv | `steps: cargo test always carries --locked` |
| `m5106-package-job-also-passes-workspace` | a package job also passes `--workspace` | `steps: a package job has no --workspace` |
| `m5107-test-filter-loses-its-separator` | the test filter is passed without the lone `--` | `steps: the test filter comes after a lone -- and every cargo flag before it` |
| `m5108-ts-scenarios-job-sets-rust-target` | a target-ts scenarios job gets `JUDGE_TARGET=rust` | `steps: a target-ts scenarios job is one judge step with no Rust env and no cargo` |
| `m5109-rust-scenarios-job-omits-rust-target` | a target-rust judge step loses `JUDGE_TARGET` | `steps: a target-rust judge step sets JUDGE_TARGET=rust` |
| `m5110-cargo-job-name-carries-the-crates` | the cargo job name carries the crate list | `plan: cargo plans one job per os, named by os and mode only` and `plan: no job name carries a crate, a filter or a scenario id` (and, through the collect fixtures, 8 more) |
| `m5111-collect-accepts-zero-tests` | the 0-tests refusal never fires | `cargo-log: 0 tests run is refused` and `collect: a cargo job that ran 0 tests is refused and writes nothing` |
| `m5112-collect-ignores-a-missing-expected-test` | an `expectTests` name that never ran is accepted | `cargo-log: an expected test that never ran is refused by name` and `collect: an expected test that never ran is refused` |
| `m5113-scenarios-target-may-be-omitted` | a scenarios request without `target` is accepted | `request: scenarios without a target refused` |
| `m5114-scenarios-accepts-a-cargo-only-key` | `packages` and `expectTests` are accepted in scenarios mode | `request: a cargo-only key in scenarios mode refused (packages)` and `(expectTests)` |
| `x-collect-accepts-an-ignored-or-failed-expected-test` (extra, outside the m5105-m5114 range) | an expected test that is `ignored` or `FAILED` counts as ok | `cargo-log: ... is ignored`, `... FAILED` and the same two `collect:` checks |

All eleven are killed; the control is green.

## Not covered by these logs

- That GitHub runs the workflow: the workflow-text checks only assert the `if:` conditions, the toolchain pin and the `timeout-minutes` expression exist. The real runs (below, when collected) are the proof.
- The cold-build time of a Windows workspace; the caps (cargo test 5400 s, Rust build 3600 s, Rust judge 3600 s) are estimates until a run measures them.
- Windows-only Rust behaviour itself.
