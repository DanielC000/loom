# Round 25 predictions (card 0676103d), written BEFORE the first run of judge/scenarios/b1-fsgit-r25-claimants.mjs

Source read: merge-quarantine.ts (reference copy) :9350-9548 (ByRecordedPath pending branch), :7596-7632, :4383-4433, :10313-10398, :8610-8727, :8355-8365 and gateway/server.ts :3844-3866 (the list route).

## Scenario run 1 (all 16 new scenarios, observation)
1. Boot: every missing folder is listed ONCE as [placeholder true, registered true] (the list route lists one entry per repoPath, whatever the number of torn files); Y and Z are not listed.
2. The latch directory after boot holds exactly the planted files, each still "{".
3. Clear of the LAST folder, by path or by project: ok true, latchKept true, referencingRepoPaths = the other folders in REGISTRATION order (w1, w2), liftedRepoPaths = [last], reason = the whole MAY RE-DIVERT text with n = number of others (4390). The two-file shapes give the same text: the file name is not in it.
4. After the clear every planted file is still on disk, unchanged (c4f0d786: a sibling's sourceFile names each one); the other folders are listed and the cleared one is not.
5. After a restart every folder is listed again and the files are unchanged.
If any of these differs the difference is reported as a PREDICTION MISMATCH, the scenario is not adjusted to the answer.

## Mutants (one id per mutation; grant ids only)
- m5821: `sharedCorruptPendingRefsAmong` adds only the first ref. x2 cases PASS (one ref); the x3 cases FAIL the whole-reason check (the mixed text 4432 replaces 4390). Needs rule-3 at a clean tip.
- m5975: `latchBasenameStillOnDisk` always false. The shared mark never fires, so the reason becomes "will NOT itself re-divert" and every new reason check fails; the r22 family m5972/m5973 already kills it, so unless a new check kills it ALONE (the tmp, safety-tmp or two-file shape, or by-project) the row records overlap.
- m5976 (AMENDED before any mutant run; the first wording named the wrong function): `sweepOwnLatchFileUnlessOwnedElsewhere` stops keeping a file named `*.tmp-*` that a sibling's sourceFile owns (:7627). Killed in EVERY shape with a residue (tmp, safety-tmp, json+tmp, json+safety-tmp; by path and by project, x2 and x3: the file set and the sibling listing change), survives only in the json shape. It is therefore NOT two-file-specific; the existing r23 scenarios kill it too, so the row records overlap for the single-file shapes and the new pin is the two-file shapes.
- m5977: Reporting's latchKept branch drops `referencingRepoPaths`. Killed in the by-project scenarios only.
- m5978: ByRecordedPath's answer lists only the LAST of the kept siblings as lifted in addition to the cleared folder. Killed in the x3 by-path scenarios only.
- m6054 is the control identity of the round (unchanged daemon), green everywhere.

## Item 2 prediction (written before the resolvable-route run; ONE plant try)
Exact return: merge-quarantine.ts :8355-8365 (`clearMergeQuarantineByKey` returns latchKept + referencingRepoPaths and has no `reason` field, ClearByKeyResult :7877), reached through :8707 for a resolvable folder with no foreign fresh key; Reporting then takes :10379-10391 and builds the reason at :10383.
Plant (PLANTED): resolvable repo A holding a torn `{` file at its own key, A/a and A/b registered and removed while the daemon is down, then POST /clear {projectId: A}.
Predicted answer: ok true, latchKept true, referencingRepoPaths [A/a, A/b], liftedRepoPaths [A], reason = the MAY RE-DIVERT text with n = 2 naming both folders (the fan-out pending entries carry sharedCorruptLatch and the file stays on disk, so sharedCorruptPendingRefsAmong marks both). After the clear: file kept, both folders listed once, A not listed.
If the answer differs this is recorded as a mismatch and, if :10383 is not reached, as "after a try"; m5979 and m5980 stay unused unless :10383 is reached.

## Result of the item 2 try (windows/obs-2-resolvable-try.txt): PREDICTION MISMATCH, :10383 NOT reached
Boot listed ONLY A (one placeholder entry, reason "boot found a CORRUPT/unparsable quarantine latch (<id>.json) matching this repo's hash — fail-closed ..."); the two missing folders were NOT listed (A's armed entry covers them, there is no pending claimant). The clear by project answered a plain success: ok true, wasQuarantined true, liftedRepoPaths [A], no latchKept, no reason; the file was deleted. So the resolvable ByKey path returned no kept referencer and :10383 was not taken. No scenario remains for this plant (the file was rewritten without it); the log is kept. Recorded as "after a try" in gaps-round4.tsv; m5979 and m5980 stay UNUSED.

## Result of observation run 1 (windows/obs-1.txt, committed unedited): PREDICTION MISMATCH on item 1 for the two-file shapes only
- 8 of 16 green: every single-file scenario (json, tmp, safety-tmp x3 by path; json x3, tmp x2, tmp x3, safety-tmp x2, safety-tmp x3 by project). Items 3, 4 and 5 (the answer, the whole liftedRepoPaths, the whole MAY RE-DIVERT reason, the files kept, the return after a restart) held in ALL 16: the only red checks of the 8 reds are the list-count checks.
- Item 1 was WRONG for json+tmp and json+safety-tmp: each missing folder is listed TWICE (one entry per torn file), before the clear, for the folders still referencing the files afterwards, and after a restart. My prediction (one entry per folder) ignored that the list route maps every active entry (gateway/server.ts:3850) and that the TS test itself says each claimant "carries one pending entry per file". The source says so; the observation matched the source, not my guess.
- The scenario's expectation for the two-file shapes was corrected to one entry per torn file (`t.files.length`), a correction made after seeing the answer and recorded here as such; the single-file expectation is unchanged (one entry) and was never in doubt.

## Fix round predictions (written BEFORE the fix-round mutant runs; the lead's RPR 48bfb50b is the reason for them)
- m6138 (the by-project answer lists the second and later kept claimants as lifted; the by-project twin of m5978, gateway/server.js `/clear` route): predicted KILLED by the 5 by-project 3-claimant scenarios on the existing whole-liftedRepoPaths check (`(clear last alone) the whole liftedRepoPaths is the cleared folder alone`); the 4 by-project 2-claimant scenarios (the json x2 scenario of round 24 is not in the filter) stay green because one kept claimant gives slice(1) = [].
- m6140 (the SAME mutation as m5976, run against the round 23 and round 24 temp and safety-temp scenarios, to answer which of them already kill it): predicted KILLED by all 4 (round 23 tmp, round 23 safety-tmp, round 24 by-path tmp, round 24 by-path safety-tmp), because they read the kept files and the sibling listing after the clear. If any survives, the row says so and "round 23 already killed" is reworded.
- m6139 (a restart-only killer for TS L99 at json x3): NOT BUILT. A mutation seen only by the restart check has to change what the clear persists, and the one durable thing the by-path clear writes for a kept-claimant identity is the cleared-token echo (tombstoneIfNotSurviving); tokens of boot placeholders are minted at random on every boot, so an echo widened to the siblings cannot match a placeholder after a restart (an equivalent mutation by reading, not proven by a run). A fan-out mutation (only the first two claimants are diverted) is killed at the BOOT check, so it kills before the restart check and is not a restart killer. m6139, m6141 stay unused.

## Fix round results (windows/mut-clean, clean tip ddeabfd27)
- m6138: 5 of 9 red, as predicted.
- m6140: PREDICTION MISMATCH in part. 2 of 4 red: the round 23 tmp and safety-tmp scenarios kill it; the round 24 by-path tmp and safety-tmp scenarios (`...-reports-only-the-cleared-folder-as-lifted`) stay green, because they read the answer's liftedRepoPaths, not the kept files after the clear. The wording "round 23 already killed" holds for round 23 only; the round 25 row says so.
