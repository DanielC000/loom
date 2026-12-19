# ec1fe86d round 13 run records (pty B1, round file b1-pty-round15.tsv)

Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox`; its gated-run log is the `linux-*.txt` of this folder, and the leg's collected box logs are in `s/`, `sf/` (scenarios), `m/`, `m3/` (mutants) and `probe-resend/`. No cargo leg was run (no Rust changed). Windows: the two `remote-request-*.json` files here, not run by this worker.

## What was built
- Round FIRST item 1, the missing /new check: `b1-pty-r14-persona.mjs` (the /new scenario) now reads `GET /api/companion/conversations/:sessionId/1` (gateway/server.ts:2828 in this worktree's reference copy, re-read) and asserts status 200 and that the archived rows equal the rows read before the command. The m7733 edit run on /new alone (m7893, a survivor in round 12) is the corpus mutant m8020 and is killed.
- Item 2: `b1-pty-r14-park-empty.mjs` waits for the session row to read busy=false after the killed turn's Stop and re-asserts it idle and still parked before it asserts the empty queue.
- Item 3, the m7720 route (`asked === 0`): `b1-pty-r15-linked-fixes-resolver.mjs`. The resolver's git work is a read of the repo of each linked fix card's project, so two escalations are linked by the Lead to landed fixes in two OTHER projects (B and C); the one linked into B is relocated onto the manager's board, the one linked into C stays. The git stand-in logs every git call in B and C once the state is complete and the idle nudge is switched on: the Lead's ticks read C (the control, `log` and `branch` calls) and no tick reads B. m7720's edit is the corpus mutant m8028 (it reads B 3 times).
- Item 4a, redelivery-parked-notice: the round 12 hypothesis was TRIED. `FAKE:HOLD_CONFIRM` alone does not park: the daemon logs "GIVE-UP SUPPRESSED after 4 Enter attempts ... the session transcript grew with a user record matching this generation's own intended text", because the fake engine writes its transcript record before the hold (`linux-scen4-resolver-PASS-redelivery-RED.txt`). A new fake-engine marker `FAKE:NO_TRANSCRIPT` (additive, documented in the fixture header) leaves that record out; with it every re-delivery stays unconfirmed and the chain parks. `b1-pty-r15-redelivery.mjs`: a lone wedge parks and its manager is told once; a wedged message followed by a different wedge parks twice, the older one suppressed as `superseded-by-newer-directive` (the park order is the newer chain first, so the scenario ties each parked event to its directive by root message id).
- Item 4b, merge-reuse-idle-nudge-purge: `b1-pty-r15-merge-reuse.mjs`. The git stand-in's `release` mode holds the confirm's squash in flight (`hold` of `b1-fsgit-r39-landing-held-git-read-vs-human-reset.mjs`), the worker's idle edge is driven meanwhile, the squash is released. The manager is idle, so the parked-merge notice is a held FYI that rides the next real turn; a sibling worker parked on a wake is the survivor control. m8027 (the purge dropped) is killed.
- Three more rows from before: `b1-pty-r15-weekly.mjs` (2 scenarios), `b1-pty-r15-resume-busy.mjs`, `b1-pty-r15-vault-lint.mjs`. Helper `appendAssistantReply` in `judge/lib/usage.mjs` (PLANTED, additive).

## Rows (5 new, round file b1-pty-round15.tsv): usage-limit-weekly-sentinel, resume-after-rate-limit-busy-guard, vault-lint, merge-reuse-idle-nudge-purge, redelivery-parked-notice-suppression. Plus the pins of two earlier rows' gaps: companion-persona-reinject (m8020) and idle-nudge-linked-fixes (m8028).

## FINDING (confirmed by the review as a TS defect, now primary card 7104de45): an auto-joined resend of a wedged message leaves the manager with NO notice
A resend of the same text sent once the first chain was re-delivered joins the first chain's root (one root, both chains parked, `probe-resend/linux-scenarios.txt`, line `probe-resend`): the first chain's park is recorded `noticeSuppressed` with reason `superseded-by-newer-directive` (the resend itself counts as a newer directive when the first chain parks, before the resend's own chain has an event naming its root) and the second `duplicate-parked`, so no `[loom:redelivery-parked]` notice reaches the manager. The TS test (L139) expects exactly one notice, from a stub. This is a reference defect candidate, NOT pinned by a scenario (a scenario would enshrine it); decide before the port.

## Mutants (ids m8020-m8031 used; m8032-m8049 RELEASED; m8025 is the identity control entry, which the runner runs as `m00-control-identity` and never as m8025, so it is folded, not a separate mutant run)
First-pass kills by an assertion, rule-3 confirmed (two mutated runs by assertion, two unmutated runs green), with the control m8025 (m00 in the run) green.
| mutant | leg | killed at (check) |
|---|---|---|
| m8020 persona reinject also stored as an owner message, on /new | `m/` | the archived-conversation check |
| m8021 the weekly sentinel never matches | `m/` | "the session is parked and idle -- expected [true,false] got [false,false]" |
| m8022 the sentinel ignores the reset clock time | `m/` | "the follow-up reached the engine and left the queue -- expected [true,false] got [false,true]" |
| m8023 the sentinel matches every reply | `m/` | the same check of the prose scenario |
| m8024 a rate-limit clear replays into a busy session | `m/` | "the sleep line was typed once and the engine started one sleep -- expected [1,1] got [2,1]" |
| m8026 the vault-lint hook names another vault folder | `m/` | the UPDATE: advisory check (the asset itself is outside the mutants tool: only the settings wiring is mutated) |
| m8027 the merge confirm no longer purges the worker's idle notice | `m3/` | "the manager's turns carry no idle notice for the merged worker -- expected 0 got 1" |
| m8028 the manager idle watcher refreshes linked fixes | `m3/` | "no tick read the repo of the fix linked to the escalation relocated onto the manager's board -- expected 0 got 3" |
| m8029 every parked chain's notice is suppressed | `m3/` | "one chain parked, with no suppression marker -- expected [1,[[false,null]]] got [1,[[true,\"duplicate-parked\"]]]" |
| m8030 a newer directive never supersedes | `m3/` | "each directive's own chain parked ... -- expected [\"superseded-by-newer-directive\",true,false] got [null,null,false]" |
| m8029, m8030 re-run, m8031 | `m4/` | records round (tip `e58bb160d`, `linux-mut4.txt`): m8029 "expected [1,[[false,null]]] got [1,[[true,\"duplicate-parked\"]]]"; m8030 "the older one's notice is suppressed as superseded and the newer one's carries no marker -- expected [\"superseded-by-newer-directive\",true,false] got [null,null,false]"; m8031 (the newer directive never parks) "each directive has a parked event of its own root, two in all, on two different roots -- expected [true,true,2,true] got [true,false,1,true]" |
`m/` is tip `a6308b0b6` (`linux-mut2.txt`), `m3/` is tip `115c000ce` (`linux-mut3.txt`). "No mutant input changed after its leg" holds for `m3/` only as far as m8027 and m8028, whose scenarios did not change; m8029 and m8030 were re-run at `e58bb160d` after the superseded check was strengthened and the wedge hold raised (`m4/`). For `m/` (m8020-m8026) the fixture (the `FAKE:NO_TRANSCRIPT` marker, a space) and the mutants file changed after the leg: inert for them because their scenarios send no `FAKE:NO_TRANSCRIPT` and their finds and filters did not change. `m-map-sha.tsv`, `m3-map-sha.tsv` and `m4-map-sha.tsv` map each shortened name to the collected name and sha256.

Windows (hosted runs of tip `bd32b1838`, run ids 50046455786 and 50046455834, collected in `gh-scen/` and `gh-mut/`, snapshots in `gh-SNAPSHOTS.txt`): scenarios 10/10 (70 checks) green on Windows and Linux; m8020-m8024 and m8026-m8030 all killed rule-3 confirmed on both, the m00 controls green. `gh-mut/` was collected outside the repo and copied with shortened names (`map-sha.tsv`). The records round's changed scenarios and m8029-m8031 have Windows requests only (`remote-request-r2-*.json`, validated: scenarios 2 jobs, mutants 8 jobs), not yet run.

## Legs
- `linux-scen-final.txt` (`sf/`, tip `8ce1a7736`): 10/10 scenarios green, 70 checks (the persona /new, park-empty, weekly x2, resume-busy, vault-lint, merge-reuse, resolver, redelivery single and superseded).
- `linux-cons.txt`: the consumers of the changed fixture (the scenarios of the files that send `FAKE:HOLD_CONFIRM`): b1-idle-r5-purge, b1-idle-r6-race, b1-idle-r7-purge, b1-mcp-r8-delivery, b1-pty-r13-human-race.
- Earlier legs, kept and not cited as evidence: `linux-scen1.txt` (5/5 at `45b72c644`, the first five scenarios), `linux-scen2-RED-sibling-setup.txt` (merge-reuse red: the sibling had no progress report, so no wake-parked notice), `linux-scen3-probe-resolver-redelivery-RED.txt` and `linux-scen4-resolver-PASS-redelivery-RED.txt` (the resolver's first run with a three-nudge wait that never came, then green at two; redelivery red until the marker), `linux-scen5.txt` (the single wedge green), `linux-scen6-redelivery-3-scenarios-2-RED-probe.txt` (the resend and superseded probes: the resend does not join without waiting for the re-delivery; the order of the superseded park events), `linux-scen7-resend-probe-FINDING.txt` (the finding above).
- `linux-mut1-ABORTED-selector.txt`: ABORTED, never cited. Mutant ids without a trailing `*` matched nothing; its box folder was removed.
- Box free disk: 157G before the first leg and 142G after the second leg's folder was removed; no per-leg readings were taken for the legs in between, which was a gap against the 40 GB rule (each run removes its own folder). The records round read 157G before `linux-mut4.txt` and 123G after it (`m4/`). The box's other `r-*` folders are not this worker's and were left alone. The `UserKnownHostsFile` of every hand ssh is under the scratch dir.

Windows r2 (hosted runs of tip `ac601af33`, run ids 50058308856 and 50058305283, snapshots b0187cee and d0314f8e in `gh2-SNAPSHOTS.txt`, collected in `gh2-scen/` and `gh2-mut/`, the latter with shortened names and `map-sha.tsv`): the two redelivery scenarios 2/2 (11 checks) green on Windows and Linux; m8029, m8030 and m8031 killed rule-3 confirmed on both, the m00 controls green.

## Not done
- resume-after-rate-limit-stop-gate and project-memory-cited-reserve were not attempted this round, and no no-route search was run on them: they stay `not yet` without a verdict.
- The Windows leg of the records round's changes (`remote-request-r2-*.json`).

## ROUND 14 FIRST items
1. A busy-manager (`FAKE:SLEEP`) sibling with an unreported idle notice, to pin the `live.pending` loop of `purgeQueuedWorkerIdleNudges` (host.ts:12800-12818), of which the merge-reuse scenario exercises only the `heldFyi` loop (L234 of the row is "in part").
2. The resend defect of card 7104de45, once decided: a scenario for the auto-joined resend that expects one notice (L134-L145 of the redelivery row).
3. resume-after-rate-limit-stop-gate and project-memory-cited-reserve: a route search with greps recorded in the tree.
- vault-lint: the asset's wikilink, oversize and opt-out checks are not asserted (L52, L56, L81-L110 in the row note).

## Process disclosures
- Round 13 part 1: `judge/traceability/b1-pty-round14.tsv` was edited once with a node string replacement (the Lead has recorded this breach); every later tracked-file change used the Edit tool, apart from whole-file Writes of new files followed by the EOL guard's `--fix`.
- A stray `sed -i` was run once against `/dev/null` (a mistaken command; it changed nothing), and one empty `cat >>` heredoc append to the redelivery scenario file wrote nothing.
- Collected log names were shortened by a copy script into a scratch dir before `collect` (map files above).
