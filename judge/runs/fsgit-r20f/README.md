# fs-git round 20 fix-round run logs (card 0676103d)

Review RPR d45f8bfe found two false records in `../fsgit-r20/README.md`; both are retracted there. This round added a fourth lingering-file name to both scenarios, the safety-shaped `.tmp-safety-80005-ffff0005` (TS (E) uses the same suffix shape, L150-L151), and put the r19 scenario file back to its original text plus the `export` keywords only.

Why the safety name matters (source cites in this worktree): the {id} active clear decides at merge-quarantine.ts:8298 with two conditions that can see a lingering same-token file, the content keep and the token-aware check. The content keep goes through `sweepTmpResidueForHashIfUnreferenced` (called :3511), whose cross-hash loop filters with `isTmpResidueFilename(f)` without the safety flag (:7424), so it does not see a safety name; the token-aware check counts it (`isPhysicalLatchRecordName` :900; SAFETY_TMP_RE :2864 is disjoint from TMP_RESIDUE_FILENAME_RE :7168). A writer-shaped name is seen by both, so only a safety name isolates the token-aware check.

## Tip and logs
All scenario and mutant logs are at a48c0bb5f (the scenario commit; the rows, mutants-file comments and README were committed after it and change no scenario, mutant `find`/`replace` or daemon file).
- `windows/mut-1.txt`: m5810 killed (rule-3 confirmed), **m5811 killed (rule-3 confirmed) by the active-tier scenario**, control m5813 green.
- `linux/sc-1.txt`, `linux/sc-collect/`: judgebox, the two scenarios, 2/2 green, 42 checks (3 shards).
- `linux/mut-1.txt`, `linux/mut-collect/`: judgebox: m5810 and m5811 killed (rule-3 confirmed), controls m00 and m5813 green. Only the top-level `.txt` files were kept (path-length bound).
- The scenarios ran on Windows (locally, 2/2 green, 42 checks, JUDGE_DEBUG probe, not cited) and on Linux; rule-3 on both.
- `static-checks.txt`: check-row-notes, map-b1 --check, build-matrix --check, check-finds, check-label-length, b1-rounds-selftest and the EOL guard (to a scratch path), at the final tip named in its first line.

## What it does not cover
- The tier is evidenced only by which mutant dies where; no product read names it.
- Not read: the in-process sweep. The pending-tier scenario also runs the safety name, but no mutant is tied to that case on the pending tier (m5810 is killed first-pass on the strict case); the identity-wide check counting a safety name is read from source (:900/:10715).
- m4076 through an active-tier by-path variant with a safety shape (it decides at :887) is next round's first item, not built.
- Item 2 (token-aware partial clear) is not built (see `../fsgit-r20/README.md`).
