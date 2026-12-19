# park round 1 evidence (card 49cfcb31)

Scenarios `judge/scenarios/b1-park-r1-*.mjs`, mutants `judge/mutants/park-r1-mutants.mjs` (m4860-m4893, control m4899). Reference: primary main 12c61c67.

## Legs, each with the judge tip it ran at

| log | what | judge tip |
|---|---|---|
| `mutants-a-c.txt`, `report-a-c.json`, `m/` | mutants m4860-m4869 (park, unpark) with control m4899 | 84a0c0f52 |
| `mutants-d.txt`, `report-d.json` | mutants m4870-m4875 (park refusals) with control m4899 | d4f621154 |
| `mutants-e-g.txt`, `report-e-g.json`, `me/` | mutants m4876-m4891 (merge, resume, guards, cap, mutex) with control m4899, 12 of 13 killed | 74a21322a |
| `mutants-g2.txt`, `report-g2.json`, `mg2/` | m4892 (both liveness guards skipped), killed | 7fc156a97 |
| `md/` | the per-mutant logs of `mutants-d.txt` (m4870-m4875 and the control m4899) | d4f621154 |
| `linux/`, `linux-r1-scrubbed.txt` | the nine scenarios on judgebox; `linux-r1-scrubbed.txt` is the gated-run log of the `linux/` leg (the one scrubbed of an ssh known-hosts line, see below) | 74a21322a (source tip), box commit 97cf1fb0e |

**Superseded by round 3 for m4860-m4875:** commit 41194f156 changed the round 1 park and refusals scenarios after the kills above, so m4860-m4875 were re-run at a43e8ea89 (`judge/runs/park-r3/`, legs d1-d3), with their own controls; cite those logs for those kills.
| `windows-r1-coverage.txt` | coverage and step-map checks | 69a7c3345 |

`mutants-g2.txt` has no control of its own ("control NOT green / not run"). The control that backs it is m4899 in `mutants-e-g.txt` (green at 74a21322a): `git diff 74a21322a 7fc156a97 -- judge/scenarios judge/lib` is empty, so the scenarios m4892 ran against are byte-identical to the ones that control ran.

## m4888

m4888 (the first already-live guard of the manager resume core skipped) survived the resume-guards scenario. Its edit is byte-identical to m4866, which the unpark scenario kills (a live worker then reaches the not-parked refusal). So m4888 is a duplicate edit of m4866, killed there, not an equivalent mutant. The narrower fact: the resume-guards live-worker check cannot tell the first guard from the re-check after the git await (service.ts:12792), because both refuse with the same reason and message and nothing mutates between them. m4892 skips both and is killed. Recorded in `judge/traceability/gaps-round4.tsv`.

## Privacy: the original linux-r1 log was replaced

The first Linux leg log `linux-r1.txt` carried one line from ssh, `Warning: Permanently added '<laptop LAN address>' (ED25519) to the list of known hosts.` The judge scrubber has no rule for a LAN address (card dc8c238b adds one), so only that one ssh line was replaced by a marker, with a node line filter (not sed): a line matching `^Warning: Permanently added '...' (...) to the list of known hosts.` became `[the ssh known-hosts warning line was removed here for privacy; see README.md]`; nothing else changed, and `judge/tools/scrub-log.mjs` was run over the result. The result is `linux-r1-scrubbed.txt`; the original is not in the tip (the card lands as a squash). Later ssh calls pass `-o LogLevel=ERROR`.

## TS checks of worker-park-and-resume not mapped, and where each is recorded

Each unmapped TS check is named in the header of the scenario file of its section (`b1-park-r1-*.mjs`, `b1-park-r2-*.mjs`) and in the "NOT covered (B2)" list there; the Rust half is deferred to card 60b192b7.
