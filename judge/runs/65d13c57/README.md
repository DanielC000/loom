# Reference sync to primary main 011789bca (card 65d13c57)

Pin: `reference.json` now names 011789bcace073c480903e597e6c820d759b50d5 (was 313af381). Sync commit e6028398e; every staged blob id equals primary's except the four kept rust-port edits (`working-tree-eol-guard.mjs`, the `d5e3fa82` note, the `08c81809` Rust-port section, and the rust-port-only records primary does not have).

Legs (judgebox, `gated-run --remote judgebox`, one ssh-run each; logs scrubbed by `collect`):
- `p2`: seven scenarios at the PARENT commit 6110e89a4, all red: the box-layout reds (card f334d033), not sync reds. `p3`: the seven scenarios that went red after the sync, green at the parent. `p7`: the four worktree-GC scenarios at the parent, green.
- `l1`: first leg after the sync (243 scenarios, 14 red: the 7 above plus 7 sync reds). `l5`, `l6`, `l8`: the re-pinned scenarios (l6 also swept worktree, gateway, nul, scratch, retention, fleet, shutdown, backup, relay, engine: 306/313, four new worktree-GC reds, re-pinned and green in l8).

Disclosures:
- Legs 1 to 6 were launched as a backgrounded local process (a trailing `&` inside a background Bash call) and polled; this broke the foreground rule. From leg 7 on each leg ran in the foreground. The driver pid of leg 6 was found afterwards (not captured at launch).
- The kept box run folder used to re-record two goldens was removed by its exact path.
- Row-note line numbers inside parentheses (prose) are NOT re-anchored; only the `Asserted:` and `Not asserted:` lists are (the checker ignores prose).
- Not run: mutants (the foreground budget of one Bash call is shorter than a mutant leg; see the report), the full judge (GitHub), the rest of the families beyond the filters above, any Rust-target leg, any Windows run.

Later evidence: `xtask.txt` is `cargo xtask check` on the box via `box-cargo-leg.sh` (fresh `git archive` extract, `git init && git add -A`, tip 745a5afbb): `xtask check: ok`. `sw` is the five sweep scenarios run filtered after the routes.tsv/tools.tsv regeneration: 5/5 green, 78 checks. `rq-full.json` and `rq-mut.json` are the validated GitHub requests (full judge on linux and windows, 40 shards; the 35 mutants of the re-pinned scenarios).

GitHub runs of tip 746091496 (the Lead pushed both; the snapshots are parentless trees of that tip plus `judge/ci/run-request.json`):
- Full judge, run 50290806807, snapshot 06f87a3e8e14d248f4ba95f78757fb5d10a2ca58, linux + windows, 40 shards, collected into `gf` (all 80 chunk jobs are in `gf`: the first attempt of windows chunk 9 lost its runner, so `wc9` is from attempt 2 of the same run, `runAttempt=2`, `CHUNK 9/40 EXIT=0`, 35/35 scenarios green; `collect.mjs --snapshot` accepted the run with that attempt). Red scenarios in the collected chunks: the 11 `contract-tools-list-*` and `contract-responses-orchestration-project`, on both OSes (re-pinned: causes in `reference-sync.tsv`, primary 57c7b250d, 590bfa162, c21e555fd and 25fe7a74e), plus the chunk-0 preflight `check-mutant-finds` with 30 non-unique finds (re-anchored, same ids; `m4915` then survives, see `gaps-round4.tsv`). None of the 7 box-layout reds of `p2` appeared on a hosted runner, so they are specific to the judgebox layout.
- Mutants, run 50290807018, snapshot 70bbecb2d20fb5e5bbdf2739995ca316d8baba41, linux, 35 ids + control, 37/37 jobs green, collected into `gm`: every real mutant killed and confirmed (rule 3), every control green.
- `g12`: the 12 re-pinned contract scenarios, 12/12 green on the box at the tip after the re-pin.
- The 30 re-anchored finds were each run on the box once (first-pass only, `--confirm off`, in a kept build folder, since a rule-3 mutant leg exceeds the 10-minute foreground budget): 29 killed, `m4915` survived (a known survivor). The 29 are not in `gm`; their rule-3 confirmation is run 50441553771, collected into `gm2` (below).
- `gf` and `gm` were collected outside the repository (the failure-file names pass 200 characters) and re-homed under short names; `map-sha.tsv` in each maps every short path to its original relative path and the sha256 of the original bytes.

`xtask2.txt`: `cargo xtask check` again on the box at tip 099f5537f (`xtask check: ok`, XTASK_RC=0), after the re-anchored finds, goldens and collected runs.

Rule-3 confirmation of the 29 re-anchored finds: GitHub run 50441553771 (linux, 29 mutants + control, 31/31 jobs), snapshot bb1711994ec15fe2dafec659605b8b0c5249fe38, collected outside the repository and re-homed into `gm2` (`map-sha.tsv` maps each short path to its original path and the sha256 of its bytes): every one of the 29 is `killed (rule-3 confirmed)` by its own scenario, the control is green, `m4915` is deliberately not in the run (known survivor). `xtask3.txt` is `cargo xtask check` on the box at the evidence tip c247b9481 (`xtask check: ok`).

Fix-up round: `rq-scn.json` is the validated GitHub request (scenarios mode, target ts, windows and linux) for the 12 re-pinned contract scenarios and the r34 fail-safe scenario, whose assertion half that could not fail was dropped (no golden and no row note changed, so no re-pin). `r34/ssh-run.txt` is the one box attempt kept: the box run timed out at the foreground cap of 585 s after the 49 s build, with the scenario still running (the archive upload alone is about 3.5 minutes on a busy box), so the scenario is NOT run on the box in this round; the GitHub request covers it. `xtask4.txt` is `cargo xtask check` on the box at tip 0e17fc55c (`xtask check: ok`, XTASK_RC=0), run through `box-cargo-leg.sh` with `xtask-leg.sh`.

`gs`: the `rq-scn.json` request ran as GitHub run 50452571848 (snapshot bffbd8d0d50a347e27e4bcaf9c18990df94b8cff of tip 5781c143f), collected with `collect.mjs --snapshot`. All 13 requested scenarios ran and passed on both linux (ubuntu-24.04) and windows (windows-2025), EXIT=0 on each, 0 FAIL lines. This covers the r34 scenario that the box could not finish. The Lead made this collect commit.
