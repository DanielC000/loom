# Card 3fcfb786, round 3 (fix round after RPR a694576b NOT-READY)

Code tips: `fb82f4da6` and `d4b86b0f7` (one-line selftest fix); the box mutants ran at `0115a169d` (docs and logs only on top). Platforms: Windows host (RAM-gated) and judgebox Linux; no cargo on either, so nothing here ran Rust.

## What changed

- **M1** `cargo-log.mjs`: an `expectTests` name is a test's whole path or its trailing `::` segments; a name that matches more than one distinct test is refused as ambiguous, naming them. Checked against the committed real log `3fcfb786-r2/gh-47535275544`: `profiles::tests::an_update_writes_only_the_named_fields_and_null_clears` now "never ran" (it names no real test), and `concurrent_replaces_record_a_consistent_chain` is refused as ambiguous (`platform_config::tests::` and `projects::tests::`). The real be6d735f request's `an_8_3_short_name_of_a_file_in_the_vault_is_served` was satisfied only as a PREFIX of `vault_guard::tests::an_8_3_short_name_of_a_file_in_the_vault_is_served_and_streams_and_drives_are_refused`, so the same request would now be refused: name it in full.
- **M2** provenance records `jobJson=` (the JOB env the runner received, canonical); collect compares it with the planned entry in both `--snapshot` and `--tree --request` and refuses any difference or a missing value. A `--tree --request` request must carry `sourceTree` (equal to `--tree`). `expectOses` is no longer a request edit in that mode: the request key is refused and the flag `--expect-os <os,os>` is used, recorded in SUMMARY as `expectOses=... (collect flag --expect-os)`. **Not yet proven on a real runner:** whether GitHub's `toJSON(matrix)` canonicalises to exactly the planned entry. If it does not, the first real run is refused by collect (it names both JSONs), which is the safe direction; fix the comparison then.
- **M3** `run.mjs` prints `judge: target=<JUDGE_TARGET|unset> daemon=<command>` first (not for `--shard` children). collect requires a target-rust job's log to show `target=rust` and a daemon ending in `target/debug/loom[.exe]`, and a target-ts job `target=unset` and no such binary. `modes-selftest.mjs` now drives the real `run-job.mjs` in a scratch root (stub judge steps, the env coming from the real `stepsFor`) for both targets and a cargo job.
- **m1** SUMMARY flags `ABORTED=EXIT!=0 with 0 FAILED`. **m2/m3** one `SCENARIOS_JUDGE_S` = 3600 for both targets, a request may name at most 48 scenarios, and a selftest asserts every kind's steps (cap + 300 s wait) fit the job timeout minus 600 s. **m5** a `--tree` collect without `--request` on a cargo download writes `cargoChecks=NOT RUN for <jobs>`. **m6** `probeLinks(base, symlink = fs.symlinkSync)` and a stub that refuses directory symlinks (kills x13).
- Design doc mode table updated (`--no-fail-fast`, `dirSymlink=`, the checks above).

## Selftests (this host, RAM-gated)

`modes-selftest.mjs` all passed at `d4b86b0f7`; `selftest.mjs` all passed at `fb82f4da6` (its fixture got `jobJson`).

## Mutants

`run-mutants.mjs` (this folder) makes a scratch copy of `judge/{ci,lib,mutants,tools,fixtures,traceability,run.mjs}` and the workflow from a committed tip, applies one text edit (it refuses unless the edited text occurs exactly once), and runs `modes-selftest.mjs` in the copy; killed means EXIT=1 with a FAIL line. The control is the same run unmutated.

- **Box (Linux, judgebox, tip `0115a169d`, `box/`): the full set, control EXIT=0 with 164 PASS and no FAIL, and all 23 mutants killed**, each by the check named in its first FAIL line (`box/<id>.txt`, edits in `box/<id>.diff.txt`): m5105, m5107, x5, x6, x13, y1 to y18. Run by one ssh script under `~/loom-judge/r-3fcfb786-<rand>` (a `git archive` of the tip, `git init`, `nice -n 10`), its folder removed afterwards. No mutant is win32-only. One kill is weaker than it looks: y13 (run.mjs names no daemon) fails with the same missing-`judge/scenarios` error the control sees after the line, so what kills it is the absence of the `judge: target=` line, which the control's output has.
- **Windows host (`*.txt` beside this README, tip `d4b86b0f7`):** the control (EXIT=0) and m5105, m5107, x6, y1, y2, y3 killed; the background run was then reaped for low memory, and the logs of the mutants it was in the middle of were deleted. The box set above supersedes them; they are kept as the Windows-host evidence.
- **m4 (r2 README:98 says every earlier mutant's `from` text still occurs once):** at the r2 tip that was false for m5105, m5107, x5 and x6 (the RPR's finding; r2 is not edited). At `0115a169d` the runner's once-only check passes for all 23 and m5105, m5107, x5, x6 are re-run and killed (box and, for m5105, m5107, x6, Windows).
- Not covered by any mutant here: the real GitHub runner (whether `toJSON(matrix)` equals the planned entry is unseen until a real collect) and the real Rust binary.

