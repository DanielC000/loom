# da35d18d — the Rust merge quarantine must carry the two pass-2 orphan clear fixes from the start

## Finding

The Rust port has no merge quarantine. The only Rust mention is the path string `/internal/merge-quarantine/list` in a tier-wall test list (`crates/loom-gateway/src/tier.rs:567`). There is no latch store, no kept-clear reason path, no clear-by-id route, and no boot re-entry. The port step that owns it is P8-8 (`judge/port-steps.json`, scenario `merge-quarantine-internal-routes`). Positive control for the grep: the same pattern family hits in `judge/` and in `packages/daemon/src/git/merge-quarantine.ts`.

The reference pin `judge/reference.json` (sha `12c61c67`) does NOT contain primary commit `cb1d8ed7c` (card c56b4f39) or `a6662d47d` (card 3dcb1892), checked with `git merge-base --is-ancestor` in the primary repo. The reference copy of `merge-quarantine.ts` therefore has neither fix. This record is the port spec, taken from the two primary diffs. The reference sync is a separate card.

All line coordinates below are the primary file `packages/daemon/src/git/merge-quarantine.ts` at `cb1d8ed7c` (items 1 to 3) and `a6662d47d` (item 4); `gateway/server.ts` for the route.

## Port spec

### 1. The dedicated pass-2-orphan kept-clear reason (c56b4f39)

A PASS-2 orphan is a latch file that is still corrupt and whose hash stem matches no registered repository under boot's three tiers. Boot fails EVERY registered repo closed on it, so a clear of one claimant lifts its own record but the restart re-diverts it too.

- `pass2OrphanKeptReasonFor(refs)`: states the identity's own record is lifted, a corrupt/unreadable latch file matching no registered repo is still on disk and referenced by N other claimants, boot fails every registered repo closed on it so this identity MAY RE-DIVERT too, and the remedy is to clear each named claimant by its own repoPath or route id (see `stillBlockedCoOccupants`); once none references it, that clear deletes the file. It never says "will NOT itself re-divert".
- `keptReasonForRefs(refs, sharedGraduatedRefs, pass2OrphanRefs)`: partition into `graduatedRefs` (shared set and not orphan), `orphanRefs`, `otherRefs`. No graduated and no orphan: the unchanged kept-only text. Orphan refs absent: the unchanged graduated or mixed text. Orphan refs present: the orphan text, then ONE "Separately, ..." clause per other kind (`separatelySharedLatchClauseFor`, `separatelyKeptClauseFor`), space-joined, so the result is one grammatical paragraph.
- `pass2OrphanRefsAmong(refs)`: from live state only (armed entries plus pending-unresolved entries), a ref is an orphan ref when the entry with its direct-path identity names, in `orphanLatchFiles`, a file for which the orphan predicate (item 3) is true. A ref with no such entry is not counted (the wording falls back to the unchanged text).
- Wired at BOTH sites that build a kept reason: the identity-wide clear body (`tryClearMergeQuarantineByOwnIdentityBody`) and the by-project reporting wrapper (`clearMergeQuarantineReporting`). The by-project path is the one the round-26 scenario reads.

### 2. One "would boot treat this as corrupt" classifier (c56b4f39)

`parseLatchRecordForBoot(raw)` parses and THROWS for: unparsable JSON, `null` or any non-object (so `null` and `{}` are corrupt), or a missing/non-string `repoPath`, `branch` or `reason`. Boot PASS 1 and the kept-clear predicate both call it, so they cannot drift. `namedAbsoluteRepoPathOf(parsed)` is the companion for PASS 1b: a parsed-but-unarmable plain tmp whose content names an absolute repoPath is attributed to that repo by content (decision 0f58a09a), never an orphan.

### 3. Boot-identical owner matching (c56b4f39)

