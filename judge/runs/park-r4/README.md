# Worker park, unpark, park_me and worker_resume: round 4 (card 49cfcb31)

Judge-only. Round 4 follows the whole-branch review of round 3 (pinned ce692cb2f). Round 3's logs (`../park-r3/`) and the earlier rounds' are unchanged; this folder adds to them, and the corrections below supersede the older README sentences they name.

## What changed

- Forward-merge of `rust-port` (merge commit 7f8269a43). `TRACEABILITY.md` was regenerated with `build-matrix.mjs` (never edited); `map-b1.mjs --check` reports `b1-tests.tsv` unchanged. Its scenario count line comes from the merged `coverage.json`; no full judge ran here, so the Lead's GitHub run is what refreshes it.
- `b1-park-r3-reach.mjs`
  - KB (wake filed inside a stop window) also asserts the dropped wake's `detail.reason` matches `/administratively retired/` (TS `worker-park-and-resume.mjs:199-201`). KB had never killed a mutant: m4903's filter is [TG, KB] and TG is the killer. New **m4931** (filter KB alone) rewrites the refusal's reason text while it still refuses; killed by the new reason check. m4903's filter is unchanged: m4903 is killed by TG, m4931 by KB.
  - K10 asserts, in one check, that the pause scope list names the manager alone AND exactly one anchor wake has fired (round 5: the scope list alone could not fail on the anchor ordering its label claimed), so the switch to leg two happened before anchor two. New **m4932** (`isPaused(s.parentSessionId)` becomes `isPaused("global")`) is killed by the "under the manager's own pause ... deferred too" check (the scope-list check is not its killer).
  - **K5b mapped, PLANTED**: scenario `a-parked-worker-whose-engine-transcript-is-gone-...` deletes the parked worker's engine transcript (no product route does), a human resume then fails with "no longer resumable" and marks the row dead, and the spawn on the task is accepted where, before, it was refused as parked. New **m4933** (the `resumability != 'dead'` filter dropped from the parked-holder query) is killed by that spawn check. First attempt waited for the liveness sweep to mark the row dead and never saw it in 60 s (`scen-k5b-red/`, kept, red); the failed human resume is the route that works.
  - The K5 scenario lost its unused twin worker and the vacuous `twin.id === p.id` compare.
- `b1-park-r2-boot.mjs`: before `crashAndRestart` the second worker's wake is checked to be still 5 s ahead and to exist as one wake row.
- `b1-park-r3-crash.mjs`: the wait matches the exact marker `[loom:crash-recovered]`.
- **m4927** now removes the manager notice (the `enqueueDurableNudge` call becomes `void (...)`, so no notice is sent) instead of renaming its tag; killed by the "drop notice reached the manager" check. Its first run (`mut2/`) failed with `0 match(es)`: the compiled call is on ONE line, the find had assumed a line break.
- `gaps-round4.tsv`: m4910 mutants cell and cite fixed; rows for m5000, m5001, K5b (mapped), K2b and K11a (reachability reasons).

## K11a: not mapped, with the reason (K2b: see the round 5 note below)

The K11a reason is in the scenario header of `b1-park-r3-reach.mjs`, in `gaps-round4.tsv` and here (citing the reference copy in `packages/daemon/src/sessions/service.ts` and `db.ts`).

- **K2b, round 4 text, SUPERSEDED by the round 5 note below (its "unreachable" claim was false)**: `recycleWorker` refuses a parked worker (`service.ts:17845`) and never marks the predecessor retired (`:17924`), so the successor clause of `isWorkerParked` (`db.ts:9837`; this README first said `:9836`, off by one) is the only thing ending such a park. A parked event plus a successor needs `worker_park` to land inside the predecessor's hard stop (`pty.stop` at `:17928` and the 100 ms `isAlive` poll to `:17931`). A hard stop kills the engine, so no engine-side hold widens that window; hitting it would be a time band. Rust unit test, card 60b192b7.
- **K11a** (a spawn or recycle in flight defers the park wake): `inFlightSpawnTaskIds` holds only a spawn the claim predicate admitted (`:3500-3512`: no live and no parked holder on the task); a resume of a stopped worker is refused while it is set (`:3528`), and a park needs a live worker (`:12670`), so a parked worker and a spawn in flight on one task never coexist; a recycle of a parked worker is refused first (`:17845`). Rust unit test, card 60b192b7.
- These reasons were established by reading the reference code; no run tried them. The statement in `../park-r2/README.md` line 50 that K-checks are "mapped" is wrong for K5b (mapped only now), K2b and K11a (never mapped); this note supersedes it (K2b: mapped in round 5).

