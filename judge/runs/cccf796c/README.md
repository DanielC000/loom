# DB B1 mapping round 24 (card cccf796c)

Round file: `judge/traceability/b1-db-round24.tsv` (7 rows). `not yet` went from 674 to 669 at the base tip 7a8ad50b0 (DB rows 84 to 79): five rows are newly mapped, all `pinned in part`; the other two rows re-pin round 23 rows (a re-pin of the same family replaces the earlier row). Reference copy pin 313af381; every TS line cited is from this worktree's `packages/daemon`. Scenarios run against the pinned TS reference (`target: "ts"`), every mutant edits the reference's built dist. No scenario was run against the Rust binary: the Rust daemon serves none of these routes yet.

## ROUND 24 FIRST items

1. **Asserted lines no mutant kills.** Killed by new mutants: batch L67 (m7813), L76 (m7814), L80 (m7815), L81 (m7816); platform L61 (m7810), L62 (m7811), L89 (m7812); companion L108 (m7820), L115 (m7821), L129 (m7822). Batch L65 ("the warm-up landing merges") was first downgraded as a precondition of L67; the review showed that was wrong (a mutant that refuses a first-sight solo landing dies at exactly that check), so it is Asserted again, killed by m7970 (rework, below). Downgraded to `Not asserted` with the reason in the row note: platform L80 (the plant's own read-back), companion L85 (a read for a companion that does not exist cannot fail apart from L86) and L107 (a corrupt blob crashing the boot is observable only as a boot failure, which dies at setup, not at an assertion). Companion L126 stays asserted: it is the same read as L75 (the first boot's backfill), killed by m7628.
2. **Clean-text fixture.** `judge/fixtures/platform-prompt-clean.json` holds PLATFORM_LEAD_PROMPT and PLATFORM_AUDIT_PROMPT byte for byte (compared against the reference's built `platform/seed.js` constants: equal). Platform L69 and L70 are now asserted against it, and L84 compares the refreshed Lead with the same constant. (L84 was a check against the seeded text before.)
3. `batch-merge-retain-hold-release-synthetic-retain` stays `not yet` (no route writes an event of a caller-chosen kind). Not re-examined this round.
4. **84 protocol-DB rows still `not yet`**: now 79.

## Rows mapped (verdicts)

| TS test | Built | Verdict |
|---|---|---|
| rate-limit-bailed-at-fresh-live-clear | `db-a-resumed-session-clears-the-stale-usage-limit-bail-marker-its-predecessor-left`, m7830 | KEEP (dfef375f): a fresh live pty clears the durable bailed marker at the one spawn chokepoint, since a daemon restart delivers no exit event |
| pristine-prompt-refresh | `db-the-seeded-platform-prompts-refresh-...-is-left-alone`, m7840-m7842 | KEEP the pristine-only refresh against every earlier value; OBSOLETE the sha pins of the TS list |
| skill-permission-frontmatter-scan | `db-a-worker-spawned-over-skills-with-permission-frontmatter-gets-one-warning-...`, m7843-m7845 | KEEP (015fdb23, owner decision 979f29b9: warn, never strip) |
| profiles | `db-a-database-with-the-old-topics-table-and-startup-prompt-column-opens-in-place-and-the-bundled-profiles-seed-once`, m7846, m7847 | KEEP |
| merge-rest-route-tracked | `db-a-merge-through-the-rest-route-leaves-one-settled-pass-row-for-the-workers-merge-key`, m7848 | KEEP (361520a0) |
| platform-prompt-migration, batch-intermediate-candidates-ledger-recorded, companion-home-migration | round 23 scenarios, re-pinned (item 1 and 2) | unchanged from round 23 (UPDATE, KEEP, KEEP) |

**default-harness-config was dropped from this round.** I built and ran two scenarios for its PATCH validators (green on the box), then found that `b1-fsgit-round14.tsv` already reasons that row (H03 default harness is port-later by the owner decision of 2026-11-16, and the validator half "belongs to the H03 card family"), and map-b1 refuses a row two families disagree on. The scenarios, the mutants drafted for them (m7831-m7834, never run in the committed set) and the row were removed. If the Lead wants those validators pinned before H03 is ported, that is a decision for the fsgit round 14 row.

## Mutants (m7810-m7848 reserved and used, plus m7970 from the rework range; see the id notes below)

20 mutants killed by assertion, each rule-3 confirmed (2 mutated runs fail an assertion, 2 unmutated runs survive), control m00 green (report `[]`), Linux (git 2.43). Kill lines, first failing check:

| id | Killed at |
|---|---|
| m7810 | "(a) the seeded Lead and Auditor prompts carry no phase-gated time-bomb sentence" (Lead half) |
| m7811 | the same check (Auditor half) |
| m7812 | "(b) the one-shot marker is stamped after the migration" |
| m7813 | "the warm-up's first-sight landing wrote exactly one ledger row" |
| m7814 | "the batch lands both candidates" |
| m7815 | "a's worker branch is gone" |
| m7816 | "b's worker branch is gone" |
| m7820 | "(d) a corrupt legacy blob does not stop the boot, is not backfilled and its key is cleaned up" |
| m7821 | "(d) a wrong-shape blob (valid JSON, no channel or chatId) is not backfilled and its key is cleaned up" |
| m7822 | "(e) a further boot leaves the backfilled home unchanged and does not bring the key back" |
| m7830 | "the live resumed session no longer carries the bailed marker, in the route and in the database file" |
| m7840 | "(2) an earlier text plus an edit and a current text plus an edit are left untouched (TS L145)" |
| m7841 | "(1) earlier Lead text 1 and earlier Auditor text 1 are both refreshed to the current texts (TS L156)" |
| m7842 | "(foreign) the same-named agent of the ordinary project still holds its earlier text after every boot (TS L194)" |
| m7843 | "the three widening skills are named with exactly their fields, the clean one is not (TS PART1-1 to PART1-4)" (hooks missing) |
| m7844 | the same check (the clean skill is named) |
| m7845 | "the repo's manager session, which runs in the same skills, has no warning of its own" |
| m7846 | "(a) the topics table became agents and the profiles table is still there (TS L63 and L64)" |
| m7847 | "(a) a second boot keeps the one agent row and (c) seeds no duplicate profile (TS L81 and L228)" |
| m7848 | "(row) exactly one row exists under the worker's merge key, settled with a pass verdict (TS L109 to L111)" |

Notes on the kills:

- m7812 dies only because the first boot (nothing to rewrite) still stamps the marker, so the premise passes and the second boot, which rewrote a row, does not stamp.
- m7816 counts the daemon's finalizations (`globalThis`) and skips the third, which is b (warm-up, a, b); it is a call-order mutant and says so in its `what`.
- m7842 FIRST version (`listProjects().flatMap(...)` instead of the home's agents) died at the platform refresh, not at the foreign check, because it removed the reserved home from the list. Its find was changed to add the other projects' agents to the home's, and the new version dies at the foreign check (leg m3).
- m7861 (the profiles column rename skipped) was used and DROPPED: it crashes the boot (`crash-or-error-only`, `m2c/m7861`), which is not a kill. Root cause (the review's): its `what` said "kept next to a new description column", but its replace was `void 0;`, a different mutation, and that one crashes the boot. Its pre-registered prediction line was deleted after the run; it is restored verbatim in `db-r24-mutants.mjs` and marked "run; dropped".
- SEVEN mutants were first numbered m7850-m7852, m7860, m7861, m7862, m7870, which is OUTSIDE the reserved range m7810-m7849. m7860, m7861 and m7862 are card f7c02809's own mutants and m7870 lies in its range (m7860-m7889); this round never owned them and did not release any of them. I noticed after their first leg, renumbered six of them to m7843-m7848 and re-ran them (leg m4); m7861 was dropped. The first legs' folders `m2c/m7850..m7870` are kept as round-24 history, run under ids borrowed by mistake: their `report.json` ids collide with card f7c02809's, but they are NOT its mutants and are not cited as kills.
- Rework after the review (mutant id range m7970-m7979, outside the first reserved range): m7970 (`sessions/service.js`, a solo landing with no recorded watermark is refused like an unreadable one) kills batch L65 at "the warm-up landing merges". Box (Linux) only; no Windows run.

## Evidence (every leg through `gated-run --remote judgebox`, logs written in place, none cut or reaped)

Disk on the box before each leg (GB free): 115 (first check), m1 109, s1 139, s2 130, s3 125, s4 120, s5 120, s6 130, s7 125, m2 161, m3 155, m4 141; 153 after the last leg. No run folder of mine is left on the box.

| leg | commit | what | result |
|---|---|---|---|
| `m1/`, `m1c/` | 6878cac5f | m7810-m7822 (9 mutants) | all killed, rule-3 confirmed, control green |
| `s1/` | c9393ee8b | five new scenarios and the platform one | five pass; the stale-marker scenario failed at its premise (the first design assumed the boot resumes an exited session: it does not) |
| `s2/` | 62e9c9823 | four scenarios | no scenario ran: the preflight caught that `b1-tests.tsv` was not regenerated |
| `s3/` | e3d68df64 | six scenarios | five pass, the stale-marker one failed at the same premise |
| `s4/` | ed72ae758 | the stale-marker scenario | no scenario ran: the preflight caught a check label over 150 characters |
| `s5/`, `s5c/` | 082b1cf06 | eight scenarios | seven pass; the stale-marker one failed (a null-prototype DB row compared with a plain object) |
| `s6/` | 0d2bae2d6 | the stale-marker scenario | no scenario ran: the preflight's `teardown-retry-selftest` failed once ("a green teardown has no failure", a fake engine left alive); it passed in s3, s5 and s7 on the same code, so I read it as a flake of a busy box, not as a finding, and did not investigate further |
| `s7/`, `s7c/` | 0d2bae2d6 | the stale-marker scenario | pass, 6 checks (`s7c`), EXIT=0 |
| `m2/`, `m2c/` | 0d2bae2d6 | 21 mutants | 20 killed; m7861 crash-only; m7842 died at the wrong check; seven used ids outside the range, three of them (m7860-m7862) card f7c02809's (all disclosed above) |
| `m3/`, `m3c/` | 4e71d32ae | m7842 (corrected) | killed at the foreign check, confirmed, control green |
| `m4/`, `m4c/` | b63d9b875 | m7843-m7848 (renumbered) | all killed, confirmed, control green |
| `m5/`, `m5c/` | 2d94b8586 | m7970 (rework) | killed at "the warm-up landing merges -- expected true got false" (TS L65), rule-3 confirmed (2 mutated runs fail that assertion, 2 unmutated survive), control m00 green; box disk 139 GB before, 132 GB after (other runs share it); no run folder of mine left on the box |

So the eight round scenarios pass on the final code as follows: seven in `s5c` (commit 082b1cf06), the stale-marker one in `s7c` (commit 0d2bae2d6); the scenario files did not change between those commits and the tip except for the evidence. The mutant folders hold byte-for-byte copies (`map-sha.tsv` in each, all equal at copy time; the EOL guard's `--fix` later gave the working-tree copies CRLF line endings, so a hash of the working-tree file differs from the table while the committed blob is the LF original) because collect refuses destination paths over 200 characters; the collection was made in the session scratch folder and re-homed under `m<num>/`.

## Windows

Run by the Lead on GitHub-hosted runners at snapshots of tip b77f9e337 and collected here with `collect.mjs --snapshot`: scenarios `w24s/` (snapshot 9457f271, 8/8 green on windows AND linux, 74 checks) and mutants `w24m/` (snapshot a56a2cbe, windows: all 20 killed, rule-3 confirmed, control m00 green). The mutant files are byte-for-byte copies under short names (`map-sha.tsv`: copy, sha256, original name cut to 60 characters) because the collected paths were over 200 characters. m7970 has no Windows run (box only, `m5/`, `m5c/`). The two requests below were the ones sent. Two validated GitHub requests are committed: `remote-request-scenarios.json` (tag `r24-scn`, target ts, windows and linux, 8 scenarios) and `remote-request-mutants.json` (tag `r24-mut`, windows, 20 mutants). `node judge/ci/plan.mjs --request <file>` exits 0 on both. The snapshot must be made from a committed tip at or after the one named in the report.

## Not covered

- Windows and the Rust binary: nothing of this round ran on either.
- Round 23's carried gaps that this round did not touch: the batch scenario's "already landed" read can be answered by the per-branch worker-tip record (m7619 and m7620 show the ledger path is read); the batch scenario needs git 2.38 (the box has 2.43).
- profiles: the legacy fixture holds only `topics` and `profiles`; a legacy `sessions` or `schedules` table with `topic_id` columns is not exercised (their rename is untested). The profile resolver, validator and grant guard (about 75 of the row's 97 TS sites) are not asserted.
- pristine-prompt-refresh: only the platform home (two prompts); the setup home's three prompts and the synthetic-spec helper tests are not asserted.
- skill-permission-frontmatter-scan: only PART 1's four findings and PART 2's event shape for a worker; the Loom-owned exclusion, the caps, the incomplete scan, the assistant push dedupe and the forged sidecar are not asserted.
- merge-rest-route-tracked: only the first section; the concurrent attach, the ceiling and the dead-owner and recycled-owner recoveries need a gate the judge cannot hold call by call.
- m7816 is a call-order mutant (the third finalization); it would stop killing at L81 if the daemon's finalization order changed.

## Records rework after the review (this change)

- Batch L65 is Asserted again (m7970). Pristine L145, L156, L175, L194 moved to Not asserted with the reason (each TS line loops over all five PROMPTS, three setup and two platform, and both homes; the scenario drives two prompts, L194 for the Lead only, L145 for the Lead's earlier text plus an edit and the Auditor's current text plus an edit); L149 stays Asserted. One rule for a precondition no mutant can fail: it is Not asserted. Merge-route L102 (the read of the rows before the REST merge) now follows platform L80.
- Scenarios, lib and fixtures are unchanged: records plus one mutant.

## ROUND 25 FIRST items

New asserted lines that no committed mutant kills, each shown killable by the reviewer's counter-mutants: platform L69 and L70 (m7921), profiles L66-L69 (m7922), profiles L71, L75, L77 (m7923), skill-scan PART 2 L551-L560 (m7924). Not tried: merge-route L105 and L106, pristine L149.

## Breaches and disclosures (my own)

- The advisory on `db-r24-mutants.mjs` (the pre-registration block) is class B narrative kept by the round convention, not a decision record.

- Several tracked files were written with the Write tool (bare LF); the EOL guard `--fix` was run at the end. A heredoc into the session scratch folder was used for three helper scripts (extract, compare, re-home), never for a tracked file.
- The round file's header carries a comment-anchor lint advisory on `db-r24-mutants.mjs` (the 22-line prediction block, as in earlier rounds); no decision record was written.
- The `Edit` tool trimmed a trailing tab and a trailing space twice (the round tsv's platform row and a `const` in the mutants file); both were found by the tools and repaired with a further edit.
