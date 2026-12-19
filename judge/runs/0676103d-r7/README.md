# fs-git B1 round 7 run records (card 0676103d)

Rows: `traceability/b1-fsgit-round7.tsv` (5 rows, all pinned in part). Scenarios: `scenarios/b1-fsgit-r7-quarantine-*.mjs` (13 scenarios on the shared helpers of `lib/quarantine-plant.mjs`, which round 6's `b1-fsgit-r6-quarantine-boot.mjs` now imports too, so its six scenarios were re-run). Mutants `mutants/fsgit-r7-mutants.mjs`: m2970-m2993 (24). Free in the assigned range: m2994-m2999 (m2998 and m2999 were only unregistered throwaways of a reviewer). Open survivors of this round: none; no mutant was dropped.

The Windows free memory (raw KB) each run waited for (a loop until it was at least 2621440) is the first line of every Windows record (`mem=`), and for the WSL runs it is in the `.mem` file beside the record.

## Final tip 3bc6d5ca (all of these are clean-tree runs of that committed tip)

- Windows leg (`win/`): `a1` the 19 scenarios of `--filter merge-quarantine-boot-,merge-quarantine-clear-of-a-missing` (the six round 6 scenarios and the thirteen round 7 ones), 19 of 19 green, 165 checks. `wm1` m2970-m2981 and `wm2` m2982-m2993 and m2621 (m2621 was re-run here for the round 6 README item below): 25 of 25 killed by assertion and rule-3 confirmed (mutated red 2 of 2 on the killing check, unmutated green 2 of 2). Every mutant report says judgeSha 3bc6d5ca, judgeDirty false, packagesDirty false.
- Linux leg (`wsl/`, Ubuntu-22.04, git 2.34.1): a FRESH `git archive` of 3bc6d5ca (`git -c core.autocrlf=false -c core.eol=lf archive`) extracted into a new private directory, `git init` with `core.eol=lf` and `core.autocrlf=false`, committed once with `git add -f .` (clone commit 981b68a, which is the judgeSha of the WSL mutant reports, judgeDirty false), `pnpm install --frozen-lockfile` and `pnpm build`, run through script files with `wsl -d Ubuntu-22.04 -- bash -l <script>`. `ws1` the same 19 scenarios, 19 of 19 green, 165 checks, 0 skipped (none of the round 7 scenarios needs git 2.38). `wm1` and `wm2` the same 25 mutants, 25 of 25 killed by assertion and rule-3 confirmed on this leg too.
- Whole-tree equivalence of the clone and the tip: the SHA-256 of every tracked file with carriage returns removed was computed on both sides (the tip through `git ls-tree -r` and `git cat-file blob`, the clone through `git ls-files` and the files on disk), 8572 of 8572 paths equal, none missing, and the two sorted lists are identical (SHA-256 of each list `ef74df30fc058388ea2880d66dc747300502f9ab7a8b8445c9eb7ddf31632354`). The lists themselves are not kept in the repository.

## Earlier tip 7bf8e043 (`earlier/`, kept as history, not a final record)

The first complete pass, before the label fix: `a1` the whole merge-quarantine family (`--filter merge-quarantine-`, 32 of 32 green, 299 checks), `wm1` m2970-m2973 4 of 4, `wm2` m2974-m2983 10 of 10, and `wm3` m2984-m2993 8 of 10 confirmed. m2988 and m2993 were killed by assertion at first pass but UNCONFIRMED: the rule-3 comparison matches the killing check by its label, the run records keep only the first 200 characters of a label, and the labels of the two killing checks were longer than that, so the stored label never equalled the full one. The labels were shortened in 3bc6d5ca (a labels-only change) and every scenario and mutant was re-run on that tip; the final records above are the ones that count.

## What these runs do not cover

- Windows and Linux were both run, but only these scenarios and mutants: the full judge was not run (the gate does that at merge time).
- The scenarios plant latch files and read the daemon's answers over the list and clear routes and the latch directory; the in-memory maps, the boot function's return value, the test-only identity invariant and the daemon's console lines are not read (each row note says which TS lines that leaves unpinned).

## Round 6 README items done here

The four accuracy items of the round 6 README (`runs/fsgit-r6/README.md`) are fixed in place: the first line is scoped to the first-round runs and names the tip of each fix-round record as the re-review determined it, with `win/a2` left undetermined; the WSL fix-round equivalence proof is recorded from the re-review (not re-run); the m2617 bullet says full-phrase match, with the regex deliberately unanchored; and the m2621 bullet is reworded after the untruncated failing value was read from `win/wm2` of this round: under the mutant the item's `id` stays the id of the filed key and `ids` gains a second, degraded key, so the latch is armed at the degraded key too and not instead.