## Corrections to earlier README statements

- **m4863 (park-r3 README line 50, "cause not investigated")**: `park-r3/report-d1.json` records it. In the d1 leg the first mutated rule-3 run was class `assertion` but carried an error (timed out waiting for the session to go idle after its kickoff, `boots=1`, ~40 s after boot) and the second was class `boot-failure` ("daemon not ready after 60000ms"), so confirmation was `unconfirmed`; both unmutated runs survived. The Lead's note puts that leg's free RAM about 10 MB above the gate; this README did not re-derive that figure. d3 re-ran m4863 alone and confirmed it.
- **m4876 (park-r3 README line 52)**: m4876's edit (`GATE_RETURN` replaced by `;`) is byte-identical to m4872's, only the filter differs (MERGE versus GATE and MERGE). It is a duplicate edit, not a distinct mutant, and is retired from the kill count: the round 1 count "12 of 13 killed" for m4876-m4891 becomes **11 of 12 distinct edits killed** (m4876 removed from both sides of the count; the survivor is still m4888), and the m4872/m4876 pair counts ONE killed edit. The sentence that the m4876-m4893 scenarios were "not changed" is false: `f31ca62e1` and `41194f156` changed the round 1 park scenario files after the m4876-m4891 leg's tip `74a21322a`.
- **m4893**: re-run in `mut-m4893/` with control m4899, at `bb9baac0a` (no scenario file the leg runs changed after): killed by `worker-resume-at-a-full-cap-is-refused-...-two-concurrent-resumes-at-one-free-slot-admit-exactly-one`, rule 3 confirmed, control m4899 green.

## Evidence (all judgebox Linux, `gated-run --remote judgebox`)

| log | judge commit | what | result |
|---|---|---|---|
| `scen-gated.txt`, `scen/` | 2cc98e9e4 | KB, K10, boot, crash after the first round 4 edits | 4/4 green, 33 checks |
| `mut-gated.txt`, `mut/` | 2cc98e9e4 | m4931, m4932, controls m00 and m4949 | both killed, rule 3 confirmed, controls green |
| `scen-k5b-red-gated.txt`, `scen-k5b-red/` | bb9baac0a | the six edited scenarios, K5b first attempt | 5/6, K5b red (liveness sweep never marked the row dead); history, superseded |
| `mut-m4893-gated.txt`, `mut-m4893/` | bb9baac0a | m4893 with control m4899 | killed, rule 3 confirmed, control green |
| `scen2-gated.txt`, `scen2/` | a1af0654d | KB, K10, boot, crash, K5, K5b | 6/6 green, 44 checks |
| `mut2-gated.txt`, `mut2/` | a1af0654d | m4927, m4931, m4932, m4933, controls m00 and m4949 | m4931, m4932, m4933 killed, rule 3 confirmed; controls green; m4927 failed to apply (0 matches), re-run below; the gated run's EXIT is 2 for that reason |
| `mut-m4927-gated.txt`, `mut-m4927/` | dea996be9 | m4927 (fixed find), controls m00 and m4949 | killed, rule 3 confirmed, controls green |

Between `a1af0654d` and `dea996be9` only `judge/mutants/park-r2-mutants.mjs` (the m4927 find) changed, so the 6/6 scenario leg stands for `dea996be9`.

## Round 5 (fix-range review of round 4)

