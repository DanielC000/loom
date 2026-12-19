# Card 3fcfb786 round 2: LOOM_TEST_NO_SKIP, red cargo jobs, the hard cap, the link probe

Code tip for these logs: `cbb25643c`. Round 1 (`../3fcfb786-r1/`, tip `b806ff3ff`) stays as it was: its README describes that tip, and its `x-collect-accepts-an-ignored-or-failed-expected-test` mutant is superseded here by `x1` and `x2` (the Lead's scope delta made a `FAILED` expected test a verdict, not a refusal). Every log ran on the Windows host through `node judge/tools/gated-run.mjs`; no cargo ran here and nothing was pushed.

What changed at `cbb25643c`:

1. Every cargo test job runs with `LOOM_TEST_NO_SKIP=1` (`job-steps.mjs`); no other job (the Rust build step, the judge steps, a chunk, a mutant) gets it.
2. `collect.mjs` collects a red cargo job. It refuses a cargo job only for no `test result:` line, 0 tests run, or an `expectTests` name that never ran or ran `ignored`. `SUMMARY.txt` shows `failedTests=<full names>` and the job's `EXIT=`. A job the hard cap killed (`RUN-TIMEOUT`, `EXIT=124`) is collected for its log and flagged INCOMPLETE (exit 1), and is not also refused for its missing test result line.
3. The hard cap: `gated-run --run-s` kills the command and still writes the log. `modes-selftest.mjs` runs a command with a hung grandchild under `--run-s 3`: the log holds the command's output, `RUN-TIMEOUT` and `EXIT=124`, the call returns 124 in under a minute, and on Windows the grandchild is dead (`taskkill /F /T`). On POSIX `gated-run` signals only the direct child, so a grandchild test binary may outlive it; the selftest does not assert that case and kills the leftover itself.
4. File symlinks and junctions: whether the `windows-2025` session can create a file symlink is not verified from any doc. Chosen approach: a probe, not a blocking step. `provenance.mjs` (run first by every job) calls `links-probe.mjs`, which creates a file symlink and a junction in a scratch folder under the temp dir, reads through each, removes the folder, and records `fileSymlink=` and `junction=` as `ok` or `failed (<code>)`; collect prints both on each cargo job's SUMMARY line. It cannot fail a job. A test that fails for want of a link then reads against the recorded outcome as an environment fact.

## Selftests

| Log | Result |
| --- | --- |
| `modes-selftest-at-cbb25643c.txt` | 95 PASS, 0 FAIL, `EXIT=0` (83 at `b806ff3ff`; the new checks: the no-skip env and its non-leak, a red job collected with its failed names, a hung job collected and flagged, the hard cap with a hung grandchild, the link probe and its provenance keys, the symlink fields in SUMMARY) |
| `selftest-at-cbb25643c.txt` | the existing `selftest.mjs`: 162 PASS, 0 FAIL, `EXIT=0` |

## Mutants

Built by `run-mutants.mjs` exactly as in round 1 (scratch copies of `git show cbb25643c:<path>`, one text edit each, `diff -u` in `<id>.diff.txt`, the selftest run in the copy through `gated-run`). `control.txt`: 95 PASS, no FAIL, `EXIT=0`. `m5105` first drew `gated-run` exit 3 (RAM never cleared within 500 s on a busy host, nothing was judged); it was re-run alone with the same runner (`... m5105-cargo-test-drops-locked`), and its committed log is that run. The `x` ids are outside the card's m5105-m5114 range, which was spent.

| Mutant (whole id) | The edit | Killed by (selftest assertion that went FAIL) |
| --- | --- | --- |
| `m5105-cargo-test-drops-locked` | `--locked` removed | `steps: cargo test always carries --locked` |
| `m5106-package-job-also-passes-workspace` | a package job also passes `--workspace` | `steps: a package job has no --workspace` |
| `m5107-test-filter-loses-its-separator` | the filter is passed without the lone `--` | `steps: the test filter comes after a lone -- and every cargo flag before it` |
| `m5108-ts-scenarios-job-sets-rust-target` | a target-ts job gets `JUDGE_TARGET=rust` | `steps: a target-ts scenarios job is one judge step with no Rust env and no cargo` |
| `m5109-rust-scenarios-job-omits-rust-target` | a target-rust judge step loses `JUDGE_TARGET` | `steps: a target-rust judge step sets JUDGE_TARGET=rust` |
| `m5110-cargo-job-name-carries-the-crates` | the cargo job name carries the crate list | `plan: cargo plans one job per os, named by os and mode only`, `plan: no job name carries a crate, a filter or a scenario id` and the collect fixtures (12 FAIL in all) |
| `m5111-collect-accepts-zero-tests` | the 0-tests refusal never fires | `cargo-log: 0 tests run is refused`, `collect: a cargo job that ran 0 tests is refused and writes nothing` |
| `m5112-collect-ignores-a-missing-expected-test` | a never-run expected test is accepted | `cargo-log: an expected test that never ran is refused by name`, `collect: an expected test that never ran is refused` |
| `m5113-scenarios-target-may-be-omitted` | `target` may be omitted | `request: scenarios without a target refused` |
| `m5114-scenarios-accepts-a-cargo-only-key` | `packages` and `expectTests` accepted in scenarios mode | `request: a cargo-only key in scenarios mode refused (packages)` and `(expectTests)` |
| `x1-collect-accepts-an-ignored-expected-test` | an `ignored` expected test is accepted | `cargo-log: an expected test that is ignored is refused and says ignored`, and the same `collect:` check |
| `x2-collect-refuses-a-red-job` | a `FAILED` expected test is refused again | `cargo-log: a red run is not a problem ...`, `collect: a red cargo job is collected, not refused ...`, `collect: SUMMARY gives the red job's EXIT and the full names of its failed tests` |
| `x3-cargo-job-drops-the-no-skip-env` | `LOOM_TEST_NO_SKIP` removed from the cargo job | `steps: a cargo job runs with LOOM_TEST_NO_SKIP=1` |
| `x4-no-skip-env-leaks-to-the-rust-build` | the Rust build step gets the no-skip env | `steps: no other job gets LOOM_TEST_NO_SKIP` |
| `x5-summary-hides-the-failed-test-names` | SUMMARY omits `failedTests=` | `collect: SUMMARY gives the red job's EXIT and the full names of its failed tests` |
| `x6-collect-refuses-a-job-the-cap-killed` | a hung job's missing test result line is refused | `collect: a job the hard cap killed is collected for its log and flagged incomplete, never refused as a log with no test result` |
| `x7-provenance-omits-the-link-probe` | provenance drops the probe | `links: provenance records the file symlink and junction outcome and the Rust toolchain versions` |

All seventeen are killed; the control is green.

## Not covered

- That GitHub gives a `windows-2025` session the symlink privilege: unknown until a real run's provenance says. The probe only records it.
- That a hung `CON` read is killed on a runner: the selftest proves the cap and the tree kill with a hung grandchild on this host, not with `CON` itself and not on Linux.
- The workflow on GitHub and the cold-build time (see round 1).

## First real runs (GitHub, windows-2025 and ubuntu-24.04)

Both snapshots were pushed by the Lead from tip `7e13684ba` (source tree `9880f1ad90053d878c6926e70417e7dfe4119fa9`), so these runs predate `cbb25643c`: they have no `LOOM_TEST_NO_SKIP`, no link probe and no `failedTests=` in SUMMARY. The snapshot commits are not objects in this repository (no fetch), so `collect.mjs --snapshot` could not run; both were collected with `--tree <source tree>` (`completeness=UNCHECKED`: the job set was read from the downloaded folder, not planned). The cargo-log checks that need the request were run separately by `check-cargo-logs.mjs` (same `cargo-log.mjs`) against `judge/ci/examples/cargo.json`, which is the request apart from the source fields. Windows image `win25-vs2026/20261129.326.1`, Linux `ubuntu24/20261129.29.1`, `rustc 1.99.0`, `cargo 1.99.0`.

| Run | Folder | Job | Result |
| --- | --- | --- | --- |
| cargo `47529483355` (branch `judge-run/3fcfb786-cargo`, snapshot `11c0fe2b`) | `gh-47529483355/` | `windows-cargo` | `EXIT=0`: 3 passed, 0 failed, 0 ignored: `an_ipv6_bind_host_is_dual_stack_so_an_ipv4_client_reaches_it`, `a_bind_failure_is_a_refusal_naming_the_address`, `a_header_block_that_is_not_finished_in_10_seconds_is_cut` all `ok`; both `expectTests` ran `ok` (`gh-47529483355-check.txt`) |
| | | `linux-cargo` | same 3 tests `ok`, `EXIT=0` |
| scenarios rust `47529483027` (branch `judge-run/3fcfb786-scen`, snapshot `ee78b3a0`) | `gh-47529483027/` | `windows-scenarios` | `cargo build --locked -p loom` `EXIT=0` (1m13s), then `2/2 scenarios green, 18 checks, 0 skipped`, `EXIT=0` |
| | | `linux-scenarios` | the same, `2/2 green, 18 checks`, `EXIT=0` |

- The Windows run exercised the `127.0.0.2` real-listen path (`a_header_block_that_is_not_finished_in_10_seconds_is_cut` binds it) and the IPv6 dual-stack test on a hosted runner; they passed, so no fallback to another loopback address was needed there. The dual-stack test skips with a message on a host without `::1`; the log shows `ok` either way, so a skip is not distinguishable here (the `LOOM_TEST_NO_SKIP` delta is what closes that).
- **The cargo run's two jobs are shown as failed by GitHub although their test step is green (`EXIT=0`, artifacts uploaded):** the post step of `actions/setup-node` failed with `Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved`, because `cache: pnpm` was set and a cargo job skips `pnpm install`. Fixed at `d16905730` (`cache: ${{ matrix.kind != 'cargo' && 'pnpm' || '' }}`), pinned by a workflow-text check, and the check's mutant `x8-cargo-job-asks-setup-node-for-a-pnpm-cache` is killed (`x8-...txt`; `modes-selftest-at-workflow-cache-fix.txt` is the green run). The scenarios run was green end to end. A re-push is needed for a clean green cargo run.
- Measured times (job start to end): cargo, Windows 2m16s, Linux 1m25s (a cold compile of `loom-gateway`'s test profile: 1m14s Windows, 51s Linux; the run's own log gives them). Scenarios, Windows 5m04s and Linux 3m29s, of which the Rust debug build is 1m13s on Windows and the judge about 1 min per scenario. These are for ONE package and two scenarios; a `--workspace` test build will be longer, and the caps (cargo test 5400 s, Rust build 3600 s, Rust judge 3600 s, job timeouts 120 and 180 min) are left as they were, still estimates for the workspace, because one small run is not a measurement of it.
- `windows-cargo` and the Rust scenarios had no link probe, so the symlink privilege question is still open; the next run's provenance answers it.

## Second pair of real runs, and the be6d735f runs (final code `c4e6b0e39` and the combined tree)

Windows image `win25-vs2026/20261129.326.1`, Linux `ubuntu24/20261129.29.1`, `rustc`/`cargo` 1.99.0. All three were collected with `--tree <source tree> --request <the request>`: the snapshot commits are not objects in this repository (no fetch), so `--snapshot` could not run. The request files are in this folder as `gh-<run>-request-as-pushed.json` (read with `gh api` from the pushed branch, read-only; each carries its own `sourceTip` and `sourceTree`, which collect checks equal the `--tree` value). `completeness` is therefore checked against that file's plan (every planned job present, no other), not against the snapshot itself.

| Run | Folder | Job | Result | Link probe | Job time |
| --- | --- | --- | --- | --- | --- |
| cargo `47535275035` (`judge-run/3fcfb786-cargo2`, from `c4e6b0e39`, sourceTree `a70acacc`), the clean proof | `gh-47535275035/` | `windows-cargo` | `EXIT=0`, 3 passed, 0 failed, 0 ignored; both `expectTests` `ok`; job green | `fileSymlink=ok`, `junction=ok` | 2m49s (compile 1m31s) |
| | | `linux-cargo` | `EXIT=0`, 3 passed | `ok`, `ok` | 1m01s (compile 37s) |
| be6d735f cargo `47535275544` (`judge-run/be6d735f-cargo`, combined tree `dac1748f`, sourceTree `5559d60a`) | `gh-47535275544/` | `windows-cargo` | **`EXIT=101`, 282 passed, 3 failed** (below) | `fileSymlink=ok`, `junction=ok` | 2m18s (compile 1m05s) |
| | | `linux-cargo` | `EXIT=0`, 732 passed, 0 failed | `ok`, `ok` | 1m21s (compile 41s) |
| be6d735f scenarios, target rust `47535275154` (`judge-run/be6d735f-scen`, sourceTree `5559d60a`) | `gh-47535275154/` | `windows-scenarios` | build `EXIT=0` (1m00s), then `2/2 scenarios green, 13 checks`, `EXIT=0` | `ok`, `ok` | 3m24s |
| | | `linux-scenarios` | `2/2 green, 13 checks`, `EXIT=0` | `ok`, `ok` | 2m28s |

The be6d735f scenarios were `rest-daemon-without-a-web-dist-still-serves-its-api` and `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json`.

**The be6d735f Windows cargo job is genuinely RED (code, not workflow).** Three tests of `loom-gateway --lib` FAILED on `windows-2025` (all passed on Linux):

- `fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection`: `crates\loom-gateway\src\fleet.rs:602`, `assertion left == right failed, left: None, right: Some(1009)`.
- `project_dirs::tests::a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives`: `crates\loom-gateway\src\lib.rs:172`, `LOOM_TEST_NO_SKIP=1: this case must run on this host, but it would skip: this platform or account cannot create a directory link`. The runner's file-symlink and junction probes are both `ok`, so what that test needs is something the probe did not measure (a DIRECTORY symlink); `links-probe.mjs` now also records `dirSymlink=` (the next run's provenance answers it).
- `token_sockets::tests::a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen`: `token_sockets.rs:245`, `two rotations never landed in one millisecond in 2000 tries`.

