# MCP B1 round 11 runs (card 58719103)

Rows (5, `b1-mcp-round11.tsv`; 4 pinned in part or pinned as noted in the file): mcp-full-ids-and-explicit-empties (pinned in part), question-recycle-survival (pinned in part), question-filed-by-session-id-survives-recycle (pinned in part), user-audit-read-spill (pinned), enqueue-delivery-reason (pinned). One earlier row extended: worker-list-dangling (round 6) gains the recycle-lineage and cross-lineage sites L348, L350, L353 through `b1-mcp-r11-dangling-lineage.mjs`. Four rows of other families had a check move to `stdin-raw` and their notes say so: wake-poll-durable-route and queued-message-liveflip-redrive (b1-db-round5.tsv), wake-auto-cancel-on-queued-result (b1-db-round8.tsv), recycle-purges-stale-context-nudge (b1-pty-round6.tsv).

Mutants (27, `mutants/mcp-r11-mutants.mjs`): m3094 (re-run), m3095-m3099 (sweep and the item-4 refusal record), m3100-m3104 (explicit empties), m3105-m3107 (question recycle), m3108-m3109 and m3196-m3199 (user-audit spill), m3200-m3204 (enqueue reason), m3205-m3206 (dangling lineage). Ids used are inside the round's allotted ranges m3095-m3109 and m3196-m3215 (m3094 is round 10's).

## Round 10 README fixes (items 1, 2)

- `runs/58719103-r10/README.md` line 3 now scopes "no scenario, mutant or daemon file changed" to the first batch's evidence and points at its Review fix round for what changed after d739161e; line 22 now says no mutant was made for the item-1 check in the first batch and that the review fix round added m3094 for it.
- `b1-mcp-r8-delivery.mjs`: the busy-manager ordering check now finds the `stdin-raw` chunk where the report marker's first bytes (`TO T`) arrive, not the chunk that completes the marker, and requires it after `sleep-end`. m3094 is its mutant (re-run, results below).

## The `prompt`-time sweep (item 3)

`judge/fixtures/fake-claude.mjs` logs `prompt` inside its serialized turn chain, at the START of a turn, while `stdin-raw` is logged synchronously when bytes arrive. So a check that reads `prompt` is blind to bytes written into the engine while it is mid-turn (asleep) or dead. Read by scenario, not by filename grep: every scenario that holds the engine in `FAKE:SLEEP`/`FAKE:IGNORE_INT`, kills it, or orders prompts against `sleep-end`, plus the helper libs (`lib/drain.mjs`, `lib/idle.mjs`).

Rule applied. A `prompt` read is SOUND when (a) it only waits for a delivery to happen (a positive wait), (b) it compares the order of prompts with each other (the chain keeps arrival order), or (c) an absence is read after a LATER prompt in the same chain has been seen (anything written earlier has been logged before it). It is BLIND when it asserts absence or "not yet" while the engine is still mid-turn, or after the engine was killed mid-turn.

Blind sites, moved to `stdin-raw` (new helpers `rawInputOf` and `rawArrivalIndex` in `lib/engine-events.mjs`), each with a mid-turn-write mutant:

| site | was | now | mutant |
|---|---|---|---|
| `b1-db-r8-wakes.mjs` "the notice is held ... while the worker sleeps" | gate-done notice absent from `promptsOf` while the worker sleeps | once delivered, the notice's first bytes arrive in the worker's terminal after `sleep-end` | m3095 |
| `b1-db-r5-queued.mjs` "it is still undelivered while the turn runs" | wake text count 0 in `promptsOf` while the manager sleeps | once delivered, the wake's first bytes arrive after `sleep-end` | m3096 |
| `b1-db-r5-queued.mjs` "while the manager is stopped the report is neither delivered ..." | report count 0 in `promptsOf` after a hard stop of a sleeping manager (its engine died mid-turn) | the stopped engine's whole `stdin-raw` input lacks the report, its sleep command being the control | m3097 |
| `b1-pty-r6-recycle.mjs` last check, the retired manager | report absent from `promptsOf` read once the sleeping engine had exited; was labelled "not a mutant-killed check" | the retired engine's whole `stdin-raw` input lacks the report, its sleep command being the control | m3098 |