- **K2b is MAPPED, and the round 4 "not reachable" reason above is WITHDRAWN (it was false).** The reviewer's route runs in the opposite order to the one that reason considered: `worker_recycle` W into W2, `worker_stop` W2, a human `POST /api/sessions/W/resume` (`gateway/server.ts:7110` passes `allowSuperseded`, which skips the superseded refusal at `service.ts:5215`; the task claim at `:5279` passes because the stopped W2 is not live), then `worker_park` W, which has no successor check (`parkRefusal` `:12667-12682`). At W's exit `isWorkerParked` reads false through the successor clause (`db.ts:9837`; first written as `:9836`, off by one), so W is archived and its task released. The cites were checked in this worktree's reference copy and the route was run. New scenario `a-recycled-predecessor-resumed-by-a-human-and-then-parked-is-never-read-as-parked-and-its-task-is-released`; new mutant **m4934** (`return !this.hasSuccessor(workerSessionId);` becomes `return true;`, so W stays parked and the spawn is refused as PARKED) is killed by its first assertion, rule 3 confirmed, with control m4949 green.
- Two setup traps found on the way, both kept as red legs: a successor stopped straight after `successorOf` had not reached ready, so the daemon unlinked its `recycled_from` (the never-reached-ready branch, `service.ts:20965-20972`) and W read as parked (`r5-scen-red2/`); a stopped worker is archived, so the wait must anchor on the archive, not on a session row (`r5-scen-red1/`). The scenario now waits for the successor to be idle before stopping it.
- K10: the scope-list check also asserts exactly one anchor wake fired (MINOR-1). K5b: the "accepted" check also requires no `error` and a new `workerSessionId` (MINOR-2), and the scenario covers `POST /api/sessions/:id/resume` (NIT-1).
- The corrected count for round 1's m4876-m4891 leg is in the m4876 note above (NIT-2). The b69002d1 README has a later note that its m5000/m5001 rows landed in `gaps-round4.tsv`.

| log | judge commit | what | result |
|---|---|---|---|
| `r5-scen-red1-gated.txt`, `r5-scen-red1/` | 4fada8912 | K2b, K5b, K10 | K5b and K10 green, K2b red (timed out on the successor row), history |
| `r5-scen-red2-gated.txt`, `r5-scen-red2/` | 378772f34 | K2b | red: W read as parked, the successor link had been unlinked, history |
| `r5-scen-gated.txt`, `r5-scen/` | a46bfc103 | K2b | 1/1 green, 6 checks |
| `r5-mut-gated.txt`, `r5-mut/` | a46bfc103 | m4932, m4933, m4934, controls m00 and m4949 | all three killed, rule 3 confirmed; both controls green |

Dated note, 2026-12-06 (supersedes the sentence this paragraph first carried): the Linux pass for K5b, K10 and K2b is the m00 control in `r5-mut/` at a46bfc103 (3/3 scenarios green, 23 checks), not the `r5-scen-red1/` leg (which was red for K2b). The Windows legs below ran the four ids on 8604a58f5 and are green, so Windows is no longer owed; the ids were: scenarios `a-recycled-predecessor-resumed-by-a-human-and-then-parked-is-never-read-as-parked-and-its-task-is-released` (106 characters), `a-parked-worker-whose-engine-transcript-is-gone-is-dead-and-no-longer-holds-its-task-so-a-spawn-on-it-is-accepted` (113) `worker-park-wake-is-deferred-by-a-latched-global-pause-and-by-the-managers-own-pause-and-released-by-unpausing` (110) and the 126-character boot scenario `worker-boot-recovery-after-a-crash-resumes-a-cut-off-worker-but-leaves-a-parked-one-parked-and-its-timed-wake-still-resumes-it`; mutants m4932, m4933, m4934 with control m4949. m4931 and m4927 are unchanged and their Windows kills below stand. Results are in the "Round 5 Windows legs" table below.

### Round 5 Windows legs (GitHub runners, 2026-12-06)

Both runs built 8604a58f5 (sourceTree 2a7fc59c379f78e164e5c22428f9fd5467758f49) and were collected here with `collect.mjs --snapshot` from this worktree; the mutants run's folders are re-homed under `w5m/<id>/` (nested paths pass 200 characters), contents unchanged.

