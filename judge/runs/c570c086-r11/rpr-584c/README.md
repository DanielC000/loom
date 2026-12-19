Reviewer counter-probes (RPR seed 584-c) for card c570c086 round 11. Ids used: m8580, m8581, m8582, m8583 (definitions: `rpr-584c-mutants.mjs`, registered in `judge/mutants/mutants.mjs`). Released unused: m8584-m8589.

Leg: judgebox (Linux), commit 42ce51287 (the reviewed tip a83d2a0b5 plus the probe definitions only), gated-run `--remote judgebox`, ssh-run `--mutants 'm8580*,m8581*,m8582*,m8583*'`, collected with `collect.mjs --remote judgebox`. Box disk 170 GB available before the leg; the run folder was removed after the fetch. A first attempt with bare ids (`--mutants m8580,...`) stopped at once with "no mutant matches m8580" (no judge ran); its folder was removed by hand and it is not evidence.

| id | edit (TS site) | prediction | result |
| --- | --- | --- | --- |
| m8580 | the one-shot escalation timer fires 30 s late (`sessions/service.ts:14104`) | killed by escalation check (3) "and promptly at the window end", which no round 11 mutant reached | killed (rule-3 confirmed) by that check: escAt-liveStart=135753 windowMs=105730 |
| m8581 | the restart-intent boot (`resumeFleetOnBoot`, `sessions/service.ts:9323`) never escalates a parked kickoff | SURVIVES: the boot-rearm scenario boots by a clean stop (`recoverCrashOrphanedWorkers`), never over a restart intent | SURVIVED |
| m8582 | the clean-stop recovery boot (`sessions/service.ts:9940`) never escalates a parked kickoff | killed at boot-rearm check (1) | killed (rule-3 confirmed) by check (1), no event within 120 s of the boot |
| m8583 | the stale-Request scan skips a Request whose asker is mid-turn (`orchestration/idle-watcher.ts:912`) | killed by stale-request check (1) "the asker was still mid-turn when they fired" (the TS L150 claim) | killed (rule-3 confirmed) by that check: expected true got false |

Control m00 (identity) green. No `error[E` in any log.

What they show: m8581 with m8582 shows the boot-rearm scenario pins the clean-stop path only, so its claim of the restart-intent lines (TS kickoff-confirm-boot-rearm L345, L352, L354) is not backed. In the m8582 run, boot-rearm check (3) reads "expected 1 got 3": the worker's continuation nudge is visible to check (3) when the scenario reaches it only after check (1)'s 120 s wait. Under m8540 the escalation event appears at once, check (3) runs before the nudge lands, and the mutant survives. m8580 gives check (3) of the escalation scenario its first kill. m8583 gives the busy-asker claim (TS L150) its first kill.