Why the first two read an ORDER and not an absence. A first version read "no byte of it in the terminal" right after the held event, and m3095 was UNCONFIRMED by rule 3 (killed in one mutated run, surviving in the other: `windows-mutants-new/mutant-report.json`). The mutant's write reaches the engine's stdin a few milliseconds after the daemon makes it, so a negative read made at once can run before the bytes arrive. An absence read needs an anchor, and the engine's own `sleep-end` is one: bytes written into the turn are logged before it, the legitimate delivery after it. The two dead-engine reads (m3097, m3098) are made after the engine has gone, long after any arrival.

Sites read and left on `prompt` (turn start is what they mean), with the reason:

Read, one by one (29 scenario files with any `FAKE:SLEEP`, `FAKE:IGNORE_INT`, `sleep-*` read or engine kill, plus the `HOLD_CONFIRM`/`FLOOD` users and every scenario reading an `ev === "prompt"` event, plus `lib/drain.mjs`, `lib/idle.mjs` and `lib/halted-recycle.mjs`):

- `b1-pty-r3-drain.mjs` "neither message ever reached the engine" (stop of a busy engine that ignores Ctrl-C): SOUND. The engine outlives the end of its turn and the read comes after the session left `live`; a line written mid-turn would have been logged as a `prompt` right after `sleep-end`, many seconds before the read. Its `prompt` waits ("engine armed", "the interrupted turn ended" read `sleep-end`) are positive waits. Not moved: a move would need a mutant of its own and the `prompt` read cannot pass for the write it is meant to catch. (A later round may still move it for strength.)
- `b1-mcp-r8-delivery.mjs` busy-manager ordering: was the item-2 defect (the completing chunk); fixed on `stdin-raw` (m3094).
- `b1-mcp-r8-delivery.mjs` parked-manager report then nudge: SOUND, the engine is idle, so the order of two prompts is the order of arrival.
- `b1-db-r5-busy.mjs`, `b1-db-r8-redrive.mjs`, `b1-db-r5-queued.mjs` (the resume and crash-redrive scenarios), `b1-db-r7-recycle.mjs` (successor reads), `b1-orch.mjs`, `b1-reach.mjs`, `b1-rest-r3-live.mjs`, `b1-mcp-r10-answer-nudge.mjs`, `b1-mcp-r10-end-me.mjs`, `b1-mcp-r5-worker-signals.mjs`: SOUND, each reads `prompt` as a positive wait or counts a delivery on a fresh or resumed idle engine after the delivery was awaited.
- `b1-mcp-r4-escalation.mjs` "none of the pulled messages ever reached the engine": SOUND by rule (c): read after the later `AFTER-PULL-MARKER` prompt, which follows anything written earlier in the chain.
- `b1-pty-r7-busy.mjs` absence of the second manager's worker notice and the idle sibling: SOUND by rule (c), read after a marker queued behind everything held.
- `lib/idle.mjs` (`drained`, `idleEdge`, `driveEdge`), `b1-idle-r1-nudges.mjs`, `b1-idle-r2-parks.mjs`, `b1-pty-r7-fyi.mjs`: SOUND. Held notices are read from the REST queue, not from `prompt`; what the manager received is read after a marker queued behind them (rule c); "neither copy started a turn" is read on an idle manager, where a write is logged at once.
- `lib/drain.mjs` `turnsAfter`, `b1-pty-r3-purge.mjs`, `b1-pty-r4-idle.mjs`, `b1-pty-r4-merge.mjs`, `session-queue-archive.mjs`: SOUND. Queues are read over REST; the turns are read after a `last` prompt arrived and the queue emptied (rule c); the order of two notes in different turns is a relative order.
- `b1-pty-r5-context.mjs`: SOUND. The turns after the sleep prompt are compared with each other, which the chain keeps in arrival order, and read after `afterQueued`.
- `orchestration.mjs` (coalescing, redirect flush): SOUND. "the superseded direction was never delivered" is read after the authoritative redirect's own prompt (rule c).
- `b1-mcp-r8-companion-rig.mjs` order of two `mcp-result` times: not an arrival time; it orders the engines' own results.
- `b1-pty-r1-resume.mjs`, `b1-pty-r5-modes.mjs`, `sessions.mjs`: positive waits and an exact list of prompts on an idle engine.
- `b1-pty-r6-fake.mjs`: drives its own fake engine child and already waits on `stdin-raw` chunks before reading `prompt`.
- `b1-mcp-r8-delivery.mjs` `HOLD_CONFIRM` scenario and `b1-mcp-r8-mismatch.mjs`: read worker rows and engine hook events, not `prompt` arrival.