| log | run, snapshot | what | result |
|---|---|---|---|
| `w5s/` | 47584270218, 36844106d3a6f99e741f8ff6b9196fc2ae821129 | scenarios K2b, K5b, K10 and the 126-character boot scenario | 4/4 green, 33 checks, EXIT=0 |
| `w5m/` | 47584270025, 1ced14dd26dd95bfc46d4bffa095c69e0c02380b | m00 control, m4949 control, m4932, m4933, m4934 | controls green; each mutant `killed (rule-3 confirmed)` by assertion: m4932 by the K10 scenario, m4933 by the K5b scenario, m4934 by the K2b scenario |

## Windows legs (GitHub runners)

Both runs were built by the Lead from merge object 913d2cf7b325ec29d7a4b8caee930831f50d8cd4 (`rust-port` dcec65d60 plus this branch's 8c16b3680), source tree 065431813811107671ccc544fe4c252adbccc235, and collected here with `collect.mjs --snapshot` against this branch's registry. The mutants run's folders were re-homed from the collector's nested layout to `gw/<id>/` (the nested paths pass 200 characters); file names and contents are unchanged.

| log | run | what | result |
|---|---|---|---|
| `ws/` (`windows-scenarios.txt`) | 47573116712, snapshot 6caf05750c92829b808e005658519a97de60b2ff | five of the six round 4 scenarios, target ts, windows | 5/5 green, 34 checks, EXIT=0 |
| `gw/` (`SUMMARY.txt`, one folder per job) | 47573116402, snapshot a4ae1bb69777c3dafff412f406e8ec07e655e3fc | controls m00 and m4949 and mutants m4927, m4931, m4932, m4933 | m00 and m4949: control green. Each mutant's job log reads `killed (rule-3 confirmed) by <scenario>: x <check>` with `1/1 mutants killed (rule-3 confirmed) [1 confirmed, 0 unconfirmed, 0 order-dependent, 0 unmutated-red]` |

The mutants' own `exit=1` is the killed scenario run; each job's `EXIT=0` is the runner. Kills, by assertion on Windows: m4927 by "the drop notice reached the manager" (`worker-park-wake-that-cannot-resume-...`); m4931 by "the dropped wake names the retirement as its reason" (`worker-wake-filed-inside-a-stop-window-...`, expected [true] got [false]); m4932 by "under the manager's own pause the due park wake is deferred too" (the K10 scenario); m4933 by "the spawn on the dead parked worker's task is no longer refused as parked" (the K5b scenario).

## Not covered

- **CLOSED, dated 2026-12-06:** the boot scenario's Windows gap below is closed by GitHub run 47584270218 (`w5s/`), which ran it at 8604a58f5 (the id cap in `request.mjs` is now 200 after card 5f1a38e8): 4/4 scenarios green, 33 checks. The "m4927, m4931, m4932 and m4933" bullet below now also covers m4934. The two bullets below are kept as written at the time.
- Windows gap, named (CLOSED, see above): `worker-boot-recovery-after-a-crash-resumes-a-cut-off-worker-but-leaves-a-parked-one-parked-and-its-timed-wake-still-resumes-it` (126 characters) did NOT run on Windows. `request.mjs` caps scenario ids at 120 characters in scenarios mode (card 5f1a38e8); the id is also the one the boot-wake-margin guard (MINOR-6) lives in. Its Linux leg is green (`scen2/`).
- m4927, m4931, m4932 and m4933 (and, since run 47584270025, m4934) are Windows-killed and Linux-killed; the Windows scenarios leg carries no mutant, so the Windows run of the boot scenario's changes is the only part with no Windows evidence.
- `coverage.json` and the matrix scenario count are not refreshed by a full judge.
- Rule breaks, disclosed: one `sed -i` on the header of `park-r2-mutants.mjs` (round 4 part 1), and one `sed -i` run against `/dev/null` as a no-op typo in this part (it changed no file). In the Windows-collection step a `cp -r "$d"/.` ran with `$d` empty (a Windows-style scratch path used in an unquoted bash glob), so it copied the Git Bash filesystem root into the untracked `judge/runs/park-r4/gw/m00`; I stopped it at about 388 MB, removed that directory (only `.lnk` stubs for `/dev` entries resisted `rm`; removed with PowerShell), and redid the copy with a POSIX path. Nothing of it was staged or committed, and no other path was written.
