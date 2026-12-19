# Curated corpus: rule-3 re-grade sample

Rule 3 is now the definition of a kill (`confirm.mjs`, shared by `run-mutants.mjs`, `run-independent.mjs` and `independent-summary.mjs`). A first-pass kill counts only if its killing scenario, run ALONE by exact id (`run.mjs --scenario-id`), fails by an assertion on the same check label 2 of 2 times against the mutant and passes 2 of 2 times unmutated. Otherwise it is reported `unconfirmed`, `order-dependent` (both mutated runs pass alone while unmutated is green) or `unmutated-red`, never as killed or silently as survived. `--confirm=on` is the default; `--confirm=off` prints a banner on the first and last lines and the tally says FIRST-PASS ONLY.

## Sample

- Draw: `node judge/mutants/sample-curated.mjs --seed 17 --n 60` over the 1,273 candidate curated mutants (1,291 in the corpus, less controls, no-ops, platform- or git-gated ones). Strata are the dist directory of the file each mutant edits (20 strata); the draw goes round-robin across strata (3 each), each stratum shuffled by a seeded PRNG. So this is an equal-allocation stratified sample, not a proportional one.
- First pass run FRESH, then confirmed, in one invocation per chunk, serially (one lane), on Windows, all against one frozen judge: commit `9d195ffc` (clean tree at start, `git status` empty; recorded per row as `judgeSha`/`judgeDirty`). Only `judge/` was pinned in those rows: the daemon dist (untracked) is not recorded for this sample, though `packages/` had no uncommitted change. Reports written by the runners from now on also record `packagesDirty` and `distBuiltAt`. Free memory was above 2.5 GB before every chunk.
- Record: `curated-regrade-report.json` (per mutant: first-pass class, killing scenario, check label, confirmation status, the four runs).

## Result

| | count |
|---|---|
| sampled | 60 |
| first pass killed now | 60 (0 mutants stopped being first-pass kills against the current judge) |
| confirmed (rule 3) | 60 |
| unconfirmed / order-dependent / unmutated-red | 0 / 0 / 0 |

60 of the 60 drawn mutants hold. The exact (Clopper-Pearson) 95% interval for the hold rate OF THOSE 60 DRAWS, treated as a simple random sample, is 94.0% to 100%. It is NOT an interval for the corpus: the draw is equal-allocation (3 per stratum) over very unequal strata, and the four largest (mcp 256, sessions 239, gateway 180, root 167 candidates) are 66% of the candidates but only 12 of the 60 draws. Those large strata carry most of the uncertainty about the corpus; a false-kill rate confined to one of them (say 30% in mcp) would still pass its 3 draws about a third of the time. No stratum-weighted bound is given.

What it does not cover: any population rate; kills outside the sample (the full corpus is about 1,200 kills x 2 mutated solo runs plus 2 unmutated runs per distinct killing scenario, an estimated 7 to 8 hours serial); Linux/WSL (no scenario changed, so the sample was run on Windows only); and a genuine run-order-dependent kill, which alone-confirmation reports as `order-dependent`, none of which turned up here. The curated mutants were each written to be killed by a named scenario, which is unlike the independent set where 5 of 52 first-pass kills were false, so a clean curated sample does not transfer to the independent rate.

## Earlier independent-set confirmations

The 11c92157 confirmations (`independent-confirmations.json`) ran the killing scenario through the substring `--scenarios` filter, so a short id also ran every scenario whose id contains it. One mutant (i24, `contract-tools-list-platform`) therefore ran a superset (`contract-tools-list-platform-dev` as well). New confirmations use `--scenario-id`. All 126 rows now in `independent-confirmations.json` predate it (76 from 11c92157 and 50 added by the survivor-kill commits 6166261d and b2f88cb2), so every one ran through the substring filter; only i24's superset was identified, the rest were not checked for one. They were not re-run. After merging `rust-port`, `independent-summary.mjs` derives 31 of 52 confirmed from them with the same `decide()` rule (59.6%; it was 18 before the survivor cards' rows). The curated corpus also grew to 1,363 mutants with that merge; the 60-mutant sample above was drawn from the 1,291-mutant corpus before it.