## Re-collect of gh-47535275544 (nit)

`gh-47535275544-recollect/` is that download collected by the COMMITTED code at `86780390f` (`git archive` of it, `--tree 5559d60a...` with the request-as-given). Against the old folder's `SUMMARY.txt` the only difference is `dirSymlink=unrecorded` on both job lines: the old SUMMARY was written by a collect from before that field existed (uncommitted at the time). The new code cannot collect that download at all (no `jobJson`, and its want `an_8_3_...` is a prefix), which is intended.

## Final real run (the Lead pushes)

`request-scenarios.json`: target rust, windows and linux, seven ids. A3's five P8-2 scenarios (from the A3 README, all `step: P8-2` in `judge/port-steps.json`): `rest-loopback-port-treats-proxy-shaped-requests-as-forwarded`, `rest-proxy-listener-fails-closed-behind-real-reverse-proxies`, `rest-proxy-listener-opens-only-with-a-token-and-a-valid-config`, `rest-proxy-failed-token-flood-is-throttled-and-never-locks-out-a-valid-token`, `e2e-gateway-per-token-rate-limit`; plus be6d735f's two: `rest-daemon-without-a-web-dist-still-serves-its-api`, `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json`. The cargo request is `judge/ci/examples/cargo.json` (valid; its leaf wants are unambiguous only if the log has one test per name: check `collect` on the result). The scenarios log must now show `judge: target=rust daemon=...target/debug/loom[.exe]` or collect refuses it.

## The first real runs of this code (collected with `collect.mjs --snapshot` from `0115a169d`)

Both were built by the Lead from sourceTip `0115a169d`, sourceTree `3fffb9b9...`, and collected with this round's code (jobJson, daemon line and the cargo checks all on). No collect refused, so `toJSON(matrix)` on a real runner canonicalises equal to the planned entry (provenance `jobJson=` matched on all four jobs), and the daemon line was present.

- **Cargo, run 47547852595** (`gh-47547852595/`, snapshot `abd88294...`, request `judge/ci/examples/cargo.json`): linux and windows EXIT=0, 3 tests passed each, so both expected tests ran and are unambiguous leaves. `fileSymlink=ok`, `dirSymlink=ok`, `junction=ok` on both: the directory symlink probe on `windows-2025` (image 20261129.326.1) is `ok`, which the earlier README sections said was unmeasured.
- **Scenarios, run 47547852684** (`gh-47547852684/`, snapshot `b16f5a8c...`, request `request-scenarios.json`, target rust): both OSes EXIT=1, **5/7 green, 57 checks**. Each log opens with `judge: target=rust daemon=...target/debug/loom` (`loom.exe` on Windows), so the Rust binary is proven to have run (the missing proof of M3). The five A3 P8-2 scenarios PASS on Linux and Windows (`rest-loopback-port-...`, `rest-proxy-listener-fails-closed-...`, `rest-proxy-listener-opens-only-...`, `rest-proxy-failed-token-flood-...`, `e2e-gateway-per-token-rate-limit`), which closes the retro-run gap for the three that had not run on Windows.
- **The two FAILs are NOT passes and are not a product or tool fault:** `rest-daemon-without-a-web-dist-still-serves-its-api` and `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json` failed on both OSes because the Lead's snapshot was cut from a tip one commit behind `rust-port`, without `cbe3d35c8` (the project routes), so `GET /api/projects` answered 404. Re-run from the forward-merged tip (this branch merged `rust-port`, merge commit `e5e84dd6f`) to get them green.
- Not proven by these runs: the 48-scenario cap and job timeouts on a real runner (7 ids took about a minute each at most), and `ABORTED=`/`cargoChecks=` on real logs.