That run did NOT yet have `--no-fail-fast`, so cargo stopped after the failing `loom-gateway` lib binary: the later binaries (including `loom-store`) did not run on Windows (the log's last lines say `error: test failed, to rerun pass -p loom-gateway --lib`). The 13 expectTests all ran in the lib (checked: `no problems` for the Windows job). `--no-fail-fast` is now always passed, so a re-push runs every crate.

**Collecting that run needed a change to the request, honestly stated.** The request as pushed lists Windows-only expectTests for both OSes, so collect refused the Linux job (`expected test ... never ran`; a `#[cfg(windows)]` test does not exist on Linux). `expectOses` (new key) names the OSes that must show them. The Windows-only request given to collect is `gh-47535275544-request-as-given.json`: the pushed request plus `"expectOses": ["windows"]` and nothing else; `gh-47535275544-request-as-pushed.json` is the pushed one. The SUMMARY names `expectOses=windows`. The red Windows job is collected, not refused, with its three `failedTests=` in SUMMARY.

## Other changes at `298c281d4`

- `expectTests` and `testFilter` names may be up to 200 characters (were 80); a real test path is longer. Selftest: a 145-character name accepted, 200 accepted, 201 refused, and found in a log. Mutant `x9`.
- `collect --tree <source tree> --request <file>`: the plan, the scope lines and the cargo checks come from that file; refused with `--snapshot`, with no file, with a request whose own `sourceTree` is not the `--tree` value, or with a planned job absent. Mutant `x10` (tree collect skips the cargo checks).
- `expectOses`: mutant `x11`. `--no-fail-fast`: mutant `x12`.
- The links probe also records `dirSymlink=`. **Mutant `x13-provenance-probe-omits-the-directory-symlink` SURVIVED** (its log ends `EXIT=0`): the selftest only checks that the probe answers `ok` or `failed (...)` in the right shape, never that a link that cannot be made is reported as failed (that cannot be forced portably here: it depends on the host's privilege, which is `EPERM` on this host and `ok` on the runner). Named gap: the probe's real outcome is proven only by a real run's provenance (the two runs above for file symlink and junction), not by the selftest.
- Selftests at `298c281d4`: `modes-selftest-at-298c281d4.txt` 119 PASS, 0 FAIL, and `selftest-at-298c281d4.txt` (the existing one) 162 PASS, 0 FAIL, both `EXIT=0`. Earlier mutants from the first two rounds were not re-run here, since this change does not touch what they mutate (their `from` text still occurs once in the new files, which `run-mutants.mjs` checks when it runs).

## What the real runs show about the caps

One small package takes 1-3 minutes on a hosted runner (compile 37-91 s). The cargo test cap (5400 s), Rust build cap (3600 s), Rust judge cap (3600 s) and job timeouts (120 and 180 min) are unchanged: they are for `--workspace`, which none of these runs measured.
