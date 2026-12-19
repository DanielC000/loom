# Card 622f3886: the waits behind the exactly-once and absence reads

A judge wait whose timeout is not asserted, followed by a read, passes vacuously. Four sites were swept (card 0676103d round 35). Row notes are in `traceability/b1-sample.tsv`, `b1-db-round4.tsv`, `b1-db-round8.tsv` and `b1-fsgit-round33.tsv`.

## Per-site verdicts

1. `b1-orch.mjs`, the continuation exactly-once count: VULNERABLE, fixed. The swallowed `c.idle(succ).catch(() => {})` is now an asserted wait (idle, an empty queue read from `GET /api/sessions/:id/queue`, idle again) before the count.
2. `b1-fsgit-r33-boot-keep-work.mjs`, the second restart: NOT vulnerable on the TS reference, no edit. `retainedWorktreeRecords` is in memory and rebuilt from empty at the start of every boot reconcile (service.ts), so the retained half of the second wait is met only by the second reconcile's Pass B, after Pass A. The merge_done half is durable and already true. A wait that times out is not swallowed: the pinned read after it compares the retained list.
3. `b1-db-r4-firstrun.mjs`, the launches-nothing window: edited. The marker-set (first-run.ts:43), has-projects (:44) and agent-missing (:50) declines log nothing, so the window is stated: one `LAUNCH_WINDOW_MS` (5 s) shared by the absence reads and the launching scenarios' own waits (it was 3 s against 10 s). The suppressed decline does log (index.ts:2095, and it stamps the marker at first-run.ts:52), but no check reads a log.
4. `b1-db-r8-dies.mjs:68` and `:83`: NOT vulnerable on the TS reference, no edit. The exit handler sets the exited state and then runs `reconcileNeverStartedRecycleSuccessor` in one synchronous block (index.ts onExit), so no HTTP read sees an exited row before the reconcile ran.

## Box legs (judgebox, Linux)

- `pre-fix/` (tree of f7d1299b7: mutants only, old scenarios): m7161 killed, m7162 SURVIVED, controls green.
- `post-fix/` (tree of ecba82a43): m7161 and m7162 killed, rule-3 confirmed (mutated assertion x2, unmutated survived x2), m00 and m7163 green.
- `post-fix-scenarios/`: the three first-run scenarios, 3/3 green.

## Windows (GitHub runner, snapshot tips 767912e1e)

- `win-scn/` (run 49011705618, snapshot 2bcccf24975fc0d3f311aacec374f403474f1a16): 4/4 scenarios green, 22 checks.
- `gh-win/` (run 49011707055, snapshot 1ddc3cc91c9e95aa178702bcd4f22165f076de58): m7161 and m7162 killed rule-3 confirmed, 0 unmutated-red; controls m00 and m7163 green. Collected outside the repository because the paths were over 200 characters, then each file was copied byte for byte to a short path (cmp-identical to the collected original; SUMMARY.txt as collected). Mapping for each id in m00-control-identity, m7161-recycled-manager-continuation-is-queued-twice, m7162-first-run-launch-on-an-install-with-a-project-comes-late, m7163-control-judge-waits (the directory is the leading m<number>): `m<number>/result.txt` <- `judge-windows-<id>/windows-<id>.txt`; `m<number>/provenance.txt` <- `...-provenance.txt`; `m<number>/mutant-log.txt` <- `windows-<id>-logs/mutant-<id>.txt`. The `-report.json` and `-failure-*.txt` files were not copied.

## What this does and does not show

- m7161 is killed identically before and after the fix. It does NOT show that site 1's edit has an effect: a second copy that is queued at once is read even by the old code. The fix removes the silent pass when the idle wait times out, and no mutant here reaches that.
- A mutant that would show it (suggested, not built): hold a second copy in the successor's pending queue while its busy flag reads false, so the old `c.idle` returns before the copy is delivered and the new queue-empty wait catches it.
- Inherent residual: a direct timer write after the last idle read (the kickoff-guarantee submit, a rate-limit replay) cannot be excluded by an absence read.
- The 5 s window is calibrated on the project-free launching boots. The has-projects absence read (b1-db-r4-firstrun.mjs:47) follows a boot with more work between listen and the first-run step (vault versioners, deploy-staleness git, crash-orphan recovery, dist-importer sweeps), so m7162's kill is margin-sensitive on a slow host. It was killed on Linux and Windows this time.

## Rust obligation (also on card 1a3ce834)

When the Rust exit path ports `reconcileNeverStartedRecycleSuccessor`, "the row reads exited" and "recycle_failed filed and the link nulled" must be atomic, or `b1-db-r8-dies.mjs:68` and `:83` need a positive anchor.