## The re-run from the forward-merged tip: 7/7 green

Run 47548762341 (`gh-47548762341/`, snapshot `25df4300...`, snapshotTree `4f32923b...`, request `request-scenarios.json`, target rust), built from sourceTip `7c0908f6d` (which holds the merge of `rust-port` with `cbe3d35c8`), collected with `collect.mjs --snapshot` and accepted (jobJson, daemon line and the build log all checked). **Both OSes EXIT=0, 7/7 scenarios green, 57 checks**, each log opening with `judge: target=rust daemon=...target/debug/loom[.exe]`. `rest-daemon-without-a-web-dist-still-serves-its-api` and `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json` are green on Linux and Windows in THIS run; the earlier 5/7 run above stays as it was recorded (those two failed there because of the old snapshot). Privacy: only the public repo slug in the provenance.

## Named gaps (unproven, not claims)

- The 48-scenario cap: no real run has named more than 7 ids; the "about a minute each" figure is the Lead's, and a 48-id job has not run on a runner.
- `ABORTED=EXIT!=0 with 0 FAILED` and `cargoChecks=NOT RUN` are tested only on synthetic logs, never seen on a real runner log.
- A real cargo log that is ambiguous or ignored under the new matcher: only the committed be6d735f log was checked by hand (it would now be refused for its prefix want).
- `run-job.mjs` is driven by the selftest only with stub judge steps; the real cargo build step and judge ran on the runners in these runs only.
- Nothing here runs the Rust daemon's own tests: cargo test ran only the examples/cargo.json filter (3 tests).

## Round 4 (fix-range RPR b154cab3)

- **Correction to the Mutants section above (the Windows-host logs are not kill evidence).** `m5105`, `m5107`, `x6`, `y1`, `y2` and `y3` in the Windows-host `*.txt` beside this README each also carry the two `run.mjs` FAIL lines that the Windows-host control (`control.txt`, a different invocation of the runner, EXIT=0) does not have, so their copy was not the control's and a FAIL in them cannot be attributed to the mutant; the box set (`box/`, control EXIT=0 on the same copy shape) is the evidence.
- **`judge: ...` line.** It moved to a judging run only: `--list` printed it and shifted `run-chunk.mjs`'s chunk headers by one line and turned `tools/confirm-selftest.mjs` red. The format is now `judge: target=<t> elements=<n> daemon=<command>`, and collect requires exactly one element, the built binary, for a rust job. `modes-selftest.mjs` pins `--list` to `id<TAB>title` lines and runs a real judging run for the line; `judge/ci/selftests.mjs` runs the ci selftests with `confirm-selftest.mjs`.
- **`--tree` without `--request`** takes each cargo or scenarios job from provenance `jobJson` and runs the request-free checks; a job with no recorded job is named in `cargoChecks=NOT RUN` or `daemonChecks=NOT RUN`.
- A want matching tests in more than one crate binary is ambiguous; a `- should panic` test line is parsed.

### Round 4 evidence (judgebox, Linux, tip `1e962e610`, `box4/`)

`judge/ci/selftests.mjs` (selftest, modes-selftest, confirm-selftest) passed on the box: `box4/selftests-all.txt`, EXIT=0. The mutant control (`modes-selftest` plus `confirm-selftest`, `--fast`) is EXIT=0 with no FAIL, and all 32 mutants are killed (EXIT=1, a FAIL line naming the check, no crash): the 23 of round 3 with their edited text updated for the new daemon line, plus `z1` (the `--list` line, killed by the new `--list` pin), `z2` (job not taken from `jobJson`), `z3` (`daemonChecks` silent), `z4` and `z5` (crate ambiguity), `z6` (`should panic`), `z7` (two-element daemon), `z8` (a later TS element), `z9` (run-job env). Two earlier box attempts at `3f8861e80` were void and are not kept: their archive left out `xtask/`, `.gitignore` and the `judge/runs` files the allowances name (mine, not a product fault).

Windows host, once, RAM-gated (free 2.8 GB at start): `judge/ci/selftests.mjs` at `1e962e610` (code identical to `3f8861e80` plus the mutant runner's copy list), `selftests-windows-at-1e962e610.txt`: selftest, modes-selftest and confirm-selftest all exit 0, `EXIT=0`. The earlier Windows attempts at this round's code were reaped for low memory before finishing and are not kept.
