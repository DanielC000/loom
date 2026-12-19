# fs-git round 20 run logs (card 0676103d)

**Read `../fsgit-r20f/README.md` first: the fix round corrected two false records of this README (see "Retracted" below).** The logs here are the first round's; their verdicts for m5811 are superseded.

Scenarios (`scenarios/b1-fsgit-r20-clear-by-id-tombstone.mjs`): the cleared-token record when the clear names the latch by its id, a pending-tier scenario (`...-pending-tier`, latches of repositories that do not exist) and an active-tier one (`...-active-tier`, latches of existing registered repositories). Mutants m5810, m5811, m5813 (`mutants/fsgit-r20-mutants.mjs`). Row file `traceability/b1-fsgit-round20.tsv` (one row, TS test 008610d5, superseding the round 19 row). The scenario file imports four helpers (`ghost`, `literalKey`, `tombstoned`, `LINGERING_HASH`) from the round 19 scenario file, whose only change is the `export` keywords.

The route: POST /internal/merge-quarantine/clear-by-path with `{id}` (the latch id). Latches and lingering temp files are PLANTED state; the clear is a real route. The list's `registered` flag is the PROJECT REGISTRATION (partitionQuarantinesByRegistration, merge-quarantine.ts:10851) that the scenario sets itself, not the tier; no product read names the tier. The tier evidence is the mutant kills: m5810 dies at the pending branch's decision (:10715), m5811 at the active branch's (:10511 to :8298).

## Tips and logs of the first round
- `windows/mut-1.txt`: tip baf5b8523 (clean tree), three-name scenario: m5810 killed (rule-3 confirmed), m5811 SURVIVED, control m5813 green.
- `windows/explore-1.txt`: **EXPLORATION, rule 3 OFF, not kill evidence.** Run at baf5b8523 plus two uncommitted spec entries that were then removed (in no commit), against the three-name active-tier scenario, both rewriting the compiled `const nonFailureOk = ...` line of `clearMergeQuarantineByKey` (:8298): m5814 removes only the token-aware conjunct, m5815 removes it together with the content-keep conjunct. m5814 survived and m5815 was killed first-pass. That shows the content keep withholds a WRITER-SHAPED same-token file by itself; it does NOT show the token-aware check is shadowed for every name (see Retracted).
- `windows/sc-1.txt`, `windows/mut-2.txt`: ed1192b91, three-name scenarios 3/3 green; m5810 killed, m5811 survived, control green.
- `linux/sc-1.txt`, `linux/sc-collect/`, `linux/mut-1.txt`, `linux/mut-collect/`: judgebox at ed1192b91, same verdicts. Only the top-level `.txt` files were kept (the per-mutant `-logs` folders exceed the 200-character path bound).
- `static-checks.txt`: the checks at 57cb73b74. The fix round's checks are in `../fsgit-r20f/static-checks.txt`.
- ed1192b91 to 57cb73b74 changed only the row file, `b1-tests.tsv` and `TRACEABILITY.md` (see "A mistake in the first row commit").

## Retracted (fix round)
- "m5811 survives; the token-aware check has no killing scenario; the content keep shadows it": FALSE as a general claim. deleteMergeQuarantineLatchByKey (merge-quarantine.ts:3348) does its content keep through `sweepTmpResidueForHashIfUnreferenced` (called :3511), whose cross-hash loop filters with `isTmpResidueFilename(f)` WITHOUT the safety flag (:7424), so it never sees a safety-shaped file, while the token-aware check counts one (`isPhysicalLatchRecordName` :900, flag true). The first scenario had no safety-shaped name, so the survival was the scenario's gap. With a fourth name `.tmp-safety-80005-ffff0005` m5811 is killed (see `../fsgit-r20f/`).
- "item 2 unreachable black-box": FALSE as stated; restated below.
- "the tier is read from the list route": FALSE; `registered` is project registration the scenario sets (above).

## Item 2 (token-aware partial clear, TS L145-L147, L151, L154), not built
- Reachable in principle: a concurrent unlocked batch assembly plus a canonical op, two git children surviving a kill at once. The batch assembly does not hold the canonical index lock: only fastForwardCanonicalMain (`batch-merge.ts:1418`) takes `withCanonicalIndexLock`, and landBranchCommitsIndividually raises at :619/:630/:726/:889/:1012 without it (`git/writer.ts:713-714` says so); the pre-spawn check at `git/bounded.ts:1205` is a check, not mutual exclusion.
- Not built: the judge cannot make a git child survive a kill (the raise needs `treeDeathUnconfirmed`; the cheapest raising routes are GitWriter.checkout `writer.ts:545`/`:558` via gateway/server.ts:5582, the solo landing `worktrees.ts:11281`, the batch merge `batch-merge.ts:605`/`:1469`). Read from source, not run.
- Nothing weakened: L145-L147, L151 and L154 stay "Not asserted" in the row.

## A mistake in the first row commit (ed1192b91), fixed in 57cb73b74
The scratch generator read the round 19 file through a CRLF working tree, so the generated row file carried a stray carriage return in the middle of the last field; git then treated `b1-fsgit-round20.tsv` and `b1-tests.tsv` as binary and stored `b1-tests.tsv` with CRLF. The generator was fixed, `map-b1.mjs` and `build-matrix.mjs` rerun, and the fix commit stores both as LF; against a2e5b24c9 the net change of `b1-tests.tsv` is one row. `TRACEABILITY.md` was regenerated.

## Disclosures
- `judge/traceability/b1-fsgit-round20.tsv` is generated from the round 19 row by a scratch script (`gen-round20.mjs`, in the session scratch dir, not in the repo).
- A `sed -i` edit of `judge/mutants/mutants.mjs` (one import line) was made once by mistake, reverted with `git checkout HEAD --` and redone with Edit; a scratch exploration file was written through a Bash heredoc. Neither is in a commit.
- Two auto-mode classifier denials stopped Bash calls that chained an `rm`; the exploration run was re-run alone.
- The first probe runs of the scenarios (JUDGE_DEBUG output) are PROBES, not committed and not cited as evidence.
- The `--check-finds` over the whole corpus fails on `m2345` (reference sync d4725e8a0, `sessions/service.ts:1830`); not this card's mutant, not touched.