Result: 4 BLIND sites (moved, with mutants m3095-m3098 above), 1 item-2 defect (fixed), every other site sound for the reason given.

## Item 4: the L122 durable-record equality (refusal-preview row)

m3099 makes a refused done report file a changed copy of the first queued message's durable record (`session_message_queued`, text plus a trailing space). The scenario's "(6) the durable records of the queued messages are as they were" check kills it: Windows `windows-mutants-new/` and WSL `wsl-mutants-new/`, rule-3 confirmed. The round 10 row note moves L122 from Not asserted to Asserted and lists m3099.

## Results

Scenarios (the 5 new ones, the dangling-lineage one, the 6 existing scenarios whose checks moved or whose helper imports changed, and the busy-manager scenario of r8-delivery):

- `windows-scenarios.txt`: 23/23 green, 177 checks (Windows, after the free-RAM loop), before the sleep-end change to the wakes/queued scenarios.
- `windows-scenarios-2.txt`: the 4 scenario files changed afterwards (dangling-lineage, wakes, queued, r8-delivery), 13/13 green, 88 checks.
- `wsl-scenarios.txt` (its first line, a `wsl.exe` host warning naming the Windows profile, was passed through `lib/scrub.mjs` `scrubHome` to drop the path; nothing else in it was touched): 24/24 green, 187 checks (WSL Ubuntu-22.04). Its tree is a `git archive` (core.eol=lf) of commit 82cb1286 in a fresh directory (`git add -f .`, `pnpm install --frozen-lockfile && pnpm build`, built 22:06). It is the committed tree of that commit, not a hash-compared one; later commits only add run logs and README text.

Mutants, every one killed by assertion with rule 3 confirmed on both platforms, 74 mutants (27 new + 47 existing of the swept families), no survivor:

- Windows `windows-mutants-new/`: 24 of the 25 first-batch mutants confirmed; m3095 UNCONFIRMED (see below).
- Windows `windows-mutants-new2/`: m3094, m3095, m3096, m3205, m3206, 5/5 confirmed, after the sleep-end change and for the dangling-lineage scenario.
- Windows existing mutants of the swept families (47: wakes m2298-m2301 and m2317; queued m1691-m1699, m2060-m2062; recycle m2870-m2872, m2878; db-r7 recycle m2081-m2091 and m2280-m2282; busy-manager and unconfirmed-delivery m2840-m2849, m2941, m2942): the first attempt `windows-mutants-old/` was stopped by the harness for low host memory after 21 summary lines (its extra per-mutant logs have no verdict line and are superseded); `windows-mutants-old-2/` re-ran the 26 that had no verdict line, 26/26 confirmed. Together 47/47.
- WSL `wsl-mutants-new/`: 27/27 confirmed. WSL `wsl-mutants-old/`: 47/47 confirmed.
- The WSL batch's wrapper script `~/wslmut.sh` was overwritten at 02:00 by another worker's same-named script in the shared home, so the final `EXIT=` line is absent from `wsl-mutants-old/summary.txt` and `wsl-mutants-old/`'s node process was left running on its own. The result is taken from the per-mutant logs and the runner's own tally line ("47/47 mutants killed (rule-3 confirmed)"), nothing was written into the log by hand.

## The one unconfirmed mutant (m3095), investigated, not a survivor

