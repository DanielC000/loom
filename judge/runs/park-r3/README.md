# park round 3 evidence (card 49cfcb31)

Round 3 answers the whole-branch review (RPR f68d96c3) of the park scenarios. New scenarios: `judge/scenarios/b1-park-r3-crash.mjs` (1) and `b1-park-r3-reach.mjs` (10). New mutants m4920-m4930 and the control m4949 in `judge/mutants/park-r2-mutants.mjs`, which also holds the round 2 mutants m4900-m4919 and the m4908/m4909 filters (now the crash scenario). Helpers in `judge/lib/park.mjs`.

Provenance: every log below is named with the judge source sha it ran at, either in its second line (`judge source sha: ...`, written by the wrapped command after gated-run's own RAM-GATE first line) or in this table. The three `win-new-*.txt` scenario legs predate that echo, so their sha is given here.

## What each new scenario maps and what kills it

| scenario | TS check | mutants |
|---|---|---|
| `worker-crash-inside-the-parks-stop-window-...` | H: crash-orphan derivation and boot archive backstop skip a parked worker that is still live in the DB (FAKE:IGNORE_INT keeps the engine alive through the stop, `LOOM_GRACEFUL_KILL_MS` is wide) | m4908, m4909 |
| `worker-stop-of-a-parked-worker-ends-the-park-...` | K1 | m4920 |
| `worker-park-without-a-window-files-the-bounded-day-wake-...` | K3b, K7, K12 | m4921, m4922, m4923, m4924 |
| `worker-resume-called-concurrently-on-one-stopped-worker-...` | K4 (five concurrent calls) | m4925 |
| `worker-park-me-at-the-pending-wake-maximum-...` | K13 for park_me | m4926 |
| `worker-park-wake-that-cannot-resume-is-dropped-...` | K5, **PLANTED**: the scenario deletes the parked worker's worktree directory | m4927 |
| `worker-park-wake-is-deferred-by-a-latched-global-pause-...` | K10 via POST /api/orchestration/pause, global then the manager's own scope | m4928 |
| `worker-kill-route-retires-a-parked-worker-...` | K9 via POST /api/orchestration/kill | m4929 |
| `worker-park-wake-is-deferred-while-the-parked-workers-merge-is-in-flight-...` | K11 via a held gate on worker_merge_confirm of the parked worker | m4930 |
| `worker-wake-filed-inside-a-stop-window-...` | the B control: a retired worker's due wake is refused (a wake_me filed through the worker's own MCP session during an IGNORE_INT stop outlives the stop's wake cancellation) | m4903 (widened to this scenario) |

m4910 (the exited-without-report notice's parked skip) still survives and stays recorded in `judge/traceability/gaps-round4.tsv` with its true cause: every exit after a stop() is classified intended (pty/host.ts:7553), so the notice returns at service.ts:17776 before the parked check at :17777.

## Scenario legs

| log | what | judge tip |
|---|---|---|
| `win-new-1.txt` | Windows, 9 new scenarios: 7 green, the K1 and kill-route expectations red (a stopped parked worker is retired but not archived; a killed live worker is not in the sessions list); both fixed afterwards | 9ae6788db |
| `win-new-2.txt` | Windows, K1 green, boot and wake scenarios green after their soft waits were asserted, kill route red on its live-worker read (fixed) | eed9b74e3 |
| `win-new-3.txt` | Windows, the kill route and the retired worker wake scenario green | 36c3ed6cc |
| `windows-coverage.txt` | Windows, 30 of 30 green: every park, unpark, resume and adopt scenario but the mutex one; also the run that merged its coverage into `judge/traceability/coverage.json` | a1ecaea32 (no scenario file differs from a43e8ea89) |
| `windows-coverage-mutex.txt` | Windows, the one scenario the run above left out (`a-parked-worker-still-owns-its-task-...`, its id does not start with `worker-`), 1 of 1 green, coverage merged | a1ecaea32 |
| `linux-gated-2.txt`, `linux2/` | judgebox, all 31 scenarios, 31 of 31 green; `linux-gated-2.txt` is the gated-run log of the `linux2/` leg (box tree ad287bbb2c5f) | a1ecaea32 |
| `linux-gated.txt` | **ABORTED, never cited**: the first Linux attempt, whose stand-in ssh had an empty private known_hosts and strict host-key checking (`Host key verification failed.`), so it hung until the 5300 s cap (`EXIT=124`) and fetched nothing | a1ecaea32 |

## Mutant legs (Windows)

Each leg ran `run-mutants.mjs --only ... --log-dir <dir> --report <json>` through gated-run at judge tip a43e8ea89 (no scenario file changed after it), with its family control. Rule-3 confirmation on.

| log | report | per-mutant logs | mutants | result |
|---|---|---|---|---|
| `mutants-a1.txt` | `report-a1.json` | `a1/` | m4903 m4908 m4909 m4920 m4921 m4922, control m4949 | 6/6 killed, control green |
| `mutants-a2.txt` | `report-a2.json` | `a2/` | m4923-m4930, control m4949 | 8/8 killed, control green |
| `mutants-b1.txt` | `report-b1.json` | `b1/` | m4900 m4901 m4902 m4904 m4905 m4906 m4907 m4910, control m4919 | 7/8 killed, m4910 survived (recorded), control green |
| `mutants-b2.txt` | `report-b2.json` | `b2/` | m4911-m4916, control m4919 | 6/6 killed, control green |
| `mutants-d1.txt` | `report-d1.json` | `d1/` | m4860-m4869, control m4899 | 9 killed, **m4863 UNCONFIRMED** at rule 3, control green |
| `mutants-d3.txt` | `report-d3.json` | `d3/` | m4863, control m4899 | killed and confirmed, control green |
| `mutants-d2.txt` | `report-d2.json` | `d2/` | m4870-m4875, control m4899 | 6/6 killed, control green |

m4863's first leg (d1) killed it on the first pass but its rule-3 confirmation did not hold; the rerun in its own leg (d3) confirmed it. Both logs are kept and neither result is hidden; the cause of the first unconfirmed run was not investigated (no further evidence), so m4863 counts as killed by d3 only.

Round 1 mutants m4860-m4875 were re-run because `41194f156` changed the round 1 park and refusals scenarios after their original kills; the other round 1 mutants (m4876-m4893) run scenarios that were not changed and keep their round 1 logs. m4906 is killed on the reason string only: the call is still refused with the mutated guard skipped, as task-claimed.

## ABORTED, never cited

`mutants-a.txt` and `ma/` are an earlier single leg of 15 entries that hit the 5300 s cap (`RUN-TIMEOUT`, `EXIT=124`); its control never ran and no report was written. Kept, cited nowhere.
