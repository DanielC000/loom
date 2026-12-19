# Round 22 (card 0676103d, item 1): prediction written BEFORE the observation run

Question: after the by-path clear of the active strict case (a same-token writer-shaped temp file at another hash, content-kept), what does GET /internal/merge-quarantine/list show for the cleared repository?

Prediction: NO item for the repository (0 items), not "still quarantined".
- `clearMergeQuarantineByKey` deletes every key of the entry from `activeQuarantines` unconditionally at merge-quarantine.ts:8016 (`for (const k of keysToLift) activeQuarantines.delete(k)`), before any keep is decided (the keeps are decided from :8054 on).
- The kept file is the cleared identity's OWN content, so the sweep puts it in `contentKeptEntries` WITHOUT arming it in memory: :7455-7458 (`excludeIdentities?.has(identity)`), and the by-key orphan sweep passes `excludeOwnIdentity` (:8247-8248). Arming (`armForeignOrphanContentInMemoryIfUnenforced`, :7482-7486) applies only to other identities.
- The keep is therefore a disk fact (the file stays, boot would re-arm it), not an in-memory quarantine: `liftedRepoPaths` is `[]` only because :9471-era `excludeRepoPaths` leaves content-kept paths out of the reported lifted set.

If observed otherwise (an item present), I stop and report both, and do not adjust the scenario.

# Item 2 (degraded-key, two claimants): prediction written BEFORE the first run of b1-fsgit-r22-two-claimants.mjs
Read: merge-quarantine.ts:11593-11606 (a corrupt `.json` whose hash no resolvable repo owns and which several UNRESOLVABLE registered paths share pushes one deferred entry PER claimant, not one winner) and :11625-11640 (an unresolvable claimant gets a placeholder, `sharedCorruptLatch`, with the reason "... did not currently resolve — fail-closed ... not armed under any walked-up key"; the torn file is left as written).
- Boot, either registration order: the list names Y/a and Y/b once each as `placeholder:true, registered:true`; Y (not registered) and Z (resolvable, unrelated) are not listed; the torn file is the only file and still `{`.
- Clear of Y/b alone: `latchKept:true`, `referencingRepoPaths:[Y/a]` (TS L690-L726 asserts the same through clearMergeQuarantine); file kept; both listed again after a restart; clear by the latch id lifts both (TS asserts liftedRepoPaths has both), file gone, neither back after a further restart.

# Fix round (RPR 8bded481): prediction written BEFORE the reason check is added
Read: merge-quarantine.ts:9519-9526 (the by-path clear's kept-referencers branch builds `keptReasonForRefs(refs, sharedRefs)` with `sharedRefs = sharedGraduatedRefs + sharedCorruptPendingRefsAmong(refs)`), :4396-4401 (`keptReasonForRefs`: refs all shared -> `sharedLatchKeptAfterGraduatedClearReasonFor`, none shared -> `keptOnlyReasonFor`), :4390 and :4383 (the two texts).
- Unmutated, clear of Y/b alone: `reason` is exactly `sharedLatchKeptAfterGraduatedClearReasonFor([Y/a])`, i.e. "this identity's own quarantine record is lifted, but it shares a corrupt/unreadable latch file that is still needed by 1 other pending claimant(s) (<Y/a>) — the file stays on disk, so this identity MAY RE-DIVERT ... (see stillBlockedCoOccupants)." with no further clause.
- Under m5817 (the placeholder loses its shared-file mark): `reason` is `keptOnlyReasonFor([Y/a])` ("will NOT itself re-divert"), so the whole-string check fails.
- m5819 (`if (owners.length > 0 && !settledByCoverage) return kept` turned off) lets the sweep delete the shared file: expected to fail "the answer says the shared latch is kept" and "the shared file survives".
- m5816 with the CLEAR_ONE filter: by reading it breaks that scenario's setup (only the first claimant is diverted, so the clear of Y/b finds nothing); the per-scenario result is recorded without --bail.