On the first Windows batch m3095 (the held gate notice also written into the busy worker's terminal) was UNCONFIRMED: killed in its first mutated run and surviving in the second (`windows-mutants-new/mutant-report.json`). Cause: the scenario read "no byte of the notice in the terminal" right after the held event, and the mutant's write reaches the fake engine a few milliseconds after the daemon makes it, so the negative read can win the race. Fixed by reading an ORDER anchored on the engine's `sleep-end` (see the sweep section); m3095 and m3096 are killed (rule-3 confirmed) on both platforms after the fix, m3096 having been confirmed in the first batch only by luck of the same race.

## Not done

- Carried items not started: an own() daemon with a fake channel adapter (companion rows), the parked-and-busy report case, the unconfirmed-delivery give-up, worker-mismatch-pasted-content-wrap-replay-signal, m2675, the watcher-tick lines. Dangling-placeholder lineage after a manager recycle is done (above).
- No full judge pass was run.

## Post-merge re-run, and a flaw I introduced in the sleep length

After forward-merging rust-port (DB round 14 touched `b1-db-r8-wakes.mjs`; conflict resolved by keeping both sides' imports) the merged wakes scenarios and six mutants were re-run on both platforms (`windows-scenarios-merge.txt`, `windows-mutants-merge/`: 2/2 green, 6/6 killed). The WSL re-run (a fresh `git archive` of the merge commit 7ad2bd1f) left m3095 UNCONFIRMED: its first pass was killed by the old early check "the notice is held, not yet delivered, while the worker sleeps" (expected [1,false], got [1,true]) while both confirmation runs were killed by the new ordering check. The first-pass kill by the early check means the 15 s sleep I had given that scenario in the sleep-end change had already ended when the early check ran on the slower host, so the early check could flake on correct code. The sleep is back at 40 s (its original value) and the delivery wait is 70 s; the scenario and its mutants were re-run again, see the last section.

## Final verification of the merged tree

- Windows, tree 33c497a3 (the merge plus the restored 40 s sleep): `windows-scenarios-final.txt` 2/2 green, 16 checks; `windows-mutants-final/` m3095, m2298-m2301, m2317 6/6 killed (rule-3 confirmed). A first attempt at this mutant run was stopped by the harness for low host memory and its child processes ended with exit code 3221225794; its lines ("SURVIVED 0s", "UNMUTATED-RED") are aborted runs and not results, kept as `windows-mutants-final-aborted/` and re-run from scratch.
- WSL, a fresh `git archive` (core.eol=lf) of 33c497a3, `pnpm install --frozen-lockfile && pnpm build` exit 0: `wsl-final/scenarios.txt` 2/2 green, 16 checks; `wsl-final/mutants.txt` and `wsl-final/mut/` 6/6 killed (rule-3 confirmed). The WSL tree is a hash-tied copy: its `~/58719103-r11/f` HEAD is the WSL-local commit 3788c79a, whose tree 0e4eb579 equals `33c497a3^{tree}` (read in round 12 with `git rev-parse --short=8 'HEAD^{tree}'` on the WSL tree and `git rev-parse --short=8 '33c497a3^{tree}'` here). That run's tree was extracted on CRLF line endings (before about 15:00Z on 2026-11-29), so it is not Linux-native evidence; round 12 re-ran the round's scenarios and mutants on an LF tree. `wsl-merge-unconfirmed/` is the earlier WSL run on the merge commit 7ad2bd1f whose m3095 was UNCONFIRMED (the 15 s sleep flaw above), kept as evidence.
- The merged DB round 14 files other than `b1-db-r8-wakes.mjs` merged without conflict and were not re-run beyond the wakes scenarios; `b1-db-r5-queued.mjs`, `b1-pty-r6-recycle.mjs`, `b1-db-r7-recycle.mjs` and `b1-mcp-r8-delivery.mjs` were verified on both platforms before the merge (above) and not re-run after it.

## WSL paths used

All WSL files of this round: before the Lead's correction (gen 507) bare names in the shared home: the trees `~/r11` (scenarios 82cb1286 and the first mutant batches) and `~/r11m` (merge 7ad2bd1f), the logs `~/wslm-new`, `~/wslm-old`, `~/r11-install.log`, `~/r11-build.log`, `~/r11m-*`, and the scripts `~/wslmut.sh` (overwritten by another worker's same-named script at 02:00) and `~/r11m-run.sh`. After the correction everything is under the card directory `~/58719103-r11/` (`f/` tree, `run.sh`, `f-*` logs). The bare-named files of this round are still in the home directory and were not removed.
