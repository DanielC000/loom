# fs-git round 14 run logs (card 19514bdb)

Round 14 maps `db-backup` and the `latest-event-seq-map` staleness pair, records `default-harness-config` as `not yet`, and fixes the round 13 review findings (the adopt and session-copy scenarios). Scenarios: `scenarios/b1-fsgit-r14-db-backup.mjs` (3), `scenarios/b1-fsgit-r14-reconcile-live-map.mjs` (2), and in the round 13 files `skill-adopt-writes-the-resolved-text-and-advances-a-pristine-reference-file-and-a-second-adopt-answers-409` and `skills-a-session-gets-its-own-copy-of-each-skill-so-removing-the-working-directory-copies-leaves-the-store-whole`. Mutants m4233 to m4250 are in `mutants/fsgit-r14-mutants.mjs` (kills m4233 to m4242, m4244, m4245, m4248, m4249; controls m4243, m4246, m4247, m4250).

## Scenario runs (Linux, judgebox, collected with `--tree`)

- `linux-sc1`: the three db-backup scenarios at e9c3db2e3, 3/3 green, 18 checks.
- `linux-sc2`: the round 13 reference, reset, conditional, adopt and session-copy scenarios and the two reconcile scenarios at 530b024d5. 6 of 7 green: the adopt, session-copy, reference-ff, reset, conditional and `db-reconcile-b` scenarios pass, and `db-reconcile-a` is RED (no merge_done within 60 s). That was the scenario's own fault: a boot does not finish a landing for a resumable worker, because the boot protects the worktree of every session it is about to resume (`protectedSessionIds`, `sessions/service.ts` Pass A). Fixed by planting both rows as not resumable (no engine session id, resumability unknown), as the TS test does.
- `linux-sc7`: both reconcile scenarios at 51838e62e (the fix above), 2/2 green. A one-row diagnostic scenario in the same run was red and has been removed (with its diagnostic print); the tip 7107b0935 differs from 51838e62e only by that removal.

Three further box runs of `db-reconcile-a` (at faa7e520d, 02be98774 and f3570cb11) were the development iterations that found the cause above (a second boot added, then a print of what the boot left, then the one-row control); each was red for it and their logs are not kept.

## Mutant evidence

All 14 real mutants of this round (m4233 to m4242, m4244, m4245, m4248, m4249) are killed with rule 3 confirmed on both Linux and Windows, and the four controls (m4243, m4246, m4247, m4250) are green on both. The evidence is two GitHub-runner runs, below. Two attempts to run the mutants on judgebox through this host were stopped by Claude Code for host memory pressure and are ABORTED; they are cited nowhere. A first GitHub-runner run (47036616431, snapshot of 7107b0935, Linux and Windows) was a diagnostic only, its whole-judge control having been cancelled, and it found two problems that this tip fixes:

- m4248 and m4249 survived on both systems. The cause was in the scenarios: the planted rows carried the original's worktree path, so the boot skipped them as a stale generation of that path and the boot's merge_done lookup was never what decided. The rows now carry a null worktree path (a cwd only, as the TS test's rows do), so the lookup is the only thing keeping the second row from finishing the landing again; the second scenario's rows also have a cwd that does not exist, and the row it asserts is the one visited first.
- m4248 still survived in run #2 (47044706535) on both systems while m4249 was killed. Cause, found by running the scenario against the mutated daemon with a print at each skip in the boot's pass A: the scenario read the two rows' merge_done as soon as the first row's filed, but the boot visits the second row about a second later in the same pass, so the check ran before the second row had been through the lookup at all. The scenario now also plants a third, oldest-active row with its own landed squash, visited last, and waits for that row's merge_done and the first row's before it counts, so the wait is anchored on the pass having been through the second row. Local proof on Windows (raw free memory 2850552 KB): `run-mutants --only m4248,m4250` killed m4248 with rule 3 confirmed (`(Pass A) exactly one merge_done ...` failed) and m4250 green.
- Most db-backup mutants were "not killed (crash or error only)": a wait that timed out, a read of a missing file or table, a daemon that did not start. The waits are now bounded and followed by a labelled check of what was observed, the snapshot reads return "unreadable" instead of throwing, and a daemon that cannot start is a failed check.

### GitHub-runner runs that count

Card 30858f4f shortened every `gh-mutants/` and `gh-mutants-r3/` directory and file name of m4233 to m4250 to the mutant id (`judge-<os>-m42xx/<os>-m42xx…`), because the slugged paths ran to 293 characters and broke checkout on a Windows runner. The slug of each mutant is in `judge/mutants/fsgit-r14-mutants.mjs`. 160 pure renames, every one at 100% similarity (`git diff -M100%`), and the sorted git blob ids of the 178 files under both directories are identical before and after, so the content is byte-identical.

- Run #2 (47044706535, snapshot of 0b85ec08f, `gh-mutants/`): 13 of the 14 real mutants killed with rule 3 on both OSes (m4233 to m4242, m4244, m4245, m4249), controls m4243, m4246, m4247 and m4250 green on both OSes. m4248 SURVIVED on both (the cause is the third bullet above). Run #2 also built the 1574 s (Windows) and 8883 s (Linux) whole-judge control; see below.
- Run #3 (47062116814, snapshot of 0de7fb23b, `gh-mutants-r3/`): m4248 KILLED with rule 3 on both OSes and control m4250 green on both. Locally on Windows the same pair gave the same verdicts before the push.
- Runs 47036616431 (diagnostic, see above) and the two aborted box attempts are not cited as evidence.

### Whole-judge control `m00-control-identity`: red in both runs, outside round 14

Each of the four whole-judge controls (run #2 and run #3, Linux and Windows) is red with exactly ONE scenario failing, read in the logs; none contains the 3221225477 crash code. They are the Lead's read of mainline reds on the GitHub runners, not proven here, and none is a round 14 scenario or touches a mutant of this round:

- run #2 Windows: `db-binding-a-project-pins-its-repo-and-deleting-it-retires-the-pin` (163/164).
- run #2 Linux: `pty-message-queued-during-a-human-draft-waits-for-the-engine-to-confirm-the-humans-turn-and-a-ctrl-c-or-backspace-clear-does-not-hold-it` (648/649).
- run #3 Windows: `db-binding-a-project-pins-its-repo-and-deleting-it-retires-the-pin` again (164/165).
- run #3 Linux: `ws-companion-new-and-reset-archive-the-conversation-across-channels-clear-the-engine-and-ack-after-a-cleared-frame-while-an-unknown-co...` (762/763).

They are named gaps, not fixed here.

## Windows

Windows evidence is the GitHub runs above (each killed mutant's scenario is run alone twice mutated and twice unmutated, rule 3). On this host only m4248 and m4250 were run locally, after the memory gate was met (raw free memory 2850552 KB): m4248 killed with rule 3, m4250 green; the same scenario passes unmutated.

## Named gaps

- The box whole-judge control `m00-control-identity` has two reds that are not this round's (`db-a-wake-that-fires-while-its-session-is-busy-is-stored-and-delivered-at-the-turn-end` is green alone, `mcp-gate-status-redacts-another-projects-settled-op` is red on the box at the parent too: see `../fsgit-r13/README.md`).
- A mutant making a removal reach the skill store is not built: the removal is the judge's own call, not a daemon path.
- The `db-backup` scenario pins the TS quirk that the boot snapshot ignores the platform override (so `enabled: false` still takes the boot snapshot); a port may deliberately change it, and then this row is revisited.

## Final scenario run

`linux-final-sc`: the three db-backup and two reconcile scenarios at the tip d105af7ef (unmutated), 5/5 green, 29 checks, collected with `--tree`. This is the scenario evidence for the fixes above; the mutant evidence is the GitHub runs above.
