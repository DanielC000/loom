# fs-git round 21 run logs (card 0676103d)

Round 21 reads the clear-time half of the temp-file name rule (TS test `merge-quarantine-008610d5-samehash-strict-tmp-name`, L165/L166, with the safety shape of (E) L150-L151) through the clear BY PATH on both tiers, so the two round 19 survivors m4075 and m4076 are killed. Rows: `b1-fsgit-round21.tsv`. Scenarios: `scenarios/b1-fsgit-r21-clear-by-path-tombstone.mjs`. m4075 and m4076 keep their ids; their filter in `mutants/fsgit-r19-mutants.mjs` now also names the round 21 scenarios (one comma-joined string, because the box runner splits a filter and a list broke it). The control is m5815.

## Why each one is killable (source cites in this worktree, merge-quarantine.ts)
A clear by path decides every job once, at :887, from the wrapper :9092-9094.
- **Active branch** (an existing registered repository): `clearMergeQuarantineByKey` pushes at :8301, with `nonFailureOk` computed at :8298 from the content keep AND the token-aware check; :887 then re-derives the token-aware check fresh. A writer-shaped same-token file is seen by the content keep, which shadows m4076 (this is why round 19 could not kill it). A SAFETY-named file is not seen by the content keep (:7424, `isTmpResidueFilename` without the safety flag) but is counted by the token-aware check (`isPhysicalLatchRecordName` :900-902). Under m4076 both the :8298 scan and the :887 scan go blind, so the token is recorded where unmutated TS withholds it.
- **Pending branch** (a missing repository): :9429 pushes with `!pendingAnyKept && !identityHasAnyPhysicalRecordOnDisk` (:918-943, the m4075 check, which counts every record of the identity regardless of token); :887 then re-derives only the TOKEN-aware check. With the same token, that second check backs the first up (round 19, so m4075 survived). A lingering file of the same repository holding ANOTHER token is invisible to the token-aware check and counted only by the identity-wide one, which isolates m4075.
- Read to their ends and found to add no further conjunct that withholds here (the tmp sweep :9432 can feed `deferred.writeFailed` at :9434, and :8315 on the active branch, before the decide at :9094, but no unlink fails on a plain clear: the lingering file is left, which the scenarios assert, and the kills show nothing else withheld): `decideDeferredTombstones` :880-892, the wrapper :9084-9096, the body :9141-9530 (the pending branch :9293-9439, the post-decision tmp sweep :9432 runs after the push), and `clearMergeQuarantineByRecordedPath` :9616-9663 (preClear stamp, then `tryClearMergeQuarantineByOwnIdentity(.., "broad")`).

## Tip and logs
- Scenario tip `e3c568eea55f` and later (the later commits change rows, mutant filters and logs only; no scenario or daemon file).
  - `windows/sc-1.txt`: the FIRST Windows run, at `e61cca354`. **Red by design of the investigation**: 1/2 green, the active scenario expected the strict case to lift. Observed (and source-explained): a writer-shaped same-token file is content-kept by the by-path clear, `latchKept:true`, `contentKeptRepoPaths:[x]`, `liftedRepoPaths:[]` (:9471 leaves a content-kept path out of the lifted set); the tombstone was withheld as predicted. The scenario was corrected to assert that answer (commit `9c694c9de`); the unmutated tombstone behaviour was never adjusted.
  - `windows/sc-2.txt`: at `072b0ac71`, the two new scenarios plus the consumers of the exported helpers in rounds 19 and 20 (filtered): 5/5 green, 92 checks. The node `run.mjs` selftests print first.
  - `linux/sc-1.txt`, `linux/sc-collect/`: judgebox, the two new scenarios, tip `e3c568eea55f`, 2/2 green, 37 checks.
- Mutants (rule-3 confirmed, killed by assertion, controls green):
  - `windows/mut-3.txt` at `072b0ac71`: m4075 and m4076 killed, control m5815 green. `windows/mut-1.txt` (tip `9c694c9de`, control not registered yet) and `windows/mut-2.txt` (tip `e3c568eea`, filters were lists) are superseded runs at earlier tips, kept as they were.
  - `linux/mut-collect/` (from `linux/mut-3.txt`) at `072b0ac71`: m4075 killed, m4076 killed, controls m00 and m5815 green. Only the top-level `.txt` files were kept (path-length bound). `linux/mut-1.txt` and `linux/mut-2.txt` are failed attempts (the selector matched no id; then the list filter), kept as they were; the two box folders they left are under `~/loom-judge/` and are removed by `--gc`.
- m4075 killed by `...-holds-another-token-pending-tier` (check `(strict-other)`); m4076 killed by `...-still-holds-it-active-tier` (check `(safety)`).
- `static-checks.txt`: check-row-notes, map-b1 --check, build-matrix --check, check-finds, check-label-length, b1-rounds-selftest, and the EOL guard (output to a scratch path), at the tip named in its first line.

## What it does not cover
- The tier is evidenced only by which mutant dies where; no product read names it. Latches and temp files are PLANTED.
- The round 19 and 20 scenarios were re-run only on Windows after their helpers gained `export`s and a default-preserving `lingeringToken`; not on the box.
- The partial clear by token (L145-L147, L151, L154) is not built; item 2 of the card is not built.
- m4075 and m5810 have shared one `find` since round 20 (a twin on two routes); both are killed, each by its own route's scenario. check-finds proves one match in the dist per mutant, not distinct finds across mutants.

## Disclosures
- `b1-fsgit-round21.tsv` was generated from round 20's row by a scratch script (string replacements plus the round 21 paragraph), then read back by check-row-notes; the script was removed afterwards in a command that chained `rm` with `ls` (a rule slip; it ran, nothing else was removed).
- A scratch exploration run of the active scenario (JUDGE_DEBUG) after the correction is not cited.

## Text-fix round (tip `be1878da0`)
Text and label changes only (no check's expectation changed) plus one filter: m5813 (round 20's control) now has a comma-joined string filter like m5815, because a box request with m5813 as its only non-m00 mutant threw in `ci/request.mjs` `controlFilter`.
- `windows/m5813-1.txt`: `run-mutants --only m5813`, control green, at `be1878da0`.
- `linux/m5813-1.txt`, `linux/m5813-collect/`: the same request on judgebox at `be1878da0` (it plans and runs; before the fix it threw): m5813 and m00 green.
- `windows/sc-3.txt`: the r19-unchanged, r20 (setup label reworded) and r21 clear scenarios filtered, 4/4 green, 79 checks.
- `static-checks.txt` was re-run at the tip named in its first line.
- A label in the r20 scenario's setup check was reworded twice (the second time to fit the 150-character cap), so the four clear scenarios were re-run at `148ad39329e0`: `windows/sc-4.txt` 4/4 green, 79 checks; `linux/sc-4.txt`, `linux/sc4-collect/` (judgebox) 4/4 green, 79 checks. `windows/sc-3.txt` ran before the second rewording and is superseded by `sc-4.txt`.