`buildLatchOwnerIndex(registeredRepoPaths)` is ONE function shared by boot and the predicate. Its tiers: (a) legacy hash of every registered path, then resolvable fresh hash (fresh overwrites legacy); (b) the unresolved-claimant multimap keyed by the degraded fresh hash, with any hash tier (a) already resolves removed; (c) the ancestor-hash map, built lazily on the first miss in (a) and (b) and memoized (decision f5c42043, CR 2dd4401e: an unreachable UNC path's walk can stall). A stem that misses all three is an orphan.

`orphanLatchStillCorruptUnmatched(file, owners)`, in this order:
1. `latchHashStemOf(file)` is `undefined`: false. The stem covers `<hash>.json`, `<hash>.json.tmp-<pid>` and `<hash>.json.tmp-safety-<pid>-<hex>`.
2. Read the file. ENOENT: false. Any other read failure: fall through to the owner check (counts as corrupt, fails toward MAY RE-DIVERT).
3. Read ok: if `parseLatchRecordForBoot` succeeds, false. Else, for a plain (non-safety) `.json.tmp-` file whose parsed content names an absolute repo, false (PASS 1b).
4. Only now build the owner index (lazy, memoized by the caller), so a clear with no corrupt candidate never touches a registered path. Result: true iff the stem is in none of the three tiers.

### 4. Clear-by-id refusal of a pass-2 orphan (3dcb1892)

In `clearMergeQuarantineLatchFile(id)`, after every in-memory entry match has failed and before the raw-file fallback, `pass2OrphanClearByIdRefusalFor(id)` runs. It walks live armed and pending entries, and for each file in `orphanLatchFiles` whose `latchHashStemOf` equals `id` and for which the predicate is true, collects that entry's repoPath. No refs: undefined (the raw fallback deletes as before). Refs: refuse, nothing cleared, repoPaths sorted.

Result shape: `{ ok: false, code: "pass2_orphan_clear_by_id_refused", reason }` with `PASS2_ORPHAN_CLEAR_BY_ID_REFUSED_CODE = "pass2_orphan_clear_by_id_refused"`. Exact reason text (N = number of repoPaths, LIST = sorted, comma-space joined):

```
latch id '<id>' is a corrupt/unreadable latch file that matches no registered repo — it has no entry of its own to clear, and boot fans it out to EVERY registered repo, so a clear by this id is refused (it can neither lift one repo's quarantine nor, by design, lift every repo's in one call). It is still referenced by <N> claimant(s) (<LIST>). Nothing was cleared. Clear each named claimant by its own repoPath (POST /internal/merge-quarantine/clear-by-path with {"repoPath": <claimant>}) or route id; once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.
```

The invalid-id message (id not 24 lowercase hex) gains: ` If this names a corrupt latch file that matches no registered repo, it cannot be cleared by id: clear each repo that references it by its own repoPath instead (POST /internal/merge-quarantine/clear-by-path with {"repoPath": <repo>}), which deletes the file once none references it.` after the existing `(see GET /internal/merge-quarantine/list <INTERNAL_ROUTE_CREDENTIAL_HINT>)` sentence.

Route (`gateway/server.ts`, clear-by-path, id branch): a failed result is sent as HTTP 400 `{ error: reason }` plus `code` ONLY when the result carries one (`...(result.code ? { code: result.code } : {})`), so the existing refusals stay byte-identical.

## Gotchas

- The remedy for an orphan is the claimant's repoPath or route id, NEVER the 24-hex id. No entry lives at an orphan's hash, so a by-id clear lifts nothing. The pre-fix "reuse the existing text" remedy named the 24-hex id and was wrong for this shape; check the remedy's mechanism, not just its wording.
- Round 2 of c56b4f39 filtered orphans with `.endsWith(".json")` and dropped tmp and safety-tmp orphans. Use the stem helper that covers all three suffix shapes.
- A ref in BOTH the shared-graduated set and the orphan set goes to the orphan group: the graduated text's 24-hex-id remedy does nothing for the orphan part.
- `{}`, `null` and a non-ENOENT read failure count as corrupt.
- The owner index is built once per boot/predicate use by the SAME function. Do not keep a second copy in the clear path.
- Fixture trap (ef651188): when a scenario triggers PASS 2's orphan sweep, never put a ghost pending entity in `registeredRepoPaths`.
- The unresolved-tier owner case needs a fixture that really reaches that tier (the last c56b4f39 worker commit).

## Tests the port needs, with their RED proofs

Each is shown failing on a one-line seeded bug, then restored. No cargo on the authoring host; these run as judgebox legs.

1. Classifier table: `{}`, `null`, `[]`, a number, missing branch, missing reason, unparsable: corrupt; a full record: not. RED: classifier returns ok for `{}`.
2. Owner tiers: orphan only when legacy, fresh, unresolved-claimant and ancestor all miss; each tier alone rescues. RED: drop one tier at a time.
3. Stem coverage: a `.json`, a `.json.tmp-<pid>` and a `.json.tmp-safety-<pid>-<hex>` orphan are each counted. RED: restrict the filter to `.json`.
4. Content attribution: a plain tmp naming an absolute repo is not an orphan; a safety tmp with the same content still is. RED: drop the PASS 1b exemption.
5. Read failure: a non-ENOENT read error counts as corrupt, ENOENT does not. RED: swap the two.
6. Reason text: orphan only; orphan plus graduated; orphan plus other; a ref in both sets; no orphan (unchanged text). RED: give the both-sets ref to the graduated group.
7. By-project and by-path clears of one of two repos naming one unmatched corrupt file both return the MAY RE-DIVERT text, and a restart shows both listed again. RED: pass an empty orphan set at the by-project site only (proves both call sites are covered).
8. By-id refusal: HTTP 400, `code`, sorted names, nothing cleared, file still on disk; an unreferenced orphan is still deleted; a non-orphan keeps its old route. RED: skip the check.
9. The refusal `code` appears only on the orphan refusal. RED: always emit `code`.

## Verdicts on the TS records this touches

| Record | Verdict | Why |
|---|---|---|
| c56b4f39 (disclose that a pass-2 orphan clear may re-divert) | KEEP | The behaviour is the spec above, ported as one design, not as the three TS fix rounds. |
| f5c42043 (ancestor hash is a third, lowest-precedence, lazily built tier) | KEEP | Part of boot's own matching; the predicate must use the same tier order. The lazy-memoized shape stays because an unreachable UNC walk can stall. |
| 0f58a09a (unarmable tmp residue attributed by content) | KEEP | PASS 1b attribution is what exempts a content-named plain tmp from the orphan verdict. |
| 9cabd143 (an `orphanLatchFiles` reference can name a file that is now another entity's live latch) | KEEP | A by-id refusal or file delete must go through the shared ownership check, never a bare unlink. |
| 882d6cff (unresolvable path's degraded hash is a claimant SET, never a single winner) | KEEP | The unresolved-claimant multimap is tier two of the index. |
| 1872935d (clear-by-id answer addressed against the id's own resolved key) | KEEP | The refusal sits after this logic and does not change it. |

Verdicts on the wider quarantine record set (about 70 records under `docs/decisions/` mention merge-quarantine) belong to the P8-8 port card's own triage, not to this spec.

## Do not

- Do not name the 24-hex id as the remedy for a pass-2 orphan, and do not let a clear-by-id lift every repo in one call.
- Do not say "will NOT itself re-divert" when any referenced file is a pass-2 orphan.
- Do not keep a second copy of the owner tiers or the corruption classifier in the clear path; boot and the predicate call the same two functions.
- Do not filter orphans by `.json` suffix alone.
- Do not build the registered-repo owner index before a corrupt candidate exists.
- Do not add `code` to refusals that do not carry one.
- Do not edit a judge scenario or its expected-text helper before the reference carries `cb1d8ed7c` and `a6662d47d`; the judge compares against the reference.
- Do not port the three TS fix rounds as history; port the final design.

## What this record does not cover

It is read from the two primary diffs, not run: nothing here was executed, no scenario was planted, and the three judge-scenario expectations named in `docs/cutover-notes.md` (P8-8 owes) are predictions to confirm against each plant when the reference is synced. No mutant ids were used; the granted range m6436 to m6445 is returned unused.
