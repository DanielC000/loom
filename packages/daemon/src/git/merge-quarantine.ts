import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { LOOM_HOME } from "../paths.js";
import { canonicalRepoLockKey, isRepoPathCurrentlyResolvable, findExistingAncestorRealpath, literalRepoPathKey } from "./repo-lock.js";

/**
 * The QUARANTINE mechanism, DELIBERATELY SEPARATE from merge-danger-window.ts's in-flight/crash-recovery
 * tracker: the in-flight window is a NARROW, SECONDS-LONG span `gracefulShutdown` waits a bounded grace
 * for and a crash-boot residue scan attributes; a quarantine is a POTENTIALLY-PERMANENT state that must
 * survive a restart, must NEVER make a shutdown wait, and must NEVER block an emergency manager recycle.
 *
 * ALWAYS keyed to the CANONICAL repo path, even when raised from a BATCH worktree: the batch worktree's
 * `.git` is a linked worktree of the SAME repo, sharing the SAME hooks directory and object database, so
 * an orphan escaped from a batch candidate's own hook can reach the shared state the canonical repo itself
 * depends on — keying on the (ephemeral, per-attempt) batch worktree path instead left the canonical repo
 * (and every OTHER batch/solo attempt against it) completely unprotected.
 *
 * @decision 24c0bdba (round 4, Code Review b2ebf41f) — see the decision record for the full B-1/B-2
 * incident this closes (round 3 raised a quarantine by reusing the in-flight tracker directly, which a
 * restart silently discarded and which was keyed on the wrong path for a batch-raised quarantine).
 *
 * @decision 7673d096 — the key COLLAPSES two sibling subdir-bound projects of ONE physical repo onto ONE
 * entry: a quarantine against either sibling refuses BOTH, and ONE human clear lifts it for both — intended.
 */
export interface MergeQuarantineEntry {
  repoPath: string;
  branch: string;
  reason: string;
  opId?: string;
  enteredAt: number;
  /** A SET of outstanding per-raise tokens, not a scalar — a repo can be quarantined by more than one
   *  unconfirmed kill at once. {@link clearMergeQuarantineByToken} removes only its own token; the repo is
   *  lifted only once the set is EMPTY.
   *
   *  @decision 24c0bdba (round 7, M1) — see the decision record for the full ta/tb primitive repro this
   *  closes (a scalar token let a later raiser's own auto-clear silently lift an earlier raiser's own
   *  still-unconfirmed threat). */
  tokens: string[];
  /** Boot-time filenames (not full paths) of other latch file(s) this entry still needs swept once
   *  nothing references them any more. {@link clearMergeQuarantine} deletes a name listed here once no
   *  OTHER active entry still references/owns it.
   *
   *  @decision 24c0bdba (round 7, M2) — see the decision record for the fail-closed trap this closes (an
   *  orphan latch that nothing ever deleted re-quarantined every registered repo on every later boot).
   *
   *  @decision a6fa60e2 — see the decision record for why an ORDINARY, non-placeholder entry can also
   *  carry its own stale-key copy here (a failed migrate write leaves it owning nothing otherwise). */
  orphanLatchFiles?: string[];
  /** The exact `canonicalRepoLockKey(repoPath)` value at the moment this entry was raised (or last
   *  migrated to a fresh key) — `undefined` for a latch written before this field existed. Lets boot-time
   *  re-entry arm enforcement under this ORIGINAL key too, even when `repoPath` can't currently be
   *  re-resolved to verify it (see {@link reenterMergeQuarantinesAtBoot}'s PASS 1).
   *
   *  @decision 7673d096 — never trust a freshly-recomputed key enough to migrate/discard a durable latch
   *  when `repoPath` isn't currently resolvable (see `isRepoPathCurrentlyResolvable`) — record this instead. */
  resolvedKey?: string;
  /** PERSISTED, FROZEN at raise time, NEVER recomputed or migrated afterward (unlike `resolvedKey`,
   *  which tracks a CURRENT key and IS rewritten as keys change) — `ancestorAwarePathIdentity(repoPath)`
   *  (the same alias-resolving `findExistingAncestorRealpath` primitive every stored `armedKeys`/map key
   *  already bottoms out in via `canonicalRepoLockKey`) at the exact moment THIS entry was first raised
   *  (never on a later `existing`-branch re-raise of the SAME identity, which keeps the original raise's
   *  value — same "longest-outstanding raise wins" rule as `branch`/`reason`/`enteredAt`). `undefined`
   *  for a latch written before this field existed (a LEGACY entry) — see
   *  {@link selfClearRefusesForStaleKeyContributors}'s own doc for why that case fails CLOSED rather
   *  than falling back to any live recomputation.
   *
   *  Lets {@link selfClearRefusesForStaleKeyContributors} compare this entry's own identity against
   *  EVERY key it is currently live-armed at ({@link liveArmedKeysOf}) WITHOUT any filesystem access at
   *  clear time — comparing a value computed LIVE, at clear time, against a key stored at raise time was
   *  itself still "decided from a live fs re-walk" (Round 3, CR2 CRITICAL-1): any alias-chain change
   *  AFTER raise (the junction itself removed/retargeted, a subst drive unmapped, a network share
   *  dropped) reopens the exact same bypass one level up. Freezing BOTH sides at the instant they were
   *  each actually true closes that for good.
   *
   *  On a union/absorption ({@link unionQuarantineEntries}, {@link consumeMatchedPendingsIntoArmedEntry},
   *  {@link divertRaiseEntry}, {@link mergeTokenIntoPendingEntries}) this rides forward via the SAME bare
   *  `{...older}`/`{...base.entry}`/`{...unioned}` spread every other raise-time-frozen field (`branch`/
   *  `reason`/`enteredAt`/`opId`) already relies on — the PRIMARY's (the union's own winning `.repoPath`)
   *  own value survives, a contributor's own never does, with no special-cased carry-forward needed.
   *
   *  @decision 3be11be4 (Round 3) — see the decision record for the alias-chain-changes-after-raise class
   *  this closes and the legacy fail-closed posture. */
  identityAtRaise?: string;
  /** IN-MEMORY BOOKKEEPING ONLY — never persisted ({@link writeMergeQuarantineLatch} strips it before
   *  serializing). The full set of `activeQuarantines` map keys this exact logical entry currently
   *  occupies, threaded through every arm/union/merge ({@link armQuarantineKey},
   *  {@link unionQuarantineEntries}, PASS 2's orphan merge). `clearMergeQuarantine`/
   *  `clearMergeQuarantineByToken` lift every key named here instead of scanning the map for reference
   *  equality — which breaks the moment an entry is REBUILT (a union, an orphan merge) rather than mutated
   *  in place, since the rebuilt object is no longer `===` the one still sitting at another of its own keys.
   *
   *  @decision 54054c01 (Code Review round 2) — see the decision record for the R3 repro this closes. */
  armedKeys?: string[];
  /** PERSISTED (unlike `armedKeys`) — the distinct `repoPath`(s) of every OTHER raiser whose own token
   *  got folded into this entry's `tokens` set at RUNTIME, via EITHER of two origin sites: {@link
   *  enterMergeQuarantine}'s own `existing` branch (a fresh raise appended into an already-armed entry),
   *  or {@link consumeMatchedPendingsIntoArmedEntry}'s own cross-tier-sibling union (a lazy-graduation
   *  query, or a raise's own sibling-absorb/pending-merge branch, where the raiser itself can end up the
   *  LOSING identity). Either way, only when the raising/losing repoPath's identity differed from the
   *  entry's own winning `repoPath`. Lets clear-by-id fail closed instead of guessing which identity a
   *  bare id refers to, closing the residual {@link canonicalSiblingsFor} always had (it only ever scans
   *  `pendingUnresolvedQuarantines`, never a sibling absorbed directly into an ACTIVE entry this way).
   *  Every other site that copies/rebuilds an entry (`unionQuarantineEntries`,
   *  `mergeTokenIntoPendingEntries`, `protectDegradedOccupantBeforeDelete`'s own JSON whitelist, every
   *  boot-time parse) must carry whatever is already here FORWARD, but never originate a new entry here
   *  itself — and it is still NEVER inferred from a BOOT-TIME union (`armQuarantineKey`/
   *  `unionQuarantineEntries`'s own identity-differing merges), which stays card `398f476c`'s own, larger
   *  identity-model-redesign scope.
   *
   *  @decision 82032b5c (Round 6) — widened from `enterMergeQuarantine`'s `existing` branch ALONE to
   *  also cover `consumeMatchedPendingsIntoArmedEntry`'s own runtime union — see that round's own section.
   *
   *  @decision 82032b5c — do not drop this field at any copy/rebuild site; a dropped field silently
   *  re-opens the clear-by-id hard-delete this exists to refuse. */
  contributorRepoPaths?: string[];
  /** PERSISTED, STICKY (unlike `armedKeys`) — every `directPathIdentity` this union's own
   *  `contributorRepoPaths` ONCE named but no longer does, because a `/clear` against THAT identity
   *  already reduced it out (see {@link reduceForeignUnionContributor}). Dropping the membership record
   *  from `contributorRepoPaths` erases the only evidence that a given identity was ever folded in — so a
   *  SECOND `/clear` against that same identity (or a reboot's own re-arm followed by one) sees
   *  `contributorRepoPaths` come up empty and, with nothing else to say otherwise, would route through
   *  {@link clearMergeQuarantine}'s scenario-B ancestor-collapse clear and lift this entry's WHOLE union a
   *  second time. This field is the durable record that closes that reopening: once an identity lands
   *  here, a later `/clear` against it is routed back to the SAME reduce arm (an idempotent no-op — the
   *  identity has nothing left to drop, but the union must still never be mistaken for ancestor-collapse-
   *  eligible) instead of ever reaching scenario B.
   *
   *  Never implies the identity's own TOKEN was removed — it was not, and (per `reduceForeignUnionContributor`'s
   *  own doc) cannot be, once folded into the union's flat token set. This field tracks MEMBERSHIP
   *  history only. Dies with the entry itself: a genuine lift of this union's OWN latch (by its own
   *  `/clear`/clear-by-path/clear-by-id) discards the whole record, this field included — a fresh raise
   *  afterward starts with no history.
   *
   *  @decision 3b1944b6 (Round 4) — carry this field forward at every copy/rebuild site, exactly like
   *  `contributorRepoPaths` itself, and persist/parse it at every boot re-entry site, or the second-clear
   *  reopening above survives a restart. */
  reducedContributorRepoPaths?: string[];
  /** PERSISTED — the subset of this entry's own live-armed keys where a GENUINE, independently-verified
   *  raiser (never a degraded/manufactured identity — `82032b5c`'s own deliberately-permitted manufactured-
   *  collision shape never populates this) was folded in as a {@link contributorRepoPaths} member at a key
   *  that is NOT this entry's own `identityAtRaise`. Stamped ONCE, at the exact moment of the fold, inside
   *  {@link enterMergeQuarantine}'s `existing` branch — never recomputed later (same "frozen at the instant
   *  it was true" discipline `identityAtRaise` itself already uses, for the same reason: a live recompute
   *  at clear time would reopen the alias-chain-changes-after-raise bypass one level up).
   *
   *  Lets {@link selfClearRefusesForStaleKeyContributors} refuse the SIBLING-key shape `isNestedUnderKey`
   *  alone cannot see: an entry that genuinely owns ITS OWN key (no naming race, no ancestor-collapse —
   *  `identityAtRaise` equals that key exactly) can still be DUAL-ARMED at a wholly separate, unrelated
   *  key via a stale legacy `resolvedKey` — and if a real, different repo's own genuine raise later folds
   *  in there, self-clearing by the entry's own name destroys that repo's own, separate quarantine.
   *  `isNestedUnderKey` only ever catches 3be11be4's own shape (the entry's OWN identity nested under a
   *  key it does not independently own); this field catches the complementary shape (the entry DOES own
   *  its own key, but ALSO independently-and-wrongly owns someone else's).
   *
   *  ABSENCE (never an empty array) means this entry predates this field — a union formed by code that
   *  did not yet record it, with no way to tell, after the fact, which of its live-armed keys (if any) a
   *  genuine contributor actually came in at. {@link selfClearRefusesForStaleKeyContributors} fails CLOSED
   *  broadly for that case (refuse on ANY non-own live-armed key, mirroring the pre-existing
   *  `identityAtRaise === undefined` legacy rule), never narrowly — see that function's own doc.
   *
   *  @decision 6de79dc0 (CR round 2) — carry forward via {@link unionGenuineContributorKeysAbsorbing}
   *  ONLY, never a bespoke reimplementation — round 1's "a dropped field only re-widens to the safe
   *  fallback" was FALSE, reproduced twice (CRITICAL-1/2; see the decision record). */
  genuineContributorKeys?: string[];
  /** `true` only for a GENERIC fail-closed/self-heal placeholder this module minted itself (boot-time
   *  dir-scan failure, a corrupt-matched latch/tmp, or an orphan with no entry of its own) — never for a
   *  real, raise-time entry. Unlike `armedKeys`, this IS persisted: it must survive to the NEXT boot, where
   *  a cleanly-parsing placeholder final would otherwise be indistinguishable from real data (see
   *  {@link reenterMergeQuarantinesAtBoot}'s `cleanlyParsedKeys` gate) and {@link unionQuarantineEntries}
   *  would have no basis to prefer a real sibling's identity over it.
   *
   *  @decision 92c645cc (round 2) — see the decision record for the two-boot repro this closes (a
   *  placeholder's own self-heal write succeeds while a real tmp's promote fails; the NEXT boot then reads
   *  the placeholder as a clean parse and deletes the still-only-durable-copy real tmp). */
  placeholder?: true;
  /** PERSISTED, STICKY (unlike `armedKeys`) — set when a boot-time re-entry parse finds the shape a
   *  PRE-82032b5c daemon's own defect (A) write could have produced: a runtime union whose durable write
   *  recomputed `canonicalRepoLockKey(entry.repoPath)` fresh instead of writing to the key actually in
   *  `armedKeys`, for a degraded (unresolvable) occupant — see {@link detectUnknownProvenance}'s own doc
   *  for the exact condition and 60c8052c's own pre-fix `enterMergeQuarantine`/`writeMergeQuarantineLatch`.
   *  Unlike `contributorRepoPaths`, this can NEVER name the other identity — the bytes alone cannot tell
   *  "one repo raised twice" (benign) apart from "two different repos' raises got merged" (the real
   *  defect); {@link ambiguousIdentitiesFor} treats it as ambiguous anyway (Lead ruling, card db0a9db0):
   *  a redirected clear-by-path on the rare benign case is strictly cheaper than silently lifting a
   *  different repo's own outstanding unconfirmed-kill token.
   *
   *  Detection reads only the file's OWN static signature (physical hash vs.
   *  `quarantineHashForKey(entry.resolvedKey)`, `tokens.length`, `contributorRepoPaths`,
   *  `provenanceTracked`'s absence) — never a branch-dependent fact like current resolvability, nor which
   *  PASS 1 branch (degraded/migrate/dual-arm) reached it. Once `true`, stays `true` through every
   *  copy/rebuild/carry-forward site ({@link unionQuarantineEntries} ORs it from both sides).
   *
   *  @decision db0a9db0 (round 2) — never gate detection on resolvability or on which PASS 1 branch
   *  reached it (round 1's own fix did, letting a migrate-branch boot rewrite `resolvedKey` and arm the
   *  entry UNMARKED), and never drop this field at any copy/rebuild site. */
  provenanceUnknown?: true;
  /** PERSISTED — stamped `true` by {@link writeMergeQuarantineLatch} on EVERY latch it writes, from this
   *  landing forward. Its ABSENCE is `detectUnknownProvenance`'s precision guard: a CURRENT-format file
   *  can legitimately sit at a physical hash that differs from `quarantineHashForKey(entry.resolvedKey)`
   *  (e.g. `consumeMatchedPendingsIntoArmedEntry` stamping `resolvedKey` onto an entry whose own physical
   *  file lives at a DIFFERENT, still-correct key) — without this field, that shape is byte-indistinguishable
   *  from the pre-82032b5c defect-A stray-union shape `provenanceUnknown` exists to catch.
   *
   *  @decision db0a9db0 (round 2) — a file written strictly BETWEEN `48aeb324` (82032b5c landing) and this
   *  round's own landing also lacks this field (it did not exist yet); see the decision record's own
   *  "Do not" list for the bounded false-positive this narrow window accepts. Carry this field forward at
   *  every copy/rebuild site exactly like `provenanceUnknown`. */
  provenanceTracked?: true;
  /** PERSISTED (unlike `armedKeys`) — the historical, deduped set of every OTHER key this logical entry
   *  has ever been armed at besides whichever key a given physical latch file is itself filed under,
   *  capped at {@link RESOLVED_KEYS_CAP}. Generalizes the legacy scalar `resolvedKey` (kept for backward
   *  compat) from exactly one surviving secondary key to N.
   *
   *  @decision 43cf3b26 — see the decision record's own "Follow-up 43cf3b26" section. */
  resolvedKeys?: string[];
}

/** Cap on {@link MergeQuarantineEntry.resolvedKeys}' own length — see
 *  {@link unionResolvedKeysRetaining}'s own doc for the retention/eviction rule this enforces.
 *  @decision 43cf3b26 — Lead-ruled cap value; see the decision record. */
const RESOLVED_KEYS_CAP = 16;

/** Unions `fresh` into `existing` (both treated as "keys this entry is, or has been, armed at"), deduped,
 *  moving a re-confirmed key to the end (most-recently-armed) — then caps the result at
 *  {@link RESOLVED_KEYS_CAP}, evicting the OLDEST (least-recently-armed) key(s) with a loud
 *  `console.error` naming `label`, the evicted count/keys, and card 43cf3b26 (never silent). A key is
 *  NEVER removed for any other reason (no verification in this file proves a key that merely fails to
 *  re-arm one boot is permanently invalid) — only a human clear or this cap ever drops one.
 *
 *  @decision 43cf3b26 — see the decision record's own "retention rule" section. */
function unionResolvedKeysRetaining(existing: string[] | undefined, fresh: Iterable<string>, label: string): string[] {
  const ordered = [...(existing ?? [])];
  for (const k of fresh) {
    const idx = ordered.indexOf(k);
    if (idx >= 0) ordered.splice(idx, 1);
    ordered.push(k);
  }
  if (ordered.length > RESOLVED_KEYS_CAP) {
    const evicted = ordered.splice(0, ordered.length - RESOLVED_KEYS_CAP);
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] ${label} exceeded the ${RESOLVED_KEYS_CAP}-key resolvedKeys cap — evicting ${evicted.length} least-recently-armed key(s) (${evicted.join(", ")}); see card 43cf3b26.`);
  }
  return ordered;
}

/** Parses `parsed.resolvedKeys` off a raw latch record the SAME way every reader in this file already
 *  whitelists `orphanLatchFiles`/`contributorRepoPaths` — `undefined` unless it is an array of strings.
 *  Centralized so every one of this field's many parse sites reads it identically. */
function parseResolvedKeysField(parsed: { resolvedKeys?: unknown }): string[] | undefined {
  return Array.isArray(parsed.resolvedKeys) && parsed.resolvedKeys.every((s): s is string => typeof s === "string")
    ? parsed.resolvedKeys : undefined;
}

/** EVERY informative key `entry` carries — the scalar `resolvedKey` UNIONED with the plural
 *  `resolvedKeys`, deduped — never "array else scalar". A record can legitimately carry a scalar with no
 *  array (pre-this-generalization), an array with no scalar (CR `46c5c492`'s probe2: a pending entry
 *  whose scalar was never set but whose array was), or both — this is the ONE place that reads either
 *  field without risking a caller that only checks one of them.
 *
 *  @decision 43cf3b26 (CR 46c5c492) — every scalar-only gate must route through
 *  this. See the decision record's own CR-46c5c492 section. */
function informativeKeysFor(entry: MergeQuarantineEntry): string[] {
  return [...new Set([
    ...(entry.resolvedKey !== undefined ? [entry.resolvedKey] : []),
    ...(entry.resolvedKeys ?? []),
  ])];
}

/** The candidate secondary keys a boot-time arm site should ATTEMPT to re-arm `entry` at, besides
 *  whichever key is already being handled as the primary/anchor arm (`anchorKey`) at this call site —
 *  {@link informativeKeysFor}'s own UNION (never "array else scalar"), minus `anchorKey` itself. */
function secondaryKeysToAttempt(entry: MergeQuarantineEntry, anchorKey: string): string[] {
  return informativeKeysFor(entry).filter((k) => k !== anchorKey);
}

/** ALWAYS-UNION-WHEN-INFORMATIVE: `resolvedKeys` is the deduplicated union of every informative key
 *  ({@link informativeKeysFor}) across ALL of `all` (fed through {@link unionResolvedKeysRetaining} for
 *  cap/eviction consistency with every other accumulating call site); the scalar `resolvedKey` is kept
 *  only when every input that carries one agrees (all defined scalars `===`), else left `undefined` with
 *  every key still surviving in `resolvedKeys`. Shared by every hand-rolled merge branch that combines
 *  several CURRENT-knowledge entries about the SAME identity (never a known-stale one — each call site's
 *  own doc comment states why that premise holds there). Deliberately NOT `explicitResolvedKeyRule` (its
 *  symmetric-difference exclusion assumes one side is known-stale) and NOT `excludeLiftedResolvedKey(s)`
 *  (that exists only when a protective copy read from `final` is about to be superseded by THIS SAME
 *  operation's own fresh write to `final`) — neither premise applies to a hand-rolled union of several
 *  already-current records.
 *
 *  @decision d524d1c4 — see the decision record's own "Follow-up d524d1c4" section
 *  for the full rationale. Extracted (card 00fd29d7) so {@link divertRaiseEntry} and
 *  {@link mergeTokenIntoPendingEntries} share ONE implementation instead of two that can drift. */
function unionInformativeResolvedKeys(all: MergeQuarantineEntry[], label: string): { resolvedKey: string | undefined; resolvedKeys: string[] | undefined } {
  const resolvedKeysRaw = unionResolvedKeysRetaining(undefined, all.flatMap((e) => informativeKeysFor(e)), label);
  const resolvedKeys = resolvedKeysRaw.length > 0 ? resolvedKeysRaw : undefined;
  const scalarsPresent = all.map((e) => e.resolvedKey).filter((k): k is string => k !== undefined);
  const resolvedKey = scalarsPresent.length > 0 && scalarsPresent.every((k) => k === scalarsPresent[0]) ? scalarsPresent[0] : undefined;
  return { resolvedKey, resolvedKeys };
}

/** ALWAYS-UNION: the deduplicated union of every key any of `all` is CURRENTLY armed under, normalized
 *  back to `undefined` when that union is empty — never a cosmetic `armedKeys: []` on a record with
 *  nothing to carry there (mirrors {@link divertRaiseEntry}'s own long-standing "never a cosmetic
 *  `armedKeys: []`" rule, and {@link unionInformativeResolvedKeys}'s own normalization for the sibling
 *  field). A matched pending entry is ORDINARILY `armedKeys:undefined` (it was never armed anywhere), but
 *  it can ALSO be an 883e29bc boot-diverted TWIN — the SAME reference also armed in `activeQuarantines`
 *  under one or more keys, per decision 64283e06 — and dropping that twin's own `armedKeys` here
 *  silently orphans whichever OTHER key(s) it was armed under the moment a caller re-points every
 *  matched reference onto this merged object: the merged object then sits in `activeQuarantines` at
 *  those keys with no record of being armed there, so a later "every key this entry is armed under"
 *  walk (clear, latch rewrite) sees only the ONE key it was told about and never touches the other's
 *  physical file.
 *
 *  @decision 3d27c045 — extracted so {@link divertRaiseEntry} and {@link mergeTokenIntoPendingEntries}
 *  share ONE implementation instead of two that can drift, same reason {@link unionInformativeResolvedKeys}
 *  was extracted for the sibling field. */
function unionArmedKeys(all: MergeQuarantineEntry[]): string[] | undefined {
  const armedKeys = [...new Set(all.flatMap((e) => e.armedKeys ?? []))];
  return armedKeys.length > 0 ? armedKeys : undefined;
}

/** ABSENCE-ABSORBING union of {@link MergeQuarantineEntry.genuineContributorKeys} across every entry in
 *  `all` — the ONE shared implementation every merge-branch site in this module must route through,
 *  mirroring {@link unionArmedKeys}/{@link unionInformativeResolvedKeys}'s own "extract so no two sites
 *  drift" rule. UNLIKE every OTHER field this module unions (`contributorRepoPaths`, `armedKeys`,
 *  `provenanceUnknown`, …), `undefined` here is NOT "nothing to contribute" — it means "this entry
 *  predates card 6de79dc0's own fix and carries no precise per-key record at all" (see that field's own
 *  doc). Treating it as empty would silently PROMOTE a broad-fail-closed LEGACY union into the PRECISE
 *  check it has no data to support — `selfClearRefusesForStaleKeyContributors`'s own legacy-vs-precise
 *  branch would then wrongly narrow its refusal the instant such a union merges with ANY other entry.
 *
 *  @decision 6de79dc0 (CR round 2, CRITICAL-2) — if ANY entry in `all` has `genuineContributorKeys ===
 *  undefined`, the result is `undefined` too, unconditionally — legacy stays legacy forever, never
 *  narrowed by a later merge. Only once EVERY entry carries the field (even `[]`) does this union them.
 *
 *  @decision 6de79dc0 (CR round 3, MINOR) — takes a bare `{genuineContributorKeys?}` shape (every real
 *  entry already satisfies it) so a caller folding in just ONE new key can pass a synthetic object
 *  instead of hand-rolling the absorbing check inline. */
function unionGenuineContributorKeysAbsorbing(all: readonly { genuineContributorKeys?: string[] }[]): string[] | undefined {
  if (all.some((e) => e.genuineContributorKeys === undefined)) return undefined;
  const keys = [...new Set(all.flatMap((e) => e.genuineContributorKeys ?? []))];
  return keys;
}

/** The two literal `branch` strings this module writes into every GENERIC placeholder entry it mints
 *  itself (never a real raise) — centralized so every call site shares the exact text, and so
 *  {@link isPlaceholderEntryShape} can recognize a LEGACY placeholder final/tmp written before the
 *  `placeholder` field existed (round-1/main code), by branch text alone, with no risk of misfiring on a
 *  genuine entry: a real git branch name cannot contain a space or a `(` (`git check-ref-format` rejects
 *  both), so neither string can ever be an actual branch someone raised a quarantine for.
 *
 * @decision 92c645cc (round 2) — do not inline either string at a new call site; reuse these consts, or a
 * hand-copied drift between two call sites reopens the exact gap the branch-text fallback exists to close. */
export const PLACEHOLDER_BRANCH_CORRUPT = "(unknown — corrupt boot-time latch)";
export const PLACEHOLDER_BRANCH_UNRESOLVED = "(unknown — boot could not resolve which repo/branch this protects)";
/** @decision 702b4241 — never conflate this with {@link PLACEHOLDER_BRANCH_CORRUPT}: "could not read"
 *  (EACCES/EMFILE/...) and "read and found bad" are different facts with different safe actions. */
export const PLACEHOLDER_BRANCH_UNREADABLE = "(unknown — boot found this latch unreadable, not corrupt)";

/** `true` for an in-memory {@link MergeQuarantineEntry} (via its own `placeholder` field) OR a raw,
 *  not-yet-validated parsed-JSON object (via the legacy branch-text fallback — see the consts' own doc
 *  comment for why that fallback can never misfire on a real entry). */
function isPlaceholderEntryShape(parsed: { placeholder?: unknown; branch?: unknown }): boolean {
  return parsed.placeholder === true || parsed.branch === PLACEHOLDER_BRANCH_CORRUPT || parsed.branch === PLACEHOLDER_BRANCH_UNRESOLVED
    || parsed.branch === PLACEHOLDER_BRANCH_UNREADABLE;
}

/** @decision 702b4241 (round 2) — `true` ONLY for card 702b4241's own synthetic boot-minted placeholder
 *  (never a genuine raise, and never the CORRUPT/UNRESOLVED siblings) — the one shape {@link
 *  reconcileMarkedBasenameBeforeWrite}'s re-ingestion branch must act on. */
function isUnreadablePlaceholderEntry(entry: MergeQuarantineEntry): boolean {
  return entry.placeholder === true && entry.branch === PLACEHOLDER_BRANCH_UNREADABLE;
}

/** @decision 702b4241 (round 2) — do not fold this into PASS 1/1b/safety-tmp's own inline parses (each
 *  is independently decision-anchored); this is a deliberate, narrow duplication for ONE new caller,
 *  {@link reconcileMarkedBasenameBeforeWrite}'s re-ingestion branch, not a shared-helper refactor. */
function latchEntryFromParsedRecord(parsed: Record<string, unknown> & { repoPath: string; branch: string; reason: string }): MergeQuarantineEntry {
  const tokens = Array.isArray(parsed.tokens) && parsed.tokens.length > 0 && parsed.tokens.every((t): t is string => typeof t === "string")
    ? parsed.tokens
    : [typeof parsed.token === "string" ? parsed.token : randomUUID()];
  return {
    repoPath: parsed.repoPath, branch: parsed.branch, reason: parsed.reason,
    opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
    enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
    tokens,
    orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
      ? parsed.orphanLatchFiles : undefined,
    resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
    resolvedKeys: parseResolvedKeysField(parsed as { resolvedKeys?: unknown }),
    // @decision 3be11be4 (Round 3) — carry a persisted `identityAtRaise` back in, same reason as every
    // other raise-time-frozen field read here; `undefined` on a LEGACY (pre-this-card) latch is correct
    // and intended — see that field's own doc comment for the fail-closed posture this preserves.
    identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
    // @decision 6de79dc0 — carry `genuineContributorKeys` forward too, same reason as `identityAtRaise`
    // just above — `undefined` on an entry predating this card is correct (triggers the broad fallback).
    genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
      ? parsed.genuineContributorKeys : undefined,
    contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.contributorRepoPaths : undefined,
    // @decision 3b1944b6 (Round 4) — same carry-forward as `contributorRepoPaths` just above, for this
    // field's own sticky history — see its own doc comment for why dropping it silently reopens a
    // second-clear bug.
    reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.reducedContributorRepoPaths : undefined,
    provenanceUnknown: parsed.provenanceUnknown === true ? true : undefined,
    provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
  };
}

const activeQuarantines = new Map<string, MergeQuarantineEntry>();

/** @decision 1de37538 — a late-bound, LIVE-called (never snapshotted) registered-repo-paths provider,
 *  so Step B can share PASS 1's own registered-identity predicates without a db/registry import. See
 *  the decision record for why this seam, not threading the list through every runtime caller. */
let registeredRepoPathsProvider: (() => string[]) | null = null;

/** Set (or, with `null`, clear) the live registered-repo-paths provider — call ONCE, at boot, from
 *  index.ts, beside the existing `db.listAllRegisteredRepoPaths()` boot call. Never call this from a
 *  test or from any other runtime site; the provider is a boot-time wiring concern only. */
export function setRegisteredRepoPathsProvider(fn: (() => string[]) | null): void {
  registeredRepoPathsProvider = fn;
}

/** Reads the provider LIVE, every call — never cached. Returns `[]` (today's pre-1de37538 behavior,
 *  fail-OPEN on the clear-by-id refusal surface only — this never affects the primary blocking guarantee
 *  either way) when no provider is set, or when the set provider throws. */
function liveRegisteredRepoPaths(): string[] {
  if (!registeredRepoPathsProvider) return [];
  try {
    return registeredRepoPathsProvider();
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] registeredRepoPathsProvider threw (${(e as Error).message}) — treating this call as having no registered repos known (fail toward the pre-1de37538 behavior, never toward a stricter refusal).`);
    return [];
  }
}

/** Dedup set for {@link wouldOverwriteDifferentUnresolvableOccupant}'s own refusal log — one entry per
 *  `<final path>|<occupant identity>` pair, so a query repeated many times over one process's lifetime
 *  logs the refusal ONCE, not once per query. Never cleared mid-process; a fresh process (reboot) starts
 *  fresh. */
const loggedDegradedOccupantRefusals = new Set<string>();

/** One {@link reenterMergeQuarantinesAtBoot} PASS 1 entry that could NOT be key-verified at all — no
 *  `resolvedKey` to dual-arm under (a pre-7673d096 latch), AND the registered path was unresolvable at
 *  load time. Arming it under the one key computed THEN (an existing-ancestor fallback, while absent)
 *  would enforce against a key a later remount in the SAME boot will never actually produce — instead it
 *  sits here, out of `activeQuarantines` entirely, and {@link activeMergeQuarantineFor} re-resolves it
 *  lazily on every query — matched by stored identity first (never a blind key recompute), then, only once
 *  this entry's OWN path genuinely resolves again, by a real (not coincidental) walked key (round 7).
 *
 *  `sourceFile` (the on-disk filename, not a full path, this entry was loaded from — PASS 1 deliberately
 *  never migrates/deletes it while pending, since its key can't be verified) lets a later clear OR a
 *  successful graduation ({@link activeMergeQuarantineFor}) clean it up explicitly, rather than leaving it
 *  to resurrect the quarantine on a later boot (round 2 finding 1).
 */
interface PendingUnresolvedQuarantine {
  entry: MergeQuarantineEntry;
  sourceFile: string;
  /**
   * @decision 882d6cff (Follow-up c755eac8) — set only where boot minted this pending BECAUSE `sourceFile` failed to read/parse;
   * in-memory, never serialized, never inferred from `entry`'s shape. A replaced wrapper loses it
   * (fails toward silence, see {@link sharedPendingLatchReferencersFor}).
   */
  sharedCorruptLatch?: true;
}
let pendingUnresolvedQuarantines: PendingUnresolvedQuarantine[] = [];

/**
 * @decision 63e49ee2 (round 5) — a fresh READ or a detector `"none"` never un-keeps a basename, from
 * ANY caller, ANY identity comparison — only a durable overwrite-by-rename or copy-aside may. See the
 * decision record's "Round 5"; the THREE call sites that may `.delete()` are each tagged with this id.
 */
const keptUnreadableLatchFiles = new Set<string>();

/**
 * @decision 702b4241 (round 4) — every synthetic `randomUUID()` {@link divertUnreadableBootLatch} ever
 * minted — never returned to a real caller, so it must be filtered from any later union (see the
 * decision record's "Round 4" section).
 */
const unreadablePlaceholderTokens = new Set<string>();

/**
 * Every token THIS PROCESS has deliberately cleared, keyed by token, mapped to the SET of
 * {@link directPathIdentity}-normalized identities whose own clear tombstoned it — populated EXCLUSIVELY
 * by {@link tombstoneIfNotSurviving} (round 4; never add to this `Map` directly from any other site —
 * see that function's own doc for why). Tokens are random v4 UUIDs, minted once by
 * {@link enterMergeQuarantine} and never re-minted for a different raise — so membership here can never
 * produce a false positive against a later, unrelated raise OF THE SAME IDENTITY.
 *
 * @decision 8bc779f0 (round 3) — a bare `Set<string>` let Y's clear tombstone a token that also bleeds
 * (`398f476c`/`f575cebf`) into X's own record, wrongly excluding it there too; every reader now requires
 * the record's own identity and only honors a tombstone attributed to that SAME identity.
 *
 * Subtracted from every union of ON-DISK tokens ({@link reconcileMarkedBasenameBeforeWrite}, and so
 * transitively {@link foldInOnDiskTokensIfMarked}) so a STALE copy of `final`'s own bytes — written
 * before this process's own clear durably removed the token, then read back by a LATER reconciliation —
 * can never resurrect a token this process already knows is gone FOR THAT SAME IDENTITY.
 *
 * In-memory only, reset on a reboot. **Corrected (card `d2592cd5`): the "safe" claim that used to follow
 * here was FALSE for a reboot specifically** — "a genuinely-destroyed token's own durable write already
 * removed it from disk before the process exited" assumes exactly ONE on-disk record per identity; an
 * unresolvable identity can have SEVERAL independent records (a primary latch plus a stranded/orphan tmp
 * sibling), and a token durably removed from only ONE of them still durably survives, untouched, on a
 * SIBLING's own stale bytes — a reboot re-reads that sibling fresh and resurrects it. See {@link
 * loadClearedTokensTombstoneFileAtBoot} for the durable twin that closes this: it seeds this very map
 * from a reboot-surviving sidecar BEFORE any latch file is read, so the claim below is restored, but only
 * because of that seeding — never assume it holds on a process that skipped it.
 *
 * @decision 8db913e2 (round 3, CR2 B1) — closes the fail-closed resurrection the round-2 chokepoint union
 * introduced: a partial clear's own cleared token could be read back from a STALE pre-clear copy of
 * `final` by a LATER reconciliation, even after this process's own durable write had already removed it.
 *
 * @decision 0d3b64c6 (round 2, B1) — TWO NAMESPACES, never one shared `Set`: a reader matches `direct(X)`
 * ONLY against `.direct` and `literal(X)` ONLY against `.literal`, never cross-namespace, or a path whose
 * direct form equals a different identity's own literal form wrongly matches. See the decision record.
 *
 * @decision 0d3b64c6 (round 4, SUPERSEDED round 6) — round 4 made `.literal` a
 * `Map<literalKey, Set<directForm>>` to support a target-composition match; round 6 DELETED that outcome
 * (see {@link classifyLiteralGate}) — `.literal` is a plain `Set<literalKey>` again, by presence alone.
 */
const clearedTokens = new Map<string, { direct: Set<string>; literal: Set<string> }>();

/**
 * The DURABLE subset of {@link clearedTokens} — populated ONLY by {@link tombstoneDurablyIfConfirmed},
 * scoped to exactly the tokens+identity ITS OWN caller just confirmed durably, never by a bulk copy of
 * `clearedTokens` as a whole. `clearedTokens` itself holds every in-memory tombstone, INCLUDING one added
 * for a write that failed (`tombstoneIfNotSurviving` fires unconditionally, by design) — persisting that
 * whole map would durably tombstone a token nothing durable ever actually removed the moment ANY other,
 * unrelated call later confirms (card `d2592cd5`, fix round: reproduced RED as P1/P2 — a second identity's
 * successful clear made an earlier, gated-off token durable via the shared map). This set is this
 * module's own narrow, write-confirmed ledger — {@link persistClearedTokensTombstoneFile} serializes
 * ONLY this, never `clearedTokens`.
 *
 * Also seeded (additively, never destructively) by {@link loadClearedTokensTombstoneFileAtBoot} — every
 * token read back from the sidecar file was, by construction, already durably confirmed by some earlier
 * process, so a later persist in THIS process must not drop it simply because this process never
 * re-confirmed it itself.
 *
 * @decision d2592cd5 (fix round) — never populate this from `clearedTokens` in bulk; only ever via
 * `tombstoneDurablyIfConfirmed`'s own narrow, per-call token+identity set, or the boot-load union above.
 */
const durablyTombstonedTokens = new Map<string, { direct: Set<string>; literal: Set<string> }>();

/**
 * Guards {@link loadClearedTokensTombstoneFileAtBoot} against running more than once per process — see
 * that function's own doc for why a second, mid-process call must never wipe what this process has
 * genuinely accumulated since its real boot.
 *
 * @decision d2592cd5 (Follow-up, three-original-sites round) — `reenterMergeQuarantinesAtBoot` has
 * exactly ONE production caller (`index.ts`, once per process), but the test corpus calls it MANY times
 * per module instance as a cheap re-scan; without this flag, each such call wipes `clearedTokens`.
 */
let clearedTokensTombstoneLoadedThisBoot = false;

/**
 * @decision sha:e5cb5b80 (round 4, CR3 BLOCKER 1) — THE ONE place any token is ever added to
 * {@link clearedTokens}; every clear site calls this, never `clearedTokens.add` directly.
 *
 * For each of `tokens`, tombstones it ONLY IF, at the moment this is called, (a) NO surviving record —
 * active OR pending — still holds it, scanning the CURRENT, live state of
 * `activeQuarantines`/`pendingUnresolvedQuarantines`, AND (b) none of `touchedFinalBasenames` — every
 * physical final this clear's own write path touched for the entry/entries being cleared — is STILL
 * marked {@link keptUnreadableLatchFiles} right now. The caller MUST call this AFTER every one of its
 * own mutations to both in-memory structures is already applied (deletes, splices, in-memory rebuilds)
 * — never before, and never speculatively from a bare "this entry occupies the key being cleared" lookup.
 *
 * (a) alone is what makes this safe for a clear that ends up durably PROTECTING a foreign (or even the
 * SAME) occupant's content elsewhere (copied aside, a sibling pending record, a dual-tracked twin)
 * rather than genuinely destroying it — CR3's own Y repro, step (1): a clear's own `finalProtectOk`
 * "safe to unlink" branch can still mean "copied aside, still enforced", not "gone".
 *
 * (b) covers the DIFFERENT shape (a), alone, cannot see — CR3's own Y repro, step (3): a clear can also
 * KEEP a final because a READ failed (never confirming whose content it holds, never copying anything
 * aside, never creating any new record for (a) to find) — the in-memory entry is evicted regardless, so
 * (a)'s scan alone would wrongly conclude "nothing surviving" and tombstone content that is still
 * physically, unconfirmed, sitting at that exact kept file. This is the documented "kept until a reboot
 * or a later successful read" residual (`63e49ee2`) — ACCEPTED as fail-closed, never changed by this
 * card: see the decision record's own Round 4 "Accepted residual" note.
 *
 * A BY-TOKEN clear ({@link clearActiveEntryTokenAtKey}/{@link clearTokenFromPendingIndices}) still goes
 * through this SAME helper, passing no `touchedFinalBasenames` of its own — calling it right after that
 * clear's own in-memory token-removal (before arming any write) already makes scan (a) correctly find
 * nothing surviving (tokens are process-unique UUIDs). **Corrected (Follow-up `8db913e2`/`d6efbc9b`):**
 * this is NOT true of every by-token call site, though — `clearActiveEntryTokenAtKey`'s own last-token
 * branch (the owner's last outstanding token) hands off entirely to {@link clearMergeQuarantineByKey},
 * which DOES pass `touchedFinalBasenames` for its own, unrelated reasons. That delegated call's own
 * tombstone attempt is correctly gated by (b) for the PHYSICAL FINAL it's deciding whether to destroy —
 * but the owner's RELEASE of `token` is a separate fact that must land regardless of what (b) decides
 * about the final, so that branch makes a SECOND, unconditional call here (no touched list) right after,
 * tombstoning `token` itself unconditionally on top of the shared, gated call. This is still not a
 * special case of the single invariant above — it is the single invariant, applied twice, to two
 * different questions ("is the final destroyed" vs. "is the owner's own token gone").
 *
 * @decision 8bc779f0 (round 3) — `clearingIdentity` REQUIRED, no default: normalized HERE via
 * {@link directPathIdentity}.
 *
 * @decision 0d3b64c6 (round 2, S1) — `clearingIdentity` MUST be the RAW `repoPath`, never a value a
 * caller already normalized — `literalRepoPathKey(directPathIdentity(p))` collapses to the direct form
 * itself, discarding the one raw spelling the literal namespace exists to capture. See the decision record.
 *
 * @decision 0d3b64c6 (SF1) — scan (a) is scoped to the CLEARING identity's own entries, never global: a
 * tombstone under A is only ever consulted by a reader that itself declares A, so a DIFFERENT identity B
 * still holding this token has nothing for A's tombstone to protect. See the decision record.
 *
 * @decision 0d3b64c6 (SF2 / round 2 B1) — attributed under BOTH {@link directPathIdentity} AND {@link
 * literalRepoPathKey} of `clearingIdentity`, each into its OWN namespace on {@link clearedTokens} — never
 * one shared set. See the decision record.
 *
 * @decision 0d3b64c6 (round 4, SUPERSEDED round 6) — round 4 stored, per literal key, the set of
 * `identity` (direct) forms seen at clear time, to support a target-composition match. Round 6 deleted
 * that match outcome — `.literal` is a plain presence set again; see {@link classifyLiteralGate}.
 */
function tombstoneIfNotSurviving(tokens: string[], clearingIdentity: string, touchedFinalBasenames: string[] = []): void {
  if (tokens.length === 0) return;
  if (touchedFinalBasenames.some((b) => keptUnreadableLatchFiles.has(b))) return;
  const identity = directPathIdentity(clearingIdentity);
  const surviving = new Set<string>();
  for (const entry of activeQuarantines.values()) { if (directPathIdentity(entry.repoPath) !== identity) continue; for (const t of entry.tokens) surviving.add(t); }
  for (const p of pendingUnresolvedQuarantines) { if (directPathIdentity(p.entry.repoPath) !== identity) continue; for (const t of p.entry.tokens) surviving.add(t); }
  const literalIdentity = literalRepoPathKey(clearingIdentity);
  for (const t of tokens) {
    if (surviving.has(t)) continue;
    const owners = clearedTokens.get(t);
    if (owners) { owners.direct.add(identity); owners.literal.add(literalIdentity); } else clearedTokens.set(t, { direct: new Set([identity]), literal: new Set([literalIdentity]) });
  }
}

/**
 * A DURABLE (reboot-surviving) echo of {@link clearedTokens}. The in-memory map's own doc comment
 * ("in-memory only, reset on a reboot — safe: ... a genuinely-destroyed token's own durable write
 * already removed it from disk") is FALSE exactly when an unresolvable identity has MULTIPLE independent
 * on-disk records (a primary latch plus a stranded/orphan tmp sibling tracked via `orphanLatchFiles`) and
 * only ONE of them received the durable write that removed a token — the sibling's stale copy survives
 * untouched on disk, and a reboot (which reconstructs each on-disk record independently, with no
 * in-memory tombstone to consult — `reenterMergeQuarantinesAtBoot` runs once per process, before this
 * module's own in-memory structures can hold anything) re-counts the already-cleared token as outstanding
 * again.
 *
 * This durable form lives OUTSIDE {@link MERGE_QUARANTINE_DIR} entirely — a sibling of it, directly under
 * `LOOM_HOME` — rather than inside it. Not merely named to dodge a `.json` pattern: several existing
 * tests (and, in production, several existing sweeps) diff `MERGE_QUARANTINE_DIR`'s own raw directory
 * listing to find "whatever just changed" — living outside it is what makes this structurally invisible
 * to every one of them, present or future, by construction, with no per-scan exclusion to maintain.
 *
 * @decision d2592cd5 — never move this sidecar back inside `MERGE_QUARANTINE_DIR` — a test or sweep that
 * diffs that directory's own raw listing would start seeing it as "whatever just changed" there.
 */
const CLEARED_TOKENS_TOMBSTONE_BASENAME = "merge-quarantine-cleared-tokens.dat";

/**
 * Hard CAP on {@link durablyTombstonedTokens}' own size (and so, directly, on the durable sidecar's
 * size): once exceeded, the OLDEST entries (Map iteration order is insertion order; nothing in this
 * module ever re-inserts an existing key, so this is genuinely oldest-first) are evicted before the next
 * persist. This is the ONLY bound on the sidecar's growth over an arbitrarily long daemon uptime — a
 * disk-verified, per-identity prune was found unsafe (a later same-process operation can legitimately
 * reintroduce stale content for an identity that looked fully-lifted moments earlier) and deleted rather
 * than kept unused; see the cap-only argument in the `d2592cd5` decision record.
 *
 * @decision d2592cd5 — evicting an old entry only reverts that ONE token to the pre-existing, already-
 * reviewed, fail-closed (over-blocking, never fail-open) behavior; never read as unsafe. Eviction here
 * must NEVER touch the live, in-memory {@link clearedTokens} map — only the durable echo.
 */
const CLEARED_TOKENS_TOMBSTONE_MAX_ENTRIES = 5000;

function clearedTokensTombstonePath(): string {
  return path.join(LOOM_HOME, CLEARED_TOKENS_TOMBSTONE_BASENAME);
}

/**
 * Serializes the CURRENT {@link durablyTombstonedTokens} map to its durable sidecar — NEVER
 * {@link clearedTokens} itself, which also holds a token tombstoned for a write that FAILED (see
 * `durablyTombstonedTokens`'s own doc for the fail-open this card closes) — via the SAME write-tmp-then-
 * rename durability discipline every other latch write in this module uses — the tmp name also carries
 * no `.json.tmp-` substring, so it is equally invisible to every scan (see {@link
 * CLEARED_TOKENS_TOMBSTONE_BASENAME}'s own doc). Enforces {@link CLEARED_TOKENS_TOMBSTONE_MAX_ENTRIES}
 * (oldest-first) before writing. Best-effort: catches and logs any failure, NEVER throws — a failed write
 * here only means this reboot-persistence step didn't happen for whatever is currently in
 * `durablyTombstonedTokens`; every existing in-memory safety net (and every on-disk record itself) is
 * completely unaffected either way, so this can only leave the pre-existing, already-reviewed, fail-closed
 * (over-blocking, never fail-open) behavior exactly as it was — never worse. @decision d2592cd5
 */
function persistClearedTokensTombstoneFile(): void {
  try {
    while (durablyTombstonedTokens.size > CLEARED_TOKENS_TOMBSTONE_MAX_ENTRIES) {
      const oldest = durablyTombstonedTokens.keys().next();
      if (oldest.done) break;
      durablyTombstonedTokens.delete(oldest.value);
    }
    const obj: Record<string, { direct: string[]; literal: string[] }> = {};
    for (const [token, owners] of durablyTombstonedTokens) {
      obj[token] = { direct: [...owners.direct], literal: [...owners.literal] };
    }
    const final = clearedTokensTombstonePath();
    const tmp = `${final}.writing-${process.pid}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    fs.mkdirSync(LOOM_HOME, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
    fs.renameSync(tmp, final);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] could not durably persist the cleared-tokens tombstone file: ${(e as Error).message} — a reboot before this is fixed will not see this process's own cleared token(s), so a stale sibling on-disk record for the SAME identity may re-count one as outstanding again (over-blocking; never a false lift — the SAME posture every other durable-write failure in this module already accepts).`);
  }
}

/**
 * Reads the durable cleared-tokens tombstone file and UNIONS it into BOTH the in-memory
 * {@link clearedTokens} map (so this process's own runtime checks see it) AND {@link
 * durablyTombstonedTokens} (so a LATER persist in this process never drops it — every token read back
 * here was, by construction, already durably confirmed by some earlier process) — ADDITIVE ONLY, never a
 * `.clear()`-then-reseed on either map, and never gated on either being empty. A real production process
 * calls this exactly once, genuinely before either map can hold anything else, so additive-vs-destructive
 * makes no observable difference there. It is NOT equally safe to assume mid-process:
 * `reenterMergeQuarantinesAtBoot` (this function's only caller) has exactly one PRODUCTION call site, but
 * the test corpus calls it many times per module instance, including AFTER real in-process clears have
 * already populated `clearedTokens` with tokens the sidecar file was never told about (no durable write
 * happened for them) — a destructive reseed there wiped already-correct in-memory state, confirmed as a
 * real regression (card `d2592cd5`, three-original-sites round). Additive-only is also guarded against
 * running more than once per process via `clearedTokensTombstoneLoadedThisBoot`, purely to avoid a wasted
 * disk read on a repeat call — never for correctness, since a repeat read can only ever add entries, never
 * remove one. FAIL-CLOSED on read: missing (ENOENT — the ordinary case, nothing has ever been durably
 * tombstoned yet), unreadable, or unparsable all mean "nothing (further) durably tombstoned" — never a
 * crash, and never treated as proof of anything beyond what it actually, successfully parsed. This can
 * only make boot MORE conservative (more tokens still counted outstanding), never less.
 *
 * @decision d2592cd5 (Follow-up, three-original-sites round; fix round) — never reintroduce
 * `clearedTokens.clear()` here (now also covering `durablyTombstonedTokens`): a mid-process boot-rescan
 * must never discard an already-correct in-memory tombstone the sidecar file was never told about.
 */
function loadClearedTokensTombstoneFileAtBoot(): void {
  if (clearedTokensTombstoneLoadedThisBoot) return;
  clearedTokensTombstoneLoadedThisBoot = true;
  let raw: string;
  try {
    raw = fs.readFileSync(clearedTokensTombstonePath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] boot-time cleared-tokens tombstone file could not be read (${(e as Error).message}) — proceeding as if NOTHING is durably tombstoned yet (fail-closed: this can only make boot MORE conservative, never less).`);
    }
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] boot-time cleared-tokens tombstone file is corrupt (${(e as Error).message}) — proceeding as if NOTHING is durably tombstoned yet (fail-closed: this can only make boot MORE conservative, never less).`);
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  for (const [token, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const direct = (value as { direct?: unknown }).direct;
    const literal = (value as { literal?: unknown }).literal;
    if (!Array.isArray(direct) || !direct.every((d): d is string => typeof d === "string")) continue;
    if (!Array.isArray(literal) || !literal.every((l): l is string => typeof l === "string")) continue;
    // @decision d2592cd5 (Follow-up, three-original-sites round) — UNION onto any already-live entry for
    // this exact token, never a bare `.set()` overwrite — additive-only (see this function's own doc).
    const existing = clearedTokens.get(token);
    clearedTokens.set(token, {
      direct: existing ? new Set([...existing.direct, ...direct]) : new Set(direct),
      literal: existing ? new Set([...existing.literal, ...literal]) : new Set(literal),
    });
    // @decision d2592cd5 (fix round) — same additive union, onto the durable-echo map too: a token read
    // back from the sidecar is already durably confirmed, so a later persist in THIS process must not
    // drop it just because this process never itself called `tombstoneDurablyIfConfirmed` for it.
    const existingDurable = durablyTombstonedTokens.get(token);
    durablyTombstonedTokens.set(token, {
      direct: existingDurable ? new Set([...existingDurable.direct, ...direct]) : new Set(direct),
      literal: existingDurable ? new Set([...existingDurable.literal, ...literal]) : new Set(literal),
    });
  }
}

/**
 * TEST-ONLY: wipes the in-memory {@link clearedTokens} map, {@link durablyTombstonedTokens}, AND the
 * durable sidecar file on disk (best-effort; a failed unlink is swallowed exactly like every other
 * best-effort durable-write cleanup in this module), and un-arms `clearedTokensTombstoneLoadedThisBoot`
 * so the NEXT `reenterMergeQuarantinesAtBoot` call genuinely re-reads (now genuinely empty) fresh rather
 * than resurrecting the wiped-in-memory state from the UNtouched file. All three are required — wiping
 * only the maps leaves the file to re-seed the exact same entries right back in on the next boot-rescan;
 * wiping only the file leaves the in-memory maps correctly populated but silently diverging from what's
 * durable. {@link loadClearedTokensTombstoneFileAtBoot} is deliberately additive-only now (see its own
 * doc) — a test that needs to pretend its own prior, artificial setup clear never happened (e.g. a
 * relocate/clear/restore fixture trick) must reset this explicitly, never lean on a mid-process boot-
 * rescan to do it as a side effect. Never imported by `index.ts` — the `TestOnly` suffix is load-bearing
 * (see `clearTokenFromPendingIndicesTestOnly`'s own doc for the identical rationale).
 *
 * @decision d2592cd5 (Follow-up, three-original-sites round) — a test needing a clean `clearedTokens`
 * slate calls this directly; never make the real boot-rescan path destructive again to serve it. (Fix
 * round) Extended to cover `durablyTombstonedTokens` too — see this function's own doc.
 */
export function resetClearedTokensTestOnly(): void {
  clearedTokens.clear();
  durablyTombstonedTokens.clear();
  clearedTokensTombstoneLoadedThisBoot = false;
  try {
    fs.rmSync(clearedTokensTombstonePath(), { force: true });
  } catch {
    // best-effort — same posture as every other durable-write cleanup in this module.
  }
}

/**
 * A single durable-tombstone decision `clearMergeQuarantineByToken` has deferred rather than written
 * immediately. `nonFailureOk` is that site's own already-computed foreign-co-occupant/disk-scan verdict
 * (any LOCAL write-failure the site itself already knows about is folded in here too — see each push
 * site's own comment); it is never re-derived at push time. The final decision, made once after every
 * phase of the public call has settled (see {@link decideDeferredTombstones}), additionally ANDs in
 * `!writeFailedIdentitiesThisCall.has(identity)` AND a FRESH re-derivation of the same physical-holder
 * scan each push site already ran.
 *
 * @decision d2592cd5 (3rd fix round, card 3d4467cf) — see `clearMergeQuarantineByToken`'s own doc for why
 * a write failure discovered in ANY phase of one call must withhold EVERY job sharing its identity.
 *
 * @decision d2592cd5 (round 4, card 3d4467cf) — `nonFailureOk` is PUSH-TIME only; {@link
 * decideDeferredTombstones} ALSO re-derives the physical-holder check fresh at DECIDE time — a delete/
 * unlink failure that never reaches `writeFailedIdentitiesThisCall` can otherwise slip through unseen.
 */
type DeferredTombstoneJob = { identity: string; tokens: string[]; repoPath: string | string[]; nonFailureOk: boolean };

/**
 * The DURABLE twin of {@link tombstoneIfNotSurviving} — call ONLY when the caller's own clearing WRITE
 * for `tokens` under `clearingIdentity` has ITSELF been durably confirmed to succeed. Never gate this on
 * the generic "nothing survives in memory" check `tombstoneIfNotSurviving` already runs unconditionally
 * (that check ALSO fires when the caller's own underlying write FAILED — by design, see e.g.
 * `clearTokenFromPendingIndices`'s own "never a false lift" comments) — persisting a durable tombstone
 * there would let a LATER reboot subtract a token that NOTHING durable ever actually removed, which is a
 * genuine fail-open regression this gate exists to prevent.
 *
 * `clearingIdentity` accepts either ONE raw repoPath spelling, or (for a caller whose single clear spans
 * several distinct raw spellings for the same normalized identity — e.g. `clearMergeQuarantineLatchFile`'s
 * own per-bucket loop) an array of them; EVERY raw spelling passed gets its own `.literal` attribution,
 * exactly mirroring `tombstoneIfNotSurviving`'s own per-raw-spelling loop at that same call site, but the
 * underlying file is written exactly ONCE regardless of how many spellings were passed.
 *
 * `tokens`+`clearingIdentity` are added ONLY to {@link durablyTombstonedTokens} — the narrow, write-
 * confirmed ledger {@link persistClearedTokensTombstoneFile} actually serializes — NEVER by copying the
 * whole {@link clearedTokens} map (which also holds tokens tombstoned in-memory for a write that FAILED,
 * via `tombstoneIfNotSurviving`'s own unconditional firing). Copying the whole map was this card's own
 * CRITICAL bug (fix round): any later, UNRELATED confirmed clear would durably persist every gated-off
 * token sitting in `clearedTokens` too, the instant `persistClearedTokensTombstoneFile` ran — reproduced
 * RED as Scenarios P1/P2 (a second identity's own successful `clearByToken` making an earlier, write-
 * failed token durable across a reboot).
 *
 * @decision d2592cd5 (fix round) — never call this unconditionally; a false `durablyConfirmed` must skip
 * the write, AND it must only ever ADD the tokens/identity THIS call was given — never bulk-copy
 * `clearedTokens`.
 */
function tombstoneDurablyIfConfirmed(durablyConfirmed: boolean, tokens: string[], clearingIdentity: string | string[]): void {
  if (!durablyConfirmed) return;
  if (tokens.length === 0) return;
  const rawIdentities = Array.isArray(clearingIdentity) ? clearingIdentity : [clearingIdentity];
  if (rawIdentities.length === 0) return;
  for (const raw of rawIdentities) {
    const identity = directPathIdentity(raw);
    const literalIdentity = literalRepoPathKey(raw);
    for (const t of tokens) {
      const owners = durablyTombstonedTokens.get(t);
      if (owners) { owners.direct.add(identity); owners.literal.add(literalIdentity); } else durablyTombstonedTokens.set(t, { direct: new Set([identity]), literal: new Set([literalIdentity]) });
    }
  }
  persistClearedTokensTombstoneFile();
}

/**
 * THE single place every deferred durable-tombstone decision in {@link clearMergeQuarantineByToken} (and
 * its {@link clearTokenFromPendingIndicesTestOnly} seam) is actually made — called ONCE, after every
 * phase of the public call has fully settled, never per-phase and never mid-call.
 *
 * @decision d2592cd5 (round 4, card 3d4467cf, Code Review `b23c7ad9`) — re-derives the SAME physical-
 * holder scan fresh, never trusting `job.nonFailureOk` (a push-time snapshot) alone — a delete/unlink
 * failure that never reaches `writeFailedIdentitiesThisCall` can otherwise slip a sibling job through.
 *
 * This is STRICTLY fail-closed on top of the two push-time conditions — ANDing a third, freshly-re-read
 * check can only ever turn a `true` into a `false`, never the reverse. Never AND in anything the foreign-
 * co-occupant backstop deliberately overrides (`anyReferencing`/`latchKept`/`contentKeptRepoPaths`,
 * G1/G2) — this helper re-derives ONLY the identity-scoped physical check every push site already ran.
 */
function decideDeferredTombstones(jobs: readonly DeferredTombstoneJob[], writeFailedIdentitiesThisCall: ReadonlySet<string>): boolean {
  // @decision 1be24e71 — returns whether ANY job's tombstone was withheld: a reboot may then re-arm a token this call
  // lifted in memory, so `clearMergeQuarantineByToken` must report `durable:false`; never drop this signal.
  let anyWithheld = false;
  for (const job of jobs) {
    const stillOk = job.nonFailureOk
      && !writeFailedIdentitiesThisCall.has(job.identity)
      && !identityHasAnyPhysicalRecordHoldingToken(job.identity, job.tokens, trackedBasenamesForIdentity(job.identity));
    if (!stillOk && job.tokens.length > 0) anyWithheld = true;
    tombstoneDurablyIfConfirmed(stillOk, job.tokens, job.repoPath);
  }
  return anyWithheld;
}

/**
 * Every filename shape this module itself writes a latch record under: a `.json` final (canonical,
 * `pending-<hash>`, or a collision name), an ordinary `.json.tmp-<pid>[-<hex>]` residue of one, or a
 * `.json.tmp-safety-<pid>-<hex>` safety residue. A hand-placed name outside these (e.g. `<hash>.json.tmp-foo`)
 * is ignored by boot, so the physical-record re-verifications below must not let it withhold a tombstone.
 */
function isPhysicalLatchRecordName(f: string): boolean {
  return f.endsWith(".json") || isTmpResidueFilename(f, true);
}

/**
 * Re-verifies BY CONTENT that no physical latch record file left in `MERGE_QUARANTINE_DIR`
 * right now still names `identity` — the last-chance guard a PENDING-tier identity-wide clear needs
 * before durably tombstoning, because a wholly separate on-disk sibling for the same identity (one never
 * folded into this entry's own `orphanLatchFiles`, e.g. a `BlockedCoOccupant.alsoClear` kept file a prior,
 * unrelated clear call reported but never persisted anywhere this clear can see) is invisible to both
 * this clear's own sweep tracking AND every in-memory lookup — `identityHasOwnRecordAnywhere` only checks
 * `activeQuarantines`/`pendingUnresolvedQuarantines`, not disk. Fail-closed: a readdir/read/parse failure
 * returns `true` (treat as "still there"), never `false`.
 *
 * @decision d2592cd5 (Follow-up, AE scenario) — call this immediately before every `tombstoneDurablyIfConfirmed`
 * in the pending-branch clear paths; never trust `pendingAnyKept` alone for a PENDING-tier identity-wide
 * clear — it can only ever see what THIS clear's own sweep already tracked.
 */
function identityHasAnyPhysicalRecordOnDisk(identity: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(MERGE_QUARANTINE_DIR);
  } catch {
    return true;
  }
  for (const f of names) {
    if (!isPhysicalLatchRecordName(f)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, f), "utf8");
    } catch {
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const repoPath = isReadableLatchRecord(parsed) ? (parsed as { repoPath?: unknown }).repoPath : undefined;
    if (typeof repoPath === "string" && directPathIdentity(repoPath) === identity) return true;
  }
  return false;
}

/**
 * Every basename currently referenced IN MEMORY — a live armed-key final, a pending entry's own
 * `sourceFile`, or anyone's tracked `orphanLatchFiles` — by a record belonging to `identity`: the
 * "already accounted for" set a PARTIAL clear's own {@link identityHasAnyPhysicalRecordHoldingToken}
 * re-verification must exclude, so a legitimately-tracked (even if currently stale/write-failed) sibling
 * never defeats the durable tombstone. Call AFTER every in-memory mutation a clear makes is already
 * applied, right before its own tombstone decision — never before, or a basename this SAME call is about
 * to rewrite/retire would be wrongly excluded on the strength of its PRE-clear state.
 *
 * @decision d2592cd5 (Follow-up, three-original-sites round) — derive this fresh from live state rather
 * than hand-threading a written-basenames set through each clear path — a missed accumulation there
 * would silently reopen the exact over-blocking regression this helper exists to avoid.
 *
 * @decision d2592cd5 (round 4, card 3d4467cf) — called a SECOND time per job, fresh, by {@link
 * decideDeferredTombstones} (once per push-time site, once more at the final decide pass). The two calls
 * can legitimately disagree — a basename tracked at push time can be gone by decide time — on purpose.
 */
function trackedBasenamesForIdentity(identity: string): Set<string> {
  const basenames = new Set<string>();
  for (const [key, entry] of activeQuarantines) {
    if (directPathIdentity(entry.repoPath) !== identity) continue;
    basenames.add(path.basename(quarantinePathForKey(key)));
    for (const f of entry.orphanLatchFiles ?? []) basenames.add(f);
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (directPathIdentity(p.entry.repoPath) !== identity) continue;
    basenames.add(p.sourceFile);
    for (const f of p.entry.orphanLatchFiles ?? []) basenames.add(f);
  }
  return basenames;
}

/**
 * The TOKEN-AWARE twin of {@link identityHasAnyPhysicalRecordOnDisk} — safe to use at a PARTIAL (reduce)
 * clear, where a KNOWN, ALREADY-TRACKED sibling for the same identity (this entry's own written finals,
 * plus every basename in its own `orphanLatchFiles`) is expected to keep physically surviving; the bare
 * identity-only check would wrongly treat any such already-accounted-for survivor as a reason to skip the
 * durable tombstone, defeating this card's own core mechanism. `excludeBasenames` names every basename
 * this call's own tracking already accounts for; only an identity-matching file OUTSIDE that set, still
 * physically carrying one of `tokens` right now, is the genuine AE danger (a wholly separate, untracked
 * sibling) THIS SCAN alone can see. Fail-closed: a readdir/read/parse failure returns `true`.
 *
 * @decision d2592cd5 (fix round, card 3d4467cf, 2nd fix round) — CORRECTED: a tracked sibling "whose
 * rewrite just FAILED" is NOT "exactly what the tombstone exists to cover for" — this scan structurally
 * CANNOT see that case; every caller additionally ANDs in the call-scoped `writeFailedIdentitiesThisCall`.
 *
 * @decision d2592cd5 (Follow-up, three-original-sites round) — pass every basename this call's own
 * write/orphan tracking already accounts for as `excludeBasenames`: a known, tracked-but-stale sibling
 * must never itself defeat the tombstone (only a genuinely UNTRACKED one may).
 */
function identityHasAnyPhysicalRecordHoldingToken(identity: string, tokens: readonly string[], excludeBasenames: ReadonlySet<string>): boolean {
  if (tokens.length === 0) return false;
  let names: string[];
  try {
    names = fs.readdirSync(MERGE_QUARANTINE_DIR);
  } catch {
    return true;
  }
  for (const f of names) {
    if (excludeBasenames.has(f)) continue;
    if (!isPhysicalLatchRecordName(f)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, f), "utf8");
    } catch {
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isReadableLatchRecord(parsed)) continue;
    const repoPath = (parsed as { repoPath?: unknown }).repoPath;
    if (typeof repoPath !== "string" || directPathIdentity(repoPath) !== identity) continue;
    const onDiskTokens = readSurvivingOnDiskTokens(parsed as { tokens?: unknown; token?: unknown }, identity).raw;
    if (onDiskTokens.some((t) => tokens.includes(t))) return true;
  }
  return false;
}

/**
 * The boot-time twin of {@link readSurvivingOnDiskTokens}'s own in-process filtering — now meaningful
 * (previously a structural no-op per `8bc779f0`'s own "Do not", which this card's record explicitly
 * supersedes) because {@link loadClearedTokensTombstoneFileAtBoot} seeds `clearedTokens` before any boot
 * read runs. Never mutates `rawTokens`; returns a fresh array, possibly empty — a caller MUST treat an
 * empty result as "nothing left to arm for this file" (this module's own invariant: no live record ever
 * has zero tokens), never as a live record with an empty token list.
 *
 * @decision d2592cd5 — never arm a boot-time record with zero surviving tokens; skip it instead.
 */
function filterBootTombstonedTokens(rawTokens: string[], repoPath: string): string[] {
  return rawTokens.filter((t) => !tokenTombstonedForIdentity(t, repoPath));
}

/** Every `pendingUnresolvedQuarantines` index satisfying `pred` — never just the first (card 188b145f,
 *  round 2). Shared by {@link activeMergeQuarantineFor}'s lazy-graduation match cascade and
 *  {@link enterMergeQuarantine}'s own pending-merge branch: both used to `findIndex` a single match and
 *  consume only it, silently stranding every OTHER identity-matching pending entry forever (its own
 *  tokens invisible, its own sourceFile never folded in, the repo permanently duplicate-listed) whenever
 *  more than one existed for the same repo. Collecting every index here is what lets each caller union
 *  and consume all of them together in one step instead. */
function collectPendingIndices(pred: (p: PendingUnresolvedQuarantine) => boolean): number[] {
  return pendingUnresolvedQuarantines.reduce<number[]>((acc, p, i) => { if (pred(p)) acc.push(i); return acc; }, []);
}

/** Every `pendingUnresolvedQuarantines` index (excluding `excludeIndices`) whose own path currently
 *  resolves and whose `canonicalRepoLockKey` equals `key` — the SAME tier-3 predicate
 *  {@link activeMergeQuarantineFor}'s own three-tier cascade already trusts for graduation, applied here
 *  to absorb a SIBLING pending entry that the winning match never catches on its own identity (card
 *  `8a1bc2ef`): two separately-registered repo paths bound to ONE physical repo (card `7673d096` — e.g. a
 *  project at a repo's toplevel and another at one of its subdirs) collapse onto the same canonical key
 *  once both resolve, but each keeps its OWN `directPathIdentity`, so neither tier 1 nor tier 2 of that
 *  cascade — nor a bare `activeQuarantines.get(key)` hit, nor `enterMergeQuarantine`'s own
 *  `directPathIdentity`-only pending match — ever sees the other as a match. Selects indices ONLY — every
 *  caller must still route the result through {@link consumeMatchedPendingsIntoArmedEntry}, never splice
 *  or union anything here directly. */
function collectCrossTierSiblingIndices(key: string, excludeIndices: number[], excludedEntries?: ReadonlySet<MergeQuarantineEntry>): number[] {
  return collectPendingIndices((p) => !excludedEntries?.has(p.entry) && isRepoPathCurrentlyResolvable(p.entry.repoPath) && canonicalRepoLockKey(p.entry.repoPath) === key)
    .filter((i) => !excludeIndices.includes(i));
}

/** `true` iff `repoPath` currently resolves AND its OWN freshly-recomputed `canonicalRepoLockKey` equals
 *  `key` — i.e. `repoPath` is GENUINELY, currently verified to BE the repo at `key`, never merely "armed
 *  there" (card `8a1bc2ef`, round 2 — Code Review repro): an entry can occupy `key` via PASS 1's own
 *  degraded dual-arm fallback (its OWN `repoPath` unresolvable at boot, so `canonicalRepoLockKey` walked
 *  up to an ENCLOSING repo and dual-armed there) without `repoPath` ever having been confirmed to
 *  actually BE that enclosing repo. Absorbing a cross-tier sibling into such a receiver would merge a
 *  genuinely unrelated, still-pending quarantine into one that isn't verified to be at that key at all —
 *  gate every cross-tier absorb INTO an already-armed/already-raised entry on this check first. */
function isKeyVerifiedFor(repoPath: string, key: string): boolean {
  return isRepoPathCurrentlyResolvable(repoPath) && canonicalRepoLockKey(repoPath) === key;
}

/** @decision 1de37538 — hoisted to module scope, taking `registeredRepoPaths` as a parameter, so Step B
 *  can call the IDENTICAL predicate PASS 1 uses rather than re-implementing it. Pure hoist. */
function secondaryArmClaimsADifferentRegisteredIdentitysKey(entry: MergeQuarantineEntry, key: string, entryClaimIsTautological: boolean, registeredRepoPaths: string[]): boolean {
  return !entryClaimIsTautological
    && isRepoPathCurrentlyResolvable(entry.repoPath)
    && canonicalRepoLockKey(entry.repoPath) !== key
    && registeredRepoPaths.some((p) => isKeyVerifiedFor(p, key) && directPathIdentity(p) !== directPathIdentity(entry.repoPath));
}

/** @decision 1de37538 — see {@link secondaryArmClaimsADifferentRegisteredIdentitysKey}'s own doc; the
 *  SAME foreignness test, against the STANDING `prior` instead of the incoming `entry`. */
function priorHoldsKeyViaNonFreshClaimOnADifferentRegisteredIdentity(prior: MergeQuarantineEntry, key: string, registeredRepoPaths: string[]): boolean {
  return isRepoPathCurrentlyResolvable(prior.repoPath)
    && !isKeyVerifiedFor(prior.repoPath, key)
    && registeredRepoPaths.some((p) => isKeyVerifiedFor(p, key) && directPathIdentity(p) !== directPathIdentity(prior.repoPath));
}

/** Every PENDING entry whose own repoPath is CURRENTLY RESOLVABLE and genuinely, freshly
 *  canonically-keyed at `key` (same predicate as {@link collectCrossTierSiblingIndices}/{@link
 *  isKeyVerifiedFor}), excluding whichever entry shares `ownIdentityRepoPath`'s own {@link
 *  directPathIdentity} — i.e. a DIFFERENT, resolvable identity that right now genuinely owns this exact
 *  key, distinct from whatever is actually armed/matched there.
 *
 *  A bare latch id addressed at `key` cannot tell apart "clear the entry armed here" from "clear by the
 *  id this OTHER identity's own refusal happened to name, because this is what's blocking it" — both
 *  shapes produce the SAME id and, per {@link activeMergeQuarantineFor}'s own `direct`-wins-over-siblings
 *  tier, the SAME refusal text.
 *
 *  @decision 9a55fb90 — a non-empty result here means real ambiguity. Read via {@link
 *  ambiguousIdentitiesFor}/{@link ambiguousIdentitiesForLatchId} — the ONE shared predicate every
 *  refusal-text caller and clear-by-id itself use, so none can disagree about one given id. */
function canonicalSiblingsFor(key: string, ownIdentityRepoPath: string): PendingUnresolvedQuarantine[] {
  const ownIdentity = directPathIdentity(ownIdentityRepoPath);
  return pendingUnresolvedQuarantines.filter((p) =>
    isRepoPathCurrentlyResolvable(p.entry.repoPath) &&
    canonicalRepoLockKey(p.entry.repoPath) === key &&
    directPathIdentity(p.entry.repoPath) !== ownIdentity);
}

/**
 * Every OTHER repoPath that makes a bare latch id for `entry` (armed at `key`) ambiguous right now — the
 * ONE predicate every refusal-text caller (`assertRepoNotQuarantined`, `stillQuarantinedReason`) and the
 * actual clear-by-id route (`clearMergeQuarantineLatchFile`) all share, so none of them can ever disagree
 * about the SAME id (9a55fb90's own rule). Two independent collision shapes, kept SEPARATE (never flattened
 * into one array) because they need DIFFERENT remediation advice — see {@link remediationTextFor}:
 *  - `siblingRepoPaths` — a resolvable PENDING sibling canonically colliding at `key` ({@link
 *    canonicalSiblingsFor} — the 9a55fb90 shape). Has its OWN entry (active or pending), so clear-by-path's
 *    `repoPath` form (`clearMergeQuarantineByRecordedPath`) genuinely clears it.
 *  - `contributorRepoPaths` — an identity already folded into `entry`'s own token set at RUNTIME ({@link
 *    MergeQuarantineEntry.contributorRepoPaths} — the 82032b5c shape). Has NO entry of its own at all —
 *    `clearMergeQuarantineByRecordedPath` matches only an entry's own STORED `repoPath`, so it reports
 *    `wasQuarantined:false` for a bare contributor (measured directly, round 3 CR `77e22256`). **CORRECTED
 *    in round 4:** the project-resolved `/clear` route does NOT reliably work for one either —
 *    `clearMergeQuarantineReporting`/`clearMergeQuarantineByKey` measured a NO-OP for a PENDING entry's
 *    contributor (that route only ever scans the ACTIVE map) and, for an active RESOLVABLE entry, lifts
 *    the WHOLE union including the entry's own still-outstanding unconfirmed-kill token with no warning.
 *    No route reliably clears a bare contributor — see {@link remediationTextFor}'s own doc for the
 *    single-route text this motivated.
 * Both empty exactly when a bare id is genuinely safe to act on.
 *
 * @decision 82032b5c (round 3) — never flatten these two back into one array; they need different advice.
 *
 * @decision db0a9db0 — a THIRD, independent collision shape, `unknownProvenance`, names NO specific
 *  identity (the bytes alone can't say who else may be folded in) — see {@link
 *  MergeQuarantineEntry.provenanceUnknown}'s own doc.
 */
interface AmbiguousIdentities {
  siblingRepoPaths: string[];
  contributorRepoPaths: string[];
  unknownProvenance: boolean;
  /** Every one of the entry's OWN informative keys (other than the one it's being reported under), when
   *  itself an absolute filesystem path — see {@link unknownProvenanceKeyPathsFor}. `[]` whenever
   *  `unknownProvenance` is false, or no OTHER informative key is path-shaped (which also covers a
   *  protect-copy pending entry, whose own whitelist strips `resolvedKey`/`resolvedKeys` entirely — see
   *  `protectDegradedOccupantBeforeDelete`'s own doc). Never fabricated when a key isn't path-shaped.
   *
   *  @decision db0a9db0 (Follow-up 150aed7b) — generalized from a single scalar path to every one; the
   *  scalar alone can miss a genuinely foreign plural key, or BE a self-reference that names nothing
   *  useful while masking a real foreign key sitting in `resolvedKeys`. */
  unknownProvenanceKeyPaths: string[];
}

function totalAmbiguousCount(a: AmbiguousIdentities): number {
  return a.siblingRepoPaths.length + a.contributorRepoPaths.length + (a.unknownProvenance ? 1 : 0);
}

function ambiguousIdentitiesFor(key: string, entry: MergeQuarantineEntry): AmbiguousIdentities {
  return {
    siblingRepoPaths: canonicalSiblingsFor(key, entry.repoPath).map((p) => p.entry.repoPath),
    contributorRepoPaths: entry.contributorRepoPaths ?? [],
    unknownProvenance: !!entry.provenanceUnknown,
    unknownProvenanceKeyPaths: entry.provenanceUnknown ? unknownProvenanceKeyPathsFor(entry, key) : [],
  };
}

/**
 * Pure STRING nesting check (never a filesystem walk): true exactly when `identity` denotes a location
 * textually INSIDE `armedKey` (a real subdirectory relationship, e.g. `identity` === `R/sub` and
 * `armedKey` === `R`). Deliberately narrower than "not equal" — a path that merely COLLIDES with an
 * unrelated key (two siblings sharing a manufactured/degraded key, `82032b5c`'s own shape) is NOT nested
 * under it and must not be treated as this card's own "stale-key subdirectory" accident.
 */
export function isNestedUnderKey(identity: string, armedKey: string): boolean {
  const rel = path.relative(armedKey, identity);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * THE single shared predicate for card 3b1944b6's mirror shape (3be11be4): true when a genuinely
 * separate contributor is folded into `entry` AND `entry`'s own FROZEN raise-time identity
 * ({@link MergeQuarantineEntry.identityAtRaise}) is textually NESTED under at least one key `entry` is
 * CURRENTLY live-armed at ({@link liveArmedKeysOf}; never merely colliding with one — see
 * {@link isNestedUnderKey}'s own doc for why that distinction is load-bearing) — the one condition under
 * which self-clearing `entry` BY its own name must refuse rather than lift everything. Used at every one
 * of this card's own refusal sites AND by every `remediationTextFor` caller naming an ACTIVE match, so
 * none of them can ever drift from the others.
 *
 * Takes ONLY `entry` — no `armedKey` parameter — and checks EVERY key in {@link liveArmedKeysOf}, never
 * one representative/matched key: a dual-armed entry (e.g. after a reboot re-arms it under both its own
 * fresh key AND a now-stale key the union was originally raised under) can own ONE of its live keys while
 * still being nested under ANOTHER — checking only the key a caller happened to match on misses the
 * other, exactly the Round-3 CR2 CRITICAL-2 bypass.
 *
 * @decision 3be11be4 (Round 3, CRITICAL) — compare the FROZEN `identityAtRaise`, never a LIVE recompute
 * (that's STILL "a live fs re-walk" one level up — an alias-chain change AFTER raise reopens the bypass).
 * A LEGACY entry (`identityAtRaise === undefined`) fails CLOSED. See the decision record.
 *
 * @decision 3be11be4 (Round 2) — a bare inequality is too broad (fires on a mere key COLLISION,
 * `82032b5c`'s own shape, never a genuine DESCENDANT) — narrowed via `isNestedUnderKey`. Record has detail.
 *
 * @decision 6de79dc0 — `isNestedUnderKey` alone misses the SIBLING-key shape (entry genuinely owns its
 * own key but is ALSO dual-armed at an unrelated one a different repo's raise later folded into). Added
 * as a second OR'd condition via {@link MergeQuarantineEntry.genuineContributorKeys} — see its own doc.
 */
function selfClearRefusesForStaleKeyContributors(entry: MergeQuarantineEntry): boolean {
  if ((entry.contributorRepoPaths?.length ?? 0) === 0) return false;
  let isActiveMapEntry = false;
  for (const v of activeQuarantines.values()) { if (v === entry) { isActiveMapEntry = true; break; } }
  if (!isActiveMapEntry) return false;
  // @decision 398f476c — a contributor whose own latch file still occupies a live key must refuse a self-clear
  // even for a MODERN winner (identityAtRaise === key, genuineContributorKeys []), which no arm below catches.
  // Never for a provenanceUnknown union: clear-broad-union refuses those too, leaving only a manual delete.
  if (!entry.provenanceUnknown && bootUnionOccupantContributors(entry).length > 0) return true;
  if (entry.identityAtRaise === undefined) return true; // LEGACY — fail CLOSED, see this function's own doc
  const identity = entry.identityAtRaise;
  const liveKeys = liveArmedKeysOf(entry);
  if (entry.genuineContributorKeys === undefined) {
    // LEGACY union (predates card 6de79dc0) — no precise per-key record of which live-armed key a
    // genuine contributor actually came in at. Fail CLOSED broadly: refuse on ANY non-own live-armed key.
    return liveKeys.some((k) => k !== identity);
  }
  return liveKeys.some((k) => (identity !== k && isNestedUnderKey(identity, k)) || entry.genuineContributorKeys!.includes(k));
}

/** {@link ambiguousIdentitiesFor}, but keyed off a specific OFFERED latch id — for a dual-armed entry,
 *  `entry.armedKeys?.[0]` is NOT guaranteed to be the key that hashes to `latchId` ({@link
 *  quarantineLatchFileIdsFor}'s own id list is sorted real-file-first, never `armedKeys` order), so this
 *  finds the armed key that actually hashes to `latchId` first, mirroring 9a55fb90's own round 2 fix.
 *
 * @decision d69a6744 — derives the candidate key set via {@link liveArmedKeysOf}, never bare
 * `entry.armedKeys` — a re-pointed twin used to resolve `key=undefined` here. See the decision record. */
function resolveArmedKeyForLatchId(entry: MergeQuarantineEntry, latchId: string | undefined): string | undefined {
  const liveKeys = liveArmedKeysOf(entry);
  return latchId ? (liveKeys.find((k) => quarantineHashForKey(k) === latchId) ?? liveKeys[0]) : undefined;
}
function ambiguousIdentitiesForLatchId(entry: MergeQuarantineEntry, latchId: string | undefined): AmbiguousIdentities {
  const key = resolveArmedKeyForLatchId(entry, latchId);
  return {
    siblingRepoPaths: key ? canonicalSiblingsFor(key, entry.repoPath).map((p) => p.entry.repoPath) : [],
    contributorRepoPaths: entry.contributorRepoPaths ?? [],
    unknownProvenance: !!entry.provenanceUnknown,
    unknownProvenanceKeyPaths: entry.provenanceUnknown ? unknownProvenanceKeyPathsFor(entry, key) : [],
  };
}

/**
 * Tri-state answer to "does `entry` genuinely own a key it is currently live-armed at" — see {@link
 * entryGenuinelyOwnsALiveArmedKeyOfItsOwn}'s own doc for how each state is computed. `remediationTextFor`
 * needs all three: `"owned"` for the confident disclosure clause, `"unknown"` for a HEDGED variant of it
 * (Loom genuinely cannot tell either way), and `"not-owned"` for omitting the clause exactly as the
 * pre-tri-state boolean's plain `false` used to.
 *
 * @decision 6de79dc0 (Round 4) — LEGACY (no recorded `identityAtRaise`) and STALE (recorded but no longer
 * live-armed) both used to collapse into one silent `false`, even though `/clear(r)` still lifts the
 * primary's own quarantine in both. Both now resolve `"unknown"`, hedging instead of staying silent.
 */
// `"not-owned"` is not produced by {@link entryGenuinelyOwnsALiveArmedKeyOfItsOwn} today — nothing in the
// current data model gives a confident negative — but the type stays exhaustive, never a bare boolean.
type EntryOwnKeyOwnership = "owned" | "not-owned" | "unknown";

function isBenignMigratedSourceReference(p: PendingUnresolvedQuarantine, union: MergeQuarantineEntry): boolean {
  const e = p.entry;
  if (e === union) return true; // boot's degraded-divert "same object, two structures" self-reference
  return (union.orphanLatchFiles ?? []).includes(p.sourceFile)
    && (e.contributorRepoPaths?.length ?? 0) === 0 && (e.reducedContributorRepoPaths?.length ?? 0) === 0
    && !e.provenanceUnknown && e.tokens.every((t) => union.tokens.includes(t));
}

/** Contributors of `entry` whose OWN latch file physically occupies one of `entry`'s live armed keys — the
 *  boot cross-identity union shape (card 398f476c). Feeds BOTH the refusal predicate
 *  ({@link selfClearRefusesForStaleKeyContributors}) and the refusal wording. A corrupt or missing file
 *  yields no occupant, so the predicate falls back to the disclosed lift. */
function bootUnionOccupantContributors(entry: MergeQuarantineEntry): string[] {
  const out: string[] = [];
  for (const k of liveArmedKeysOf(entry)) {
    try {
      const rec: unknown = JSON.parse(fs.readFileSync(quarantinePathForKey(k), "utf8"));
      if (!isReadableLatchRecord(rec) || typeof rec.repoPath !== "string") continue;
      const id = directPathIdentity(rec.repoPath);
      const c = (entry.contributorRepoPaths ?? []).find((p) => directPathIdentity(p) === id);
      if (c && id !== directPathIdentity(entry.repoPath) && !out.includes(c)) out.push(c);
    } catch { /* unreadable/absent file: no occupant to name */ }
  }
  return out;
}

/**
 * @decision 103405e0 — DISCLOSURE ONLY: never stamp these as contributors (that refuses clear(winner) and
 * breaks the d2582692 L1/L2 keep-loser-pending pin); name a loser only if its files are really gone.
 *
 * A boot union of two unresolvable `.json`-backed identities keeps no record of its loser, so clearing the
 * winner deletes the loser's file and token with `liftedRepoPaths` naming only the winner. This reads,
 * BEFORE the clear deletes anything, every record the union's armed keys / `orphanLatchFiles` point at whose
 * identity differs from the union's, is unresolvable and is not already a contributor.
 */
function unionedUnresolvableLoserRecords(entry: MergeQuarantineEntry): Map<string, { repoPath: string; files: string[] }> {
  const out = new Map<string, { repoPath: string; files: string[] }>();
  const own = directPathIdentity(entry.repoPath);
  const known = new Set([...(entry.contributorRepoPaths ?? []), ...(entry.reducedContributorRepoPaths ?? [])].map(directPathIdentity));
  // A pending wrapper whose `.entry` IS the union object is boot's "same object, two structures" source-file
  // reference (the stale-named record that lost the tie-break): its file is the loser's, not the winner's.
  const files = [
    ...liveArmedKeysOf(entry).map(quarantinePathForKey),
    ...(entry.orphanLatchFiles ?? []).map((f) => path.join(MERGE_QUARANTINE_DIR, f)),
    ...pendingUnresolvedQuarantines.filter((p) => p.entry === entry).map((p) => path.join(MERGE_QUARANTINE_DIR, p.sourceFile)),
  ];
  for (const file of new Set(files)) {
    try {
      const rec: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isReadableLatchRecord(rec) || typeof rec.repoPath !== "string") continue;
      const id = directPathIdentity(rec.repoPath);
      if (id === own || known.has(id) || isRepoPathCurrentlyResolvable(rec.repoPath)) continue;
      const slot = out.get(id);
      if (slot) slot.files.push(file); else out.set(id, { repoPath: rec.repoPath, files: [file] });
    } catch { /* unreadable/absent: nothing to disclose */ }
  }
  return out;
}

/** The post-clear half of {@link unionedUnresolvableLoserRecords} and the ONE rule both clear sites call: only
 *  an identity whose EVERY recorded file is now physically gone was really destroyed by this clear, and one
 *  that still has its own entry or is still blocked by any entry was not lifted. A kept/protected/failed-unlink
 *  file keeps its identity out of the disclosure. */
function unionedLosersLifted(before: ReadonlyMap<string, { repoPath: string; files: string[] }>): string[] {
  return [...before.values()]
    .filter((l) => l.files.every((f) => !fs.existsSync(f)))
    .map((l) => l.repoPath)
    .filter((rp) => !ownIdentityEntryFor(rp) && !stillBlockedEntryFor(rp));
}

/**
 * Resolves `repoPath`'s own identity to ONE target for `clear-broad-union` — BOTH the entry SELECTION and
 * the accept/refuse VERDICT, in a single function, so {@link clearBroadUnion} and every
 * `remediationTextFor` call site below read the SAME answer by construction and can never drift (card
 * 9497bb7e, CR round 3 — a prior split of selection (`clearBroadUnion`'s own inline `matched.find`) from
 * verdict (`clearBroadUnionAccepts`, applied to whatever entry the CALLER had independently resolved) let
 * a real reviewer probe show them disagreeing: two DISTINCT active entries can share one `repoPath`
 * identity under different keys — a real, accepted, rare shape (round 5, `~L6460`) — and the ordinary
 * text-building path's own `resolveQuarantineFor` can resolve to a DIFFERENT one of them than this
 * function's own identity-keyed scan would. See the decision record and its investigation findings.
 *
 * @decision 9497bb7e (CR round 3) — when MORE THAN ONE distinct active entry object shares this identity,
 * this REFUSES outright rather than picking one — there is no principled "right" selection here, and
 * guessing is exactly the drift the prior split produced. See the decision record's own ruling.
 */
function broadUnionTargetFor(repoPath: string):
  | { accepts: true; entry: MergeQuarantineEntry }
  | { accepts: false; entry: MergeQuarantineEntry | null; reason: string } {
  const identity = directPathIdentity(repoPath);
  const { matched } = activeMatchesAndLiftedKeysFor(identity);
  const distinctEntries: MergeQuarantineEntry[] = [];
  const seenEntries = new Set<MergeQuarantineEntry>();
  for (const m of matched) {
    const liveEntry = activeQuarantines.get(m.key);
    if (liveEntry && !seenEntries.has(liveEntry)) { seenEntries.add(liveEntry); distinctEntries.push(liveEntry); }
  }
  if (distinctEntries.length > 1) {
    return {
      accepts: false, entry: null,
      reason: `repoPath '${repoPath}' has ${distinctEntries.length} DIFFERENT active quarantine entries sharing this exact identity (own repoPaths: ${JSON.stringify(distinctEntries.map((e) => e.repoPath))}) — this route cannot safely pick one to act on; use POST /internal/merge-quarantine/clear or /clear-by-path instead, or see the ordinary refusal text's own manual-delete escape.`,
    };
  }
  const refusingEntries = distinctEntries.filter((e) => selfClearRefusesForStaleKeyContributors(e));
  if (refusingEntries.length === 0) {
    return {
      accepts: false, entry: null,
      reason: `repoPath '${repoPath}' does not match any union whose self-clear is currently refused by the stale-key/broad-genuineContributorKeys guard — this route exists ONLY for that shape; use POST /internal/merge-quarantine/clear or /clear-by-path instead.`,
    };
  }
  const entry = refusingEntries[0]!;
  if (entry.provenanceUnknown) {
    return {
      accepts: false, entry,
      reason: `repoPath '${repoPath}' carries unknown provenance — this entry may fold together more than one repo's raise from before provenance tracking existed, and Loom cannot enumerate an exact victim set for it, so this route refuses rather than guess. See the ordinary refusal text's own manual-delete escape for this shape instead.`,
    };
  }
  if (isUnreadablePlaceholderEntry(entry)) {
    return {
      accepts: false, entry,
      reason: `repoPath '${repoPath}' is still an unreadable boot-time placeholder — its real, on-disk content was never independently verified in memory, and clearing it can re-ingest and union in a genuine contributor this route cannot yet see. Restart the daemon first (that re-ingests the real record), then call this route with dryRun:true again.`,
    };
  }
  // @decision 398f476c — boot's own self-divert reference to a migrated source (its file is in the union's
  // orphanLatchFiles, no extra tokens/contributors) is not a "tied twin"; refusing on it strands the human.
  const tiedPendingTwin = pendingUnresolvedQuarantines.find((p) => directPathIdentity(p.entry.repoPath) === identity
    && !isBenignMigratedSourceReference(p, entry));
  if (tiedPendingTwin) {
    return {
      accepts: false, entry,
      reason: `repoPath '${repoPath}' has a separate, PENDING (boot-unresolved) record sharing this exact identity (source file '${tiedPendingTwin.sourceFile}') — a real clear here can also reduce or remove that record's own tokens, which this route cannot safely enumerate or confirm. Resolve or clear that pending record first (see GET /internal/merge-quarantine/list), then call this route with dryRun:true again.`,
    };
  }
  return { accepts: true, entry };
}

/**
 * THE one shared remediation-text builder every refusal-text site uses — so a future wording change can
 * never drift between sites. Names EXACTLY ONE route: `clear-by-path` with one of `ownRepoPaths` (the
 * entry/entries actually armed/matched here) or a listed `siblingRepoPaths` entry — verified to work in
 * every shape round 4's own re-CR measured (active+resolvable, active+degraded, pending+resolvable,
 * pending+degraded). Round 3 ALSO named the project-resolved `/clear` route for a contributor; round 4
 * retracted that — the re-CR measured it a NO-OP for a PENDING entry's contributor
 * (`clearMergeQuarantineReporting` filters only by `directPathIdentity(entry.repoPath)`, so it never even
 * finds a pending entry's own contributor) AND, for an active RESOLVABLE entry, that it lifts the WHOLE
 * union — including the entry's OWN still-outstanding unconfirmed-kill token — with no warning attached
 * to that sentence. A contributor now gets ONE flat line instead: `clear-by-path` with ITS OWN path does
 * nothing (verified: matches only an entry's own stored `repoPath`); clearing by the entry's own path
 * above lifts its token too. No tier/registration branching survives in this text.
 *
 * @decision 82032b5c (round 4) — never name a route here without a test driving its real function in
 * every refusal tier the text appears in; every prior round's own branch-specific route produced a new
 * text/action mismatch in some OTHER branch the SAME round never tested.
 *
 * @decision 3be11be4 (Round 2, item 2) — `ownRepoPaths` is ALWAYS the real own path(s); `ownPathViable`
 * carries whether clear-by-path with them currently works. See the decision record for why the text
 * names a two-step sequence rather than a single, shape-dependent claim about a contributor's own route.
 *
 * @decision 6de79dc0 (CR round 2, MAJOR) — `ownKeyOwnership`: `"owned"` when `ownRepoPaths` genuinely
 * owns the key this refusal is about (never a 3be11be4-style naming-race primary). Only then does the
 * two-step sequence's step 1 (clearing a contributor) ALSO release `ownRepoPaths`' own quarantine.
 *
 * @decision 6de79dc0 (Round 4) — `"unknown"` gets a HEDGED variant of the same clause instead of silence
 * — see {@link EntryOwnKeyOwnership}'s own doc for the two shapes this closes.
 */
function remediationTextFor(ownRepoPaths: string[], ambiguous: AmbiguousIdentities, ownPathViable: boolean, ownKeyOwnership: EntryOwnKeyOwnership, canUseBroadUnion: boolean): string {
  const clearByPathTargets = [...(ownPathViable ? ownRepoPaths : []), ...ambiguous.siblingRepoPaths];
  const hasContributors = ambiguous.contributorRepoPaths.length > 0;
  // @decision 3be11be4 — see this function's own doc above: only reachable when `ownPathViable` is false
  // AND no sibling route is left to name either.
  const noHonestClearByPathTarget = hasContributors && clearByPathTargets.length === 0;
  // Round 5 MINOR: clearing lifts every contributor's own folded token too, so the confirm-no-process
  // clause must cover them, not just the listed clear-by-path targets.
  const confirmClause = ambiguous.contributorRepoPaths.length === 0
    ? "under ANY of the listed paths before clearing"
    : "under ANY of the listed paths, and under every contributor named below, before clearing";
  // @decision 6de79dc0 (CR round 2, MAJOR) — step 1 ("clear a contributor first") can ALSO release
  // `ownRepoPaths`' own quarantine when it genuinely owns this key — state it, with the same
  // confirm-no-process discipline `confirmClause` above already gives the clear-by-path branch.
  //
  // @decision 6de79dc0 (Round 4) — `"unknown"` gets the SAME clause, hedged, instead of silence; see
  // {@link EntryOwnKeyOwnership}'s own doc for the two shapes this closes.
  // @decision 3df24991 — never word this clause "owns THIS key": `ownKeyOwnership` is entry-level, so it
  // can be "owned" for a DIFFERENT key than the one a caller's own refusal text names elsewhere — see the
  // decision record for the self-contradiction that wording caused.
  const ownKeyAlsoReleasedClause = !noHonestClearByPathTarget ? "" : ownKeyOwnership === "owned"
    ? ` Clearing a contributor this way can ALSO release ${JSON.stringify(ownRepoPaths)}'s own, separately-outstanding unconfirmed-kill quarantine in the same step (it genuinely owns at least one of its own currently-armed keys) — confirm no process is still running under ${JSON.stringify(ownRepoPaths)} too, before clearing any contributor.`
    : ownKeyOwnership === "unknown"
      ? ` Clearing a contributor this way may ALSO release ${JSON.stringify(ownRepoPaths)}'s own, separately-outstanding unconfirmed-kill quarantine in the same step — Loom cannot tell whether it genuinely owns any of its own currently-armed keys — confirm no process is still running under ${JSON.stringify(ownRepoPaths)} too, before clearing any contributor.`
      : "";
  // @decision 9497bb7e — the project-resolved `/clear` route named below only exists when a project is
  // registered at the contributor's own path; never name it unconditionally. `clear-broad-union` refuses
  // outright for a provenanceUnknown entry — never name it for that shape either. See the decision record.
  const manualEditClause = `a manual edit, never a REST call: find ${JSON.stringify(ownRepoPaths)}'s own latch file by its latch id (GET /internal/merge-quarantine/list ${INTERNAL_ROUTE_CREDENTIAL_HINT}; it may be named '<id>.json' or 'pending-<id>.json'), confirm the file's own repoPath matches, independently confirm no process is still running under every contributor's own path too, then delete it and restart the daemon; once every contributor is cleared (whichever of these ways actually applied to it), clear-by-path with one of ${JSON.stringify(ownRepoPaths)} releases whatever still remains.${ownKeyAlsoReleasedClause}`;
  // @decision 9497bb7e — `canUseBroadUnion` is `broadUnionTargetFor(repoPath).accepts`, computed once by
  // the caller from the SAME shared function clearBroadUnion itself calls — never a guess. See record.
  const noProjectEscape = !canUseBroadUnion
    ? `if NO project is registered at a contributor's own path, no REST route can reach it that way${ambiguous.unknownProvenance ? " — this entry's own provenance is also UNKNOWN (it may fold together more than one repo's raise from before provenance tracking existed, so Loom cannot enumerate an exact victim set to confirm anything by)" : " — this exact entry also fails a pre-check no REST route here can safely work around right now (a boot-time placeholder never independently verified, a tied pending record of the same identity, or more than one active quarantine sharing this identity; GET /internal/merge-quarantine/list can show which)"} — the only remaining escape is then ${manualEditClause}`
    : `if NO project is registered at a contributor's own path, no REST route can reach it that way — the supported escape instead is POST /internal/merge-quarantine/clear-broad-union with ${JSON.stringify({ repoPath: ownRepoPaths[0] })} and dryRun:true to read the exact, authoritative victim set, then resend WITHOUT dryRun and with confirmPaths set to EXACTLY that set once every one of those paths is independently confirmed to have no process running under it (that route destroys every contributor's own quarantine too, with no separate record to fall back on, so only an exact confirmation lets it proceed); only as a LAST RESORT, if that route is itself unavailable, fall back to ${manualEditClause}`;
  const note = noHonestClearByPathTarget
    ? `clear-by-path cannot release this entry — including the listed path's own outstanding unconfirmed-kill quarantine — without also destroying a separately-raised contributor's own quarantine, and cannot address a contributor's own path either — clear each contributor's own quarantine directly FIRST, via the project-resolved POST /internal/merge-quarantine/clear for a project registered AT that contributor's own path, IF one is registered there (this may release everything at once, or only reduce this union's own membership without lifting anything by itself — if the listed path is still reported quarantined afterward, do the next step); ${noProjectEscape}`
    : `clear by repoPath instead: POST /internal/merge-quarantine/clear-by-path with one of ${JSON.stringify(clearByPathTargets)} — this lifts the WHOLE entry there, including every contributor's own folded-in token and the listed path's own outstanding unconfirmed-kill quarantine, so first confirm no process is still running ${confirmClause}`;
  const contributorSuffix = ambiguous.contributorRepoPaths.length === 0 ? "" :
    `. ${ambiguous.contributorRepoPaths.length} other identit${ambiguous.contributorRepoPaths.length === 1 ? "y" : "ies"} ` +
    `(${ambiguous.contributorRepoPaths.map((p) => `'${p}'`).join(", ")}) had their own raise folded into this union's token set at runtime` +
    (noHonestClearByPathTarget
      ? "" // the note above already names the only honest route; repeating/contradicting it here would re-open the exact text/action mismatch round 4 closed
      : ` — clear-by-path with a contributor's own path does nothing; clearing by the entry's own path above lifts its token too`);
  // @decision db0a9db0 (Follow-up 150aed7b) — names every recorded key, never just the scalar; NEVER
  // `JSON.stringify` a path here — it doubles every backslash, breaking an exact match against a real
  // Windows path (caught by `merge-quarantine-runtime-union-provenance.mjs` going RED).
  const unknownProvenanceSuffix = !ambiguous.unknownProvenance ? "" : (
    ambiguous.unknownProvenanceKeyPaths.length > 0
      ? `. This entry may also fold together raises from more than one repo from before provenance tracking existed, and clearing lifts all of them — confirm no git/hook process is still running under ${JSON.stringify(clearByPathTargets)} AND under ${ambiguous.unknownProvenanceKeyPaths.map((p) => `'${p}'`).join(", ")} (the repo(s) this entry's own recorded key(s) name) before clearing`
      : `. This entry may also fold together raises from more than one repo from before provenance tracking existed, and clearing lifts all of them — this entry's own recorded key(s) are not themselves paths (or are not recorded at all), so there is no further repo to name here beyond the listed path(s); confirm no git/hook process is still running under ${JSON.stringify(clearByPathTargets)} before clearing`
  );
  return note + contributorSuffix + unknownProvenanceSuffix;
}

/**
 * Detects the pre-82032b5c defect-(A) stray-union shape purely from `entry`'s OWN static signature —
 * `hash` (the file's physical filename hash) vs. `quarantineHashForKey(k)` for every one of `entry`'s own
 * {@link informativeKeysFor} (scalar ∪ plural — never the scalar alone) — never a branch-dependent fact
 * like current resolvability. `tokens.length > 1` is load-bearing, not incidental: one raise mints
 * exactly one token, so a single-token entry can never be a union regardless of every other condition
 * here. `provenanceTracked`'s ABSENCE is the precision guard: a CURRENT-format file can legitimately sit
 * at a hash differing from one of its own keys' hash (a dual-armed same-identity entry) without ever
 * being the defect this detects — see both fields' own doc comments.
 *
 * @decision db0a9db0 (round 2) — call this ONCE, immediately after parsing, BEFORE any branch dispatch
 * (degraded-divert / migrate / dual-arm) and BEFORE any field on `entry` is mutated — see the decision
 * record's own round-2 section for the migrate-branch fail-open this ordering closes.
 *
 * @decision db0a9db0 (Follow-up 150aed7b) — generalized from the scalar `resolvedKey` alone to every
 * `informativeKeysFor` key; an array-only record used to short-circuit before the hash check ever ran.
 * See the decision record's own section.
 */
function detectUnknownProvenance(entry: MergeQuarantineEntry, hash: string): boolean {
  if (entry.provenanceUnknown) return true;
  if (entry.provenanceTracked) return false;
  const keys = informativeKeysFor(entry);
  if (keys.length === 0) return false;
  if (entry.tokens.length <= 1) return false;
  if (entry.contributorRepoPaths && entry.contributorRepoPaths.length > 0) return false;
  return keys.some((k) => quarantineHashForKey(k) !== hash);
}

/** `canonicalRepoLockKey` always returns a filesystem path today (realpath of a resolved `.git` toplevel,
 *  or the nearest existing ancestor — see that function's own doc, repo-lock.ts) — never a hash or other
 *  opaque token. This guards rather than assumes: {@link remediationTextFor} must never fabricate a path
 *  to name in a refusal, so a caller that cannot confirm `key` is genuinely path-shaped gets `undefined`
 *  back instead of a best-guess string. */
function absoluteKeyPathOrUndefined(key: string | undefined): string | undefined {
  return typeof key === "string" && path.isAbsolute(key) ? key : undefined;
}

/** Every one of `entry`'s own {@link informativeKeysFor} that is ITSELF absolute-path-shaped, excluding
 *  `ownKey` (there is nothing "foreign" about an entry's own key — never worth naming). `ownKey` omitted
 *  falls back to every informative key (the pending tier has no single armed key to exclude by).
 *
 * @decision db0a9db0 (Follow-up 150aed7b) — THE one shared helper every remediation-text site uses; a
 * scalar-only re-derivation at each site is exactly how this card's own asymmetry happened. See the
 * decision record's own section. */
function unknownProvenanceKeyPathsFor(entry: MergeQuarantineEntry, ownKey?: string): string[] {
  const candidates = ownKey !== undefined ? secondaryKeysToAttempt(entry, ownKey) : informativeKeysFor(entry);
  return [...new Set(candidates.map((k) => absoluteKeyPathOrUndefined(k)).filter((p): p is string => p !== undefined))];
}

export const MERGE_QUARANTINE_DIR = path.join(LOOM_HOME, "merge-quarantines");

/** Hash a raw canonical-repo-lock KEY directly (never a repoPath) — the primitive every other
 *  `quarantineHashFor`/`quarantinePathFor`/residue helper below delegates to, so a caller holding an
 *  entry's recorded {@link MergeQuarantineEntry.resolvedKey} (which may now differ from what
 *  `canonicalRepoLockKey(repoPath)` recomputes) can still address that entry's own on-disk latch without
 *  re-deriving the key from a repoPath it may not even trust. */
function quarantineHashForKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** The stable hash component of a quarantine latch's filename for `repoPath` — factored out of
 *  {@link quarantinePathFor} so boot-time re-entry can compute the SAME hash for every REGISTERED repo and
 *  match it against an unparsable latch's filename (round 6, BLOCKER 2) without reconstructing the path. */
function quarantineHashFor(repoPath: string): string {
  return quarantineHashForKey(canonicalRepoLockKey(repoPath));
}

/** THE one "would boot treat this latch content as corrupt" classifier: returns the parsed record, or THROWS for
 *  content boot's PASS 1 sends down its corrupt path (unparsable JSON, `null`/a non-object, or missing a string
 *  repoPath/branch/reason). Shared by PASS 1 and {@link orphanLatchStillCorruptUnmatched} so they cannot drift. */
function parseLatchRecordForBoot(raw: string): Partial<MergeQuarantineEntry> & { token?: string; repoPath: string; branch: string; reason: string } {
  const parsed = JSON.parse(raw) as (Partial<MergeQuarantineEntry> & { token?: string }) | null;
  if (parsed === null || typeof parsed !== "object" || typeof parsed.repoPath !== "string" || typeof parsed.branch !== "string" || typeof parsed.reason !== "string") {
    throw new Error("latch JSON is missing repoPath/branch/reason");
  }
  return parsed as ReturnType<typeof parseLatchRecordForBoot>;
}

/** The absolute repoPath a parsed-but-unarmable tmp latch's content NAMES, if any — boot's PASS 1b attributes such a
 *  tmp to that repo BY CONTENT instead of orphaning it (decision 0f58a09a). Shared with the clear-path predicate. */
function namedAbsoluteRepoPathOf(parsed: unknown): string | undefined {
  if (!isReadableLatchRecord(parsed)) return undefined;
  const rp = (parsed as { repoPath?: unknown }).repoPath;
  return typeof rp === "string" && rp.length > 0 && path.isAbsolute(rp) ? rp : undefined;
}

/** The three hash-ownership tiers boot's PASS 1 consults to decide which registered repo(s) own a latch file's
 *  hash stem, weakest first (legacy hash < resolvable fresh hash; unresolvable claimants; ANCESTOR walk, lowest
 *  precedence, built lazily and memoized because an unreachable UNC path's walk can stall — decision f5c42043).
 *  A stem that misses ALL three is a PASS-2 orphan.
 *  Shared by boot and {@link orphanLatchStillCorruptUnmatched} so the two cannot drift. */
function buildLatchOwnerIndex(registeredRepoPaths: string[]): {
  hashToRepo: Map<string, string>;
  unresolvedClaimantsByHash: Map<string, string[]>;
  ancestorHashToRepo: () => Map<string, string[]>;
} {
  const hashToRepo = new Map<string, string>();
  for (const p of registeredRepoPaths) {
    hashToRepo.set(legacyQuarantineHashFor(p), p);
  }
  for (const p of registeredRepoPaths) {
    if (isRepoPathCurrentlyResolvable(p)) hashToRepo.set(quarantineHashFor(p), p);
  }
  const unresolvedClaimantsByHash = new Map<string, string[]>();
  for (const p of registeredRepoPaths) {
    if (!isRepoPathCurrentlyResolvable(p)) {
      const h = quarantineHashFor(p);
      const claimants = unresolvedClaimantsByHash.get(h) ?? [];
      claimants.push(p);
      unresolvedClaimantsByHash.set(h, claimants);
    }
  }
  // A claimant for a hash `hashToRepo` ALSO resolves is redundant — its verified match takes precedence.
  for (const [h] of unresolvedClaimantsByHash) {
    if (hashToRepo.has(h)) unresolvedClaimantsByHash.delete(h);
  }
  // @decision f5c42043 (Code Review 2dd4401e) — built LAZILY on the FIRST miss in tiers 1+2, memoized after.
  let ancestorHashToRepoCache: Map<string, string[]> | null = null;
  const ancestorHashToRepo = (): Map<string, string[]> => {
    if (ancestorHashToRepoCache) return ancestorHashToRepoCache;
    const built = new Map<string, string[]>();
    for (const p of registeredRepoPaths) {
      for (const h of ancestorToplevelHashes(p)) {
        const claimants = built.get(h) ?? [];
        claimants.push(p);
        built.set(h, claimants);
      }
    }
    ancestorHashToRepoCache = built;
    return built;
  };
  return { hashToRepo, unresolvedClaimantsByHash, ancestorHashToRepo };
}

/**
 * @decision f5c42043 — never write/arm at one of these hashes; an ancestor walk is never proof that `p`
 * itself owns a corrupt latch, only that it WOULD have degraded there. Pure pending-divert only.
 */
function ancestorToplevelHashes(p: string): string[] {
  const hashes = new Set<string>();
  let dir = path.dirname(path.resolve(p));
  for (;;) {
    // Gated on existence purely to SKIP a redundant walk, never to drop a reachable key —
    // canonicalRepoLockKey already tolerates a non-existent node internally (@decision 7673d096) and
    // would just re-derive the SAME value a higher existing ancestor's own walk already produces.
    if (fs.existsSync(dir)) hashes.add(quarantineHashForKey(canonicalRepoLockKey(dir)));
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }
  return [...hashes];
}

/**
 * Direct (non-walking) path identity: realpath + lowercase-on-win32 of `repoPath` AS GIVEN, falling back
 * to `path.resolve` when it doesn't currently exist on disk at all — deliberately NEVER walking up to find
 * an enclosing git toplevel (unlike `canonicalRepoLockKey`). Factored out of {@link legacyQuarantineHashFor}
 * (which hashes it — see that function's own "frozen, never change" doc, unaffected by this extraction) so
 * {@link clearMergeQuarantineByRecordedPath} can also compare it DIRECTLY, never hashed, against an entry's
 * own stored `repoPath` field.
 *
 * @decision abccee85 — comparing this identity (never a freshly-recomputed, walking `canonicalRepoLockKey`)
 * is what makes a stored-repoPath match immune to a nested `.git` disappearing between match and act; see
 * `clearMergeQuarantineByRecordedPath`'s own doc for the drift this closes.
 */
export function directPathIdentity(repoPath: string): string {
  let real: string;
  try { real = fs.realpathSync.native(repoPath); } catch { real = path.resolve(repoPath); }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * `true` iff `value` is a JSON.parse() result safe to property-access AS A RECORD — array or plain
 * object, never `null` and never a bare scalar (number/string/boolean). The CRASH this guard exists to
 * close is narrower than what it actually excludes: `JSON.parse("null")` succeeds and returns `null`,
 * and `parsed.repoPath`/`parsed.tokens` on `null` is the ONLY property read in this module that throws —
 * a scalar top-level value (`JSON.parse("5")`, `JSON.parse('"x"')`, `JSON.parse("true")`) is already safe
 * to property-access, returning `undefined` for a missing field, same as an array or plain object. This
 * guard rejects scalars anyway (`typeof value === "object"` is false for all three), which is a REAL,
 * deliberate behavior change at exactly two call sites that read on-disk tokens with no OTHER check ahead
 * of it — `markedFinalFullyCoveredByClear` and `orphanFileTokensAccountedForByUpdate` (see each site's own
 * doc comment, below): a latch whose content is a bare scalar used to make `readSurvivingOnDiskTokens`
 * return an empty token array, which both callers' own `.every(...)` then read as VACUOUSLY covered/
 * accounted-for (fail-OPEN) — now `isReadableLatchRecord` rejects it before `readSurvivingOnDiskTokens`
 * is ever reached, so both callers instead return "cannot prove this" (fail-CLOSED, strictly SAFER, never
 * a regression — just not something to leave undocumented as a side effect of the null-crash fix). An
 * array or `{}` still passes this guard unchanged, at every site (pre- and post-fix): every OTHER site in
 * this module already had its own `typeof parsed.repoPath === "string"` (or equivalent) check ahead of
 * any token read, and a scalar already failed THAT check identically before this guard existed — so this
 * guard changes nothing for a scalar anywhere except the two sites named above.
 *
 * Every `JSON.parse(raw)` site in this module already guards the PARSE call itself with a try/catch for
 * corrupt/unparsable text — this guard closes the gap one line later, before the first property read.
 *
 * @decision 495fd320 — see the decision record.
 */
function isReadableLatchRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Reads a quarantine latch file at `absolutePath` and returns the {@link directPathIdentity} of its OWN
 * recorded `repoPath` field — `undefined` when the file is missing, unparsable, or has no `repoPath`
 * field at all. Never throws.
 *
 * @decision d163aef5 (round 5) — the primitive the clear-side primary check uses to tell "this file's
 * content genuinely belongs to identity X" from "some entry merely CLAIMS this filename as its own
 * `sourceFile`" (a claim that can be wrong) — the file's own on-disk `repoPath` is the ground truth.
 */
function quarantineFileRepoPathIdentity(absolutePath: string): string | undefined {
  let raw: string;
  try { raw = fs.readFileSync(absolutePath, "utf8"); } catch { return undefined; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!isReadableLatchRecord(parsed)) return undefined; // e.g. the bare literal `null`
  return typeof parsed.repoPath === "string" ? directPathIdentity(parsed.repoPath) : undefined;
}

/**
 * A SEPARATE, newer comparison identity (card abccee85, round 7) — never folded into
 * {@link directPathIdentity} itself, which is frozen (its legacy hash depends on it byte-for-byte). When
 * `repoPath` doesn't currently resolve, `directPathIdentity`'s own fallback is a plain `path.resolve` —
 * no filesystem lookup at all — so a junction/8.3-short-name alias spelling an EXISTING ancestor segment
 * differently than the spelling used elsewhere (e.g. the query's own, fully-resolvable path) makes two
 * strings that denote the SAME physical location compare unequal for no reason but spelling.
 *
 * This normalizes via {@link findExistingAncestorRealpath} (never `canonicalRepoLockKey`'s own toplevel
 * walk, which looks for an enclosing `.git` — reusing THAT here would reopen the exact (S)/(T)/(W)
 * coincidental-ancestor-collision hazard `directPathIdentity`-only pending-matching exists to close):
 * realpath the nearest EXISTING ancestor (resolving any junction/8.3 alias on it), then reattach whatever
 * trailing segments don't exist yet, literally. A non-existent tail is never normalized, so this can only
 * ever match two paths that are genuinely the SAME location (including the same non-existent tail) —
 * never two different-but-unresolvable paths that merely share a real ancestor.
 */
function ancestorAwarePathIdentity(repoPath: string): string {
  const real = findExistingAncestorRealpath(repoPath);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * FROZEN replica of the PRE-7673d096 `canonicalRepoLockKey` (realpath + lowercase-on-win32 of the BOUND
 * path directly, no toplevel walk) — kept ONLY so boot-time re-entry can still match a latch (or `.tmp`
 * residue) a pre-upgrade daemon filed under that old scheme to its OWN registered repo, rather than letting
 * it fall through to the broad every-repo fail-closed sweep. Never "fix" this to match current behavior —
 * its entire purpose is to reproduce the OLD one.
 *
 * @decision 7673d096 — if `canonicalRepoLockKey` itself ever changes again, add a THIRD legacy replica here
 * rather than updating this one; each represents one real on-disk naming era a running fleet may still hold
 * latches under.
 */
function legacyQuarantineHashFor(repoPath: string): string {
  return createHash("sha256").update(directPathIdentity(repoPath)).digest("hex").slice(0, 24);
}

/**
 * `true` iff `key`'s own freshly-hashed value still equals `hash` — i.e. whatever currently resolves to
 * `key` genuinely owns the latch filename `hash` names, never merely a LEGACY-tier `hashToRepo` match
 * whose matched repo has since walked up (lost its own `.git`) to a DIFFERENT, ancestor key. Factored out
 * of the PASS 1 migrate branch's own check (8bff3cae/3a9e0027) so the deferred corrupt-`.json`/corrupt-tmp
 * resolution loops (card 4783df46) can share the IDENTICAL verification rather than each hand-rolling it.
 *
 * @decision 4783df46 — a FALSE result arms at `key` anyway and sets `provenanceUnknown`; it must never
 * divert to pending instead — see the decision record for why that "obvious" fix doesn't work.
 */
function legacyMatchStillResolvesToHash(key: string, hash: string): boolean {
  return quarantineHashForKey(key) === hash;
}

function quarantinePathForKey(key: string): string {
  return path.join(MERGE_QUARANTINE_DIR, `${quarantineHashForKey(key)}.json`);
}

function quarantinePathFor(repoPath: string): string {
  return quarantinePathForKey(canonicalRepoLockKey(repoPath));
}

/**
 * Merge two quarantine entries that have come to share ONE key (e.g. two latches for what the toplevel walk
 * now recognizes as the same physical repo) — union their token sets (a repo can be quarantined by more
 * than one outstanding raise) and keep the EARLIER identity (repoPath/branch/reason/opId/enteredAt/
 * resolvedKey), mirroring {@link enterMergeQuarantine}'s own "longest-outstanding, still-unresolved raise"
 * rule. Also unions `orphanLatchFiles`. Safe to call with `a === b` (a no-op merge).
 *
 * @decision 92c645cc (round 2, item 3) — never let `enteredAt` arbitrate placeholder-vs-real; a
 * placeholder's own `Date.now()` stamp (or a tmp missing `enteredAt`, or a clock set back) can otherwise
 * coincidentally look "older" and let fail-closed boilerplate win over a real identity.
 *
 * @decision 4b06875f (Round 3) — `options.explicitResolvedKeyRule` defaults OFF,
 * SEMANTICALLY (never byte-) equivalent to the pre-card `{...older}` spread — see the decision record
 * for the boot fail-open an unscoped rule reproduces.
 *
 * @decision 6b327712 — `options.retainConflictingKeysInResolvedKeys` defaults OFF (byte-identical to
 * every existing caller); ON, a conflict keeps both keys as PLURAL `resolvedKeys` candidates instead of
 * dropping them — never widen past its one opt-in caller. See the decision record.
 */
function unionQuarantineEntries(a: MergeQuarantineEntry, b: MergeQuarantineEntry, options?: { explicitResolvedKeyRule?: boolean; retainConflictingKeysInResolvedKeys?: boolean }): MergeQuarantineEntry {
  const aIsPlaceholder = isPlaceholderEntryShape(a);
  const bIsPlaceholder = isPlaceholderEntryShape(b);
  const [older, newer] = aIsPlaceholder !== bIsPlaceholder
    ? (aIsPlaceholder ? [b, a] : [a, b])
    // Same-millisecond tie (routine on fast Linux filesystems): the FIRST argument (`a`) wins, by design
    // and in both argument orders — callers pass the already-standing/accumulated entry first (e.g.
    // `armQuarantineKey`'s `prior`, the running `acc` of a reduce, a pending sub ahead of the fresh raiser)
    // and `armQuarantineKey`'s loser-stamp depends on that (a symmetric content tie-break flips the winner
    // to an unresolvable identity and drops the stamp). Keep `<=`; never use `<`.
    : (a.enteredAt <= b.enteredAt ? [a, b] : [b, a]);
  const orphanLatchFiles = older.orphanLatchFiles || newer.orphanLatchFiles
    ? [...new Set([...(older.orphanLatchFiles ?? []), ...(newer.orphanLatchFiles ?? [])])]
    : undefined;
  const armedKeys = [...new Set([...(older.armedKeys ?? []), ...(newer.armedKeys ?? [])])];
  // @decision 82032b5c — carry `contributorRepoPaths` forward from BOTH sides (never originate a new
  // entry here) — see that field's own doc comment for why this call site must not infer one itself.
  const contributorRepoPaths = older.contributorRepoPaths || newer.contributorRepoPaths
    ? [...new Set([...(older.contributorRepoPaths ?? []), ...(newer.contributorRepoPaths ?? [])])]
    : undefined;
  // @decision 3b1944b6 (Round 4) — same carry-forward-from-both-sides rule as `contributorRepoPaths`
  // just above, for its own sticky history field — see that field's own doc comment.
  const reducedContributorRepoPaths = older.reducedContributorRepoPaths || newer.reducedContributorRepoPaths
    ? [...new Set([...(older.reducedContributorRepoPaths ?? []), ...(newer.reducedContributorRepoPaths ?? [])])]
    : undefined;
  // @decision 6de79dc0 (CR round 2, CRITICAL-2) — NEVER the plain OR-union above: absence here is
  // ABSORBING, not "nothing to contribute" — see {@link unionGenuineContributorKeysAbsorbing}'s own doc.
  const genuineContributorKeys = unionGenuineContributorKeysAbsorbing([older, newer]);
  // @decision db0a9db0 — OR, never AND: sticky once either side carries it (see the field's own doc).
  const provenanceUnknown = older.provenanceUnknown || newer.provenanceUnknown ? true : undefined;
  // @decision db0a9db0 (round 2) — same OR, same carry-forward posture, for the precision-guard field.
  const provenanceTracked = older.provenanceTracked || newer.provenanceTracked ? true : undefined;
  // @decision 43cf3b26 (CR 4c59172f round 2, MAJOR) — SET semantics over A/B =
  // informativeKeysFor(older/newer), not scalar-only: either empty ⇒ union everything; both non-empty ⇒
  // keep the intersection, exclude the whole symmetric difference. See the decision record's Round 3.
  const olderInformativeKeys = informativeKeysFor(older);
  const newerInformativeKeys = informativeKeysFor(newer);
  const symmetricKeyDifference = olderInformativeKeys.length > 0 && newerInformativeKeys.length > 0
    ? new Set([
        ...olderInformativeKeys.filter((k) => !newerInformativeKeys.includes(k)),
        ...newerInformativeKeys.filter((k) => !olderInformativeKeys.includes(k)),
      ])
    : new Set<string>();
  const explicitRuleFailedClosed = !!options?.explicitResolvedKeyRule && symmetricKeyDifference.size > 0;
  const conflictExclusions = explicitRuleFailedClosed ? symmetricKeyDifference : undefined;
  // @decision 4b06875f (Round 2/3) — EXPLICIT rule, opt-in ONLY: equal ⇒ keep it; one
  // side undefined ⇒ keep the other UNLESS it lost the SET arbitration above; both DIFFERENT ⇒ `undefined`.
  // Every other caller keeps the legacy `older.resolvedKey`.
  const resolvedKey = !options?.explicitResolvedKeyRule ? older.resolvedKey
    : older.resolvedKey === newer.resolvedKey ? older.resolvedKey
    : older.resolvedKey === undefined
      ? (newer.resolvedKey !== undefined && conflictExclusions?.has(newer.resolvedKey) ? undefined : newer.resolvedKey)
    : newer.resolvedKey === undefined
      ? (conflictExclusions?.has(older.resolvedKey) ? undefined : older.resolvedKey)
    : undefined;
  // @decision 6b327712 — the PLURAL array's own exclusions are a SEPARATE variable from the scalar's
  // `conflictExclusions` above: `retainConflictingKeysInResolvedKeys` only widens what survives here,
  // never what the scalar `resolvedKey` above resolves to.
  const pluralConflictExclusions = options?.retainConflictingKeysInResolvedKeys ? undefined : conflictExclusions;
  const filterConflicts = (keys: string[] | undefined): string[] =>
    pluralConflictExclusions ? (keys ?? []).filter((k) => !pluralConflictExclusions.has(k)) : (keys ?? []);
  const resolvedKeysRaw = unionResolvedKeysRetaining(
    filterConflicts(older.resolvedKeys),
    [...filterConflicts(newer.resolvedKeys), ...(!pluralConflictExclusions && older.resolvedKey !== undefined ? [older.resolvedKey] : []), ...(!pluralConflictExclusions && newer.resolvedKey !== undefined ? [newer.resolvedKey] : [])],
    `unionQuarantineEntries(${older.repoPath})`,
  );
  const resolvedKeys = resolvedKeysRaw.length > 0 ? resolvedKeysRaw : undefined;
  return { ...older, tokens: [...new Set([...older.tokens, ...newer.tokens])], orphanLatchFiles, armedKeys, contributorRepoPaths, reducedContributorRepoPaths, genuineContributorKeys, provenanceUnknown, provenanceTracked, resolvedKey, resolvedKeys };
}

/** Test seam: the pure union, so a same-millisecond tie can be forced in both argument orders. */
export function unionQuarantineEntriesTestOnly(a: MergeQuarantineEntry, b: MergeQuarantineEntry): MergeQuarantineEntry {
  return unionQuarantineEntries(a, b);
}

/**
 * THE single chokepoint for replacing an entry OBJECT with a new one representing the SAME LOGICAL
 * IDENTITY (a fold, a re-point, an orphan-ref merge — NEVER a union of two possibly-different
 * identities sharing a key; see {@link armQuarantineKey}'s own doc for why that case is excluded).
 * Keeps `byRepoKey` AND `pendingUnresolvedQuarantines` in sync regardless of which side's own write
 * triggered the replacement, scanning `byRepoKey` by VALUE (never trusting `oldEntry.armedKeys` to be
 * complete). Cards a2f381dc and fd189d91 item (d) are the SAME bug, reached from opposite directions —
 * see the decision record.
 */
function replaceEntryEverywhere(byRepoKey: Map<string, MergeQuarantineEntry>, oldEntry: MergeQuarantineEntry, newEntry: MergeQuarantineEntry): void {
  if (oldEntry === newEntry) return;
  for (const [k, v] of byRepoKey) {
    if (v === oldEntry) byRepoKey.set(k, newEntry);
  }
  for (const p of pendingUnresolvedQuarantines) {
    // @decision 882d6cff (Follow-up c755eac8) — a rewritten wrapper no longer stands for the unread file it was minted for:
    // drop the shared-corrupt-latch tag so the disclosure fails toward silence by construction, never by convention.
    if (p.entry === oldEntry) { p.entry = newEntry; delete p.sharedCorruptLatch; }
  }
}

/** True iff `entry.resolvedKey` is a genuinely informative secondary key for `key` — defined, and NOT
 *  equal to `key` itself (a self-referential/no-second-arm marker). `entry` may be `undefined` (no prior
 *  occupant at all), which is never informative. Shared by every self-vs-informative arbitration site in
 *  this file (`armQuarantineKey`'s own 48bda567 correction, the PHASE 2 promote-site 1e739f4a fix) so
 *  they can never drift apart on what "informative" means. */
function isInformativeKey(entry: MergeQuarantineEntry | undefined, key: string): boolean {
  return entry?.resolvedKey !== undefined && entry.resolvedKey !== key;
}

/** Set `key` -> `entry` in `byRepoKey`, UNIONING with whatever entry (if any) already occupies that key
 *  rather than silently overwriting it — see {@link unionQuarantineEntries}. Every boot-time PASS 1/1b
 *  write into `byRepoKey` must route through this, never a bare `.set()`, since the toplevel walk can make
 *  two previously-distinct latches collapse onto the same key. Also folds `key` itself into the result's
 *  `armedKeys` and returns the final (armed) object — a caller dual-arming the SAME entry under a SECOND
 *  key must pass this call's return value as the `entry` for that second call (see PASS 1/1b), or the
 *  second key's slot ends up with an `armedKeys` missing the first.
 *
 *  @decision 54054c01 — set the final armed object at EVERY key in its OWN armedKeys, not just `key` — a
 *  union can inherit a key from an already-dual-armed `prior`, which would otherwise keep pointing stale.
 *
 *  @decision fd189d91 — never route unconditionally through {@link replaceEntryEverywhere}: `prior`/
 *  `entry` can be two different identities sharing one key. See the decision record.
 *
 *  @decision a2f381dc — the exclusion is IDENTITY-CONDITIONAL (compare `prior` against `armed`, not
 *  `entry`), never absolute — see the decision record for the M-1 fix and why M-2 stays excluded.
 *
 *  @decision 48bda567 — never widen this correction beyond this one call site
 *  (never a second `unionQuarantineEntries` option, never persist `armedKeys` to fix it instead) — see
 *  the decision record for the age-dependent dual-arm loss this closes and why it stays scoped here. */
function armQuarantineKey(byRepoKey: Map<string, MergeQuarantineEntry>, key: string, entry: MergeQuarantineEntry): MergeQuarantineEntry {
  const prior = byRepoKey.get(key);
  let merged = prior ? unionQuarantineEntries(prior, entry) : entry;
  if (merged.resolvedKey === key) {
    const priorInformative = isInformativeKey(prior, key);
    const entryInformative = isInformativeKey(entry, key);
    if (priorInformative !== entryInformative) {
      merged = { ...merged, resolvedKey: priorInformative ? prior!.resolvedKey : entry.resolvedKey };
    }
  }
  let armed: MergeQuarantineEntry = { ...merged, armedKeys: [...new Set([...(merged.armedKeys ?? []), key])] };
  // @decision 398f476c — stamp an unresolvable LOSER of a cross-identity union won by a RESOLVABLE identity
  // into contributorRepoPaths (re-derived each boot); never for an unresolvable winner or a provenanceUnknown union.
  if (prior && !armed.provenanceUnknown && isRepoPathCurrentlyResolvable(armed.repoPath)) {
    const winnerIdentity = directPathIdentity(armed.repoPath);
    const losing = [prior.repoPath, entry.repoPath].filter((p) => directPathIdentity(p) !== winnerIdentity && !isRepoPathCurrentlyResolvable(p));
    if (losing.length > 0) {
      armed = { ...armed, contributorRepoPaths: [...new Set([...(armed.contributorRepoPaths ?? []), ...losing])] };
    }
  }
  if (prior && directPathIdentity(prior.repoPath) === directPathIdentity(armed.repoPath)) {
    replaceEntryEverywhere(byRepoKey, prior, armed);
  }
  for (const k of armed.armedKeys ?? [key]) byRepoKey.set(k, armed);
  return armed;
}

/** Test-only pass-through to {@link armQuarantineKey}. The "both sides informative and different"
 *  shape this card's own correction must NOT engage for IS reachable through a real call site — a
 *  secondary-arm caller (e.g. `:4562`) passes the PRIMARY arm's own RESULT as `entry`, not the raw parsed
 *  entry, so if that primary arm itself unioned with an older `prior`, the result's `resolvedKey` can
 *  differ from the raw entry's own field used as `key`; PASS 1b also primary-arms every tmp residue at
 *  its own `currentKey`, so a `.json` + `.tmp` pair (or two tmps) sharing one hash can collide there with
 *  two independently-informative keys. Card `8db913e2` (Follow-up `1e739f4a`) fixed the promote-site
 *  self-stamp that used to mask this outcome, but deliberately did NOT attempt recovery for the
 *  collision itself — it is logged (never silent) and left as a fail-open residual card `43cf3b26` owns.
 *  This function is still exercised directly here, with a hand-built fixture, rather than through that
 *  boot path — not because the shape is unreachable, but because this is a REGRESSION PIN on the
 *  correction's own outer guard (`merged.resolvedKey === key`), not evidence the correction discriminates
 *  anything; see the scenario's own comment for why. */
export function armQuarantineKeyTestOnly(byRepoKey: Map<string, MergeQuarantineEntry>, key: string, entry: MergeQuarantineEntry): MergeQuarantineEntry {
  return armQuarantineKey(byRepoKey, key, entry);
}

/**
 * @decision 63e49ee2 — tri-state result for a read-and-identify probe against a quarantine latch file's
 * on-disk content; `"unknown"` (a read failure other than ENOENT) is treated like `"occupant"`, never
 * `"none"`, by every caller below. See the decision record for the fail-open this replaces.
 */
type OccupantReadResult = { state: "occupant"; repoPath: string } | { state: "none" } | { state: "unknown" };

/**
 * The runtime twin of {@link reenterMergeQuarantinesAtBoot}'s own `degradedOccupiedKeys` check —
 * `degradedOccupiedKeys` is a `Set` LOCAL to that one boot call, discarded the moment it returns, so a
 * runtime mutation (reached long after boot, once the in-memory state has already merged everything into
 * one object) has no equivalent live signal to consult. This re-derives the same fact on demand, by
 * reading whatever is CURRENTLY on disk at `final` instead of a precomputed boot-time scan.
 *
 * Four branches, in order: a corrupt or missing existing file has nothing to protect (`undefined`); the
 * SAME identity (compared via {@link directPathIdentity}, matching {@link armQuarantineKey}'s own M-1
 * check and {@link clearMergeQuarantineByKey}'s own pending-filter — never {@link ancestorAwarePathIdentity},
 * which answers a different question: normalizing an UNRESOLVABLE query path against a resolvable
 * ancestor, not comparing two already-concrete repoPath strings) is always safe to touch (`undefined`);
 * a DIFFERENT identity that is CURRENTLY RESOLVABLE is also safe — today's existing, legitimate
 * overwrite-a-stale-different-repo's-leftover-file case (`undefined`); only a DIFFERENT identity
 * that is CURRENTLY UNRESOLVABLE is flagged (its own `repoPath`, truthy) — that identity has no other way
 * to get its data back, so `final` is its sole durable copy, exactly the hazard `degradedOccupiedKeys`
 * exists to prevent at boot.
 *
 * Used by {@link wouldOverwriteDifferentUnresolvableOccupant} (gates a WRITE — refuses it outright,
 * `protectResolvableToo: false`, unchanged) AND, since card `c9114934`, by {@link
 * protectDegradedOccupantBeforeDelete} (gates a CLEAR's own unconditional unlink — never refuses it, only
 * copies the occupant's own content aside first, right before the delete that would otherwise destroy it
 * as collateral). The two callers answer this SAME question for two different consequences — a write
 * that refuses outright vs. a delete that proceeds anyway and must not destroy the occupant's only copy —
 * never confuse one caller's semantics for the other's.
 *
 * @decision e1cb7d33 — see the decision record (the WRITE-side refusal; `protectResolvableToo` never
 * widens this side — a resolvable different occupant's leftover stays legitimately overwritable there).
 * @decision c9114934 (round 3, FAIL CLOSED) — this function's own result alone IS the clear-side
 * decision now — `protectDegradedOccupantBeforeDelete` protects every hit, unconditionally.
 * @decision d163aef5 (round 3) — `protectResolvableToo` (clear-side only, default false): a RESOLVABLE
 * entry's OWN file can end up backing an unresolvable winner's walked-up key, never rewritten there this
 * boot — clearing that winner must not destroy it either. See the decision record's "Round 3" repro.
 *
 * @decision 63e49ee2 — returns a tri-state {@link OccupantReadResult}: a read failure other than ENOENT
 * is `"unknown"`, never `"none"` — see the decision record for the fail-open this replaces.
 */
function differentUnresolvableOccupantRepoPathAt(final: string, ownIdentityRepoPath: string, protectResolvableToo = false): OccupantReadResult {
  let existingRaw: string;
  try {
    existingRaw = fs.readFileSync(final, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" }; // missing — nothing to protect
    return { state: "unknown" }; // read failed for a reason other than missing
  }
  let existing: unknown;
  try {
    existing = JSON.parse(existingRaw);
  } catch {
    return { state: "none" }; // corrupt — nothing to protect
  }
  if (!isReadableLatchRecord(existing)) return { state: "none" }; // e.g. the bare literal `null`
  if (typeof existing.repoPath !== "string") return { state: "none" };
  if (directPathIdentity(existing.repoPath) === directPathIdentity(ownIdentityRepoPath)) return { state: "none" }; // same identity
  // "different but resolvable" is the write-side's own today's-behavior exclusion (e1cb7d33) — but the
  // clear-side (`protectResolvableToo: true`) must NOT share it; see this function's own doc for why.
  if (!protectResolvableToo && isRepoPathCurrentlyResolvable(existing.repoPath)) {
    // @decision 0dc514dc — "resolvable ⇒ safe" assumes the occupant's own backing lives at ITS OWN key —
    // false if an earlier graduation write there failed. Content-based, reusing THIS read (never a
    // second one): only a real token overlap with a surviving OTHER entry means this file is load-bearing.
    const { surviving } = readSurvivingOnDiskTokens(existing, existing.repoPath);
    if (survivingTokenHolderRepoPaths(surviving, directPathIdentity(ownIdentityRepoPath), final).length === 0) return { state: "none" };
    return { state: "occupant", repoPath: existing.repoPath };
  }
  return { state: "occupant", repoPath: existing.repoPath };
}

/**
 * The CLEAR-side twin of {@link differentUnresolvableOccupantRepoPathAt}, for when `clearedEntry`'s own
 * claim to this key could be a degraded, tautological walk-up that never actually wrote `final`.
 *
 * @decision d163aef5 (round 3) — token OVERLAP, never repoPath identity, discriminates a genuine union
 * (safe — already in `clearedEntry.tokens`) from a truly foreign raise (protect); a repoPath compare
 * false-positived on the former (merge-quarantine-unresolvable-path.mjs's UNION-KEYS repro).
 *
 * @decision d2582692 — `clearIdentity`, when given, is a second, independent skip: `final` genuinely
 * belonging to the CLEAR'S OWN REQUESTER (never to `clearedEntry`, the in-memory entry merely ARMED at
 * this key) is never foreign data to protect. See the decision record.
 *
 * @decision 63e49ee2 — returns a tri-state {@link OccupantReadResult}: a read failure other than ENOENT
 * is `"unknown"`, never `"none"` — see the decision record for the fail-open this replaces.
 */
function unincorporatedOccupantRepoPathAt(final: string, clearedEntry: MergeQuarantineEntry, clearIdentity?: string): OccupantReadResult {
  let existingRaw: string;
  try {
    existingRaw = fs.readFileSync(final, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" }; // missing — nothing to protect
    return { state: "unknown" }; // read failed for a reason other than missing
  }
  let existing: unknown;
  try {
    existing = JSON.parse(existingRaw);
  } catch {
    return { state: "none" }; // corrupt — nothing to protect
  }
  if (!isReadableLatchRecord(existing)) return { state: "none" }; // e.g. the bare literal `null`
  if (typeof existing.repoPath !== "string") return { state: "none" };
  if (directPathIdentity(existing.repoPath) === directPathIdentity(clearedEntry.repoPath)) return { state: "none" }; // same identity
  if (clearIdentity && directPathIdentity(existing.repoPath) === clearIdentity) return { state: "none" }; // genuinely the clearer's own data
  // @decision 25f6a7dc — route through the SHARED reader, never a re-derived inline parser: skipping its
  // empty-array-falls-back-to-legacy-`token` fix here wrongly treats an already-incorporated legacy token
  // as foreign, minting a redundant protect copy-aside. See the decision record.
  const { raw: existingTokens } = readSurvivingOnDiskTokens(existing, existing.repoPath);
  if (existingTokens.length > 0 && existingTokens.some((t) => clearedEntry.tokens.includes(t))) return { state: "none" }; // already incorporated
  return { state: "occupant", repoPath: existing.repoPath };
}

/**
 * Boolean, write-side wrapper of {@link differentUnresolvableOccupantRepoPathAt} — logs its refusal ONCE
 * per `(final, occupant identity)` pair per process (see {@link loggedDegradedOccupantRefusals}), never
 * once per query — a refusal recurs on every subsequent query of the identity that triggered it, for the
 * lifetime of the process.
 *
 * @decision e1cb7d33 — see the decision record.
 *
 * @decision 63e49ee2 — an `"unknown"` read result (a non-ENOENT read failure) refuses the write exactly
 * like a confirmed occupant — never like `"none"`. See the decision record.
 */
function wouldOverwriteDifferentUnresolvableOccupant(final: string, entry: MergeQuarantineEntry): boolean {
  const result = differentUnresolvableOccupantRepoPathAt(final, entry.repoPath);
  if (result.state === "none") return false;
  const dedupeKey = result.state === "unknown" ? `${final}|unknown` : `${final}|${directPathIdentity(result.repoPath)}`;
  if (!loggedDegradedOccupantRefusals.has(dedupeKey)) {
    loggedDegradedOccupantRefusals.add(dedupeKey);
    if (result.state === "unknown") {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to write ${path.basename(final)} for ${entry.repoPath} — this key's own physical file could not be read (for a reason other than being missing) to confirm whether it holds a different, unresolvable entry's own exclusive backing; treating this as UNKNOWN and refusing to overwrite rather than risk destroying foreign content. ${entry.repoPath} stays enforced in-memory only for this process; a later boot (or this process successfully re-reading the file) can resolve it. (Logged once per key per process — this refusal recurs on every subsequent query.)`);
    } else {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to write ${path.basename(final)} for ${entry.repoPath} — this key's own physical file is a DIFFERENT, currently-unresolvable entry's own exclusive backing (${result.repoPath}); overwriting it would destroy that entry's only durable copy. ${entry.repoPath} stays enforced in-memory only for this process; a later boot (or this process re-reading the file) can still recover ${result.repoPath}'s own data untouched. (Logged once per key+occupant per process — this refusal recurs on every subsequent query.)`);
    }
  }
  return true;
}

/**
 * THE shared on-disk-token reader every caller that might resurrect a token from `final`'s own raw bytes
 * goes through — parses `parsed.tokens` (array form) with `parsed.token` (legacy singular) as a fallback,
 * then subtracts every {@link clearedTokens} token THIS PROCESS has already deliberately cleared. `raw`
 * is the on-disk array BEFORE that subtraction (empty when neither field parses) — a caller that needs to
 * know "every real on-disk token was already released" (never "there happened to be none at all") reads
 * `raw.length` itself rather than re-deriving it from `surviving.length === 0`, which is ambiguous between
 * the two. `surviving` is `raw` with every tombstoned token removed — this is what a resurrection union
 * must use.
 *
 * @decision 7a7e041b — route every on-disk-token read through this ONE reader; a caller that re-parses
 * `tokens`/`token` independently skips the subtraction and can resurrect an already-cleared token.
 *
 * @decision 5b55149b — an EMPTY `tokens` array also falls back to legacy `token`, never treated as a
 * valid (if empty) array. See the decision record's Follow-up section.
 *
 * @decision 8bc779f0 (round 3) — `recordIdentity` REQUIRED (nullable): this record's own `repoPath`,
 * normalized HERE (same one point as {@link tombstoneIfNotSurviving}). A token is only subtracted when
 * tombstoned UNDER THIS SAME identity, never globally. `undefined` (repoPath not yet validated) fails
 * CLOSED: nothing subtracted, every on-disk token survives.
 *
 * @decision d5d705f5 — `recordIdentity` is the SAME value for every token in `raw`, so every
 * identity-dependent classification {@link tokenTombstonedForIdentity} may need is memoized once per call
 * here, never once per token. See the decision record.
 *
 * @decision d5d705f5 (M2 follow-up) — `callerMemo`, when passed, lets a caller that re-loops the SAME
 * `recordIdentity` right after this call share this call's own memo rather than paying twice. See the
 * decision record's own follow-up section.
 */
function readSurvivingOnDiskTokens(parsed: { tokens?: unknown; token?: unknown }, recordIdentity: string | undefined, callerMemo?: IdentityGateMemo): { raw: string[]; surviving: string[] } {
  const raw = Array.isArray(parsed.tokens) && parsed.tokens.length > 0 && parsed.tokens.every((t): t is string => typeof t === "string")
    ? parsed.tokens
    : typeof parsed.token === "string" ? [parsed.token] : [];
  // @decision 8db913e2 (round 3) — never let a stale on-disk copy resurrect a token THIS PROCESS already
  // deliberately cleared; see clearedTokens' own doc comment for why subtracting it here is safe.
  const identityMemo: IdentityGateMemo = callerMemo ?? {};
  return { raw, surviving: raw.filter((t) => !tokenTombstonedForIdentity(t, recordIdentity, identityMemo)) };
}

/** Test-only pass-through to {@link readSurvivingOnDiskTokens} — this module's own functions are not
 *  exported, so a unit test exercising the {@link tokenTombstonedForIdentity} walk-memoization (card
 *  d5d705f5) needs a seam that doesn't require driving the whole raise/clear state machine. */
export function readSurvivingOnDiskTokensTestOnly(parsed: { tokens?: unknown; token?: unknown }, recordIdentity: string | undefined): { raw: string[]; surviving: string[] } {
  return readSurvivingOnDiskTokens(parsed, recordIdentity);
}

/**
 * A result from {@link classifyLiteralGateFromFs}: `"direct-only"` means `.literal` is never consulted
 * (either `.direct` alone is trustworthy, or the gate fails CLOSED); `"open"` means `.literal` may be
 * consulted BY PRESENCE alone. There is deliberately no third, target-composing outcome any more — see
 * this function's own doc for why (round 6; five straight Code Review rounds found a fail-open in a
 * target-composition inference, and the Lead's ruling was to shrink the surface rather than patch it
 * again).
 */
export type LiteralGateResult = "direct-only" | "open";

/**
 * Per-call memo threaded through {@link tokenTombstonedForIdentity} by {@link readSurvivingOnDiskTokens}
 * and the three residual `.every()` sites that re-loop the same `recordIdentity` outside it — both fields
 * are IDENTITY-dependent, never token-dependent, so a caller looping over one identity's own tokens in ONE
 * synchronous frame computes each at most once and shares it across every token in that loop. Lazily
 * populated (a field stays `undefined` until the first token that actually needs it reaches that check) —
 * a loop where no token reaches a given check still performs zero work for it, same as with no memo at all.
 *
 * @decision d5d705f5 (M1 follow-up) — see the decision record's own follow-up section.
 */
interface IdentityGateMemo {
  directIdentity?: string;
  literalGate?: LiteralGateResult;
}

/**
 * The two fs primitives {@link classifyLiteralGateFromFs} needs, injected so the classifier is a PURE
 * function the table-driven unit test can exercise exhaustively without touching a real filesystem. The
 * real implementation ({@link classifyLiteralGate}) wraps the live `fs.realpathSync.native`/`fs.lstatSync`
 * — looked up ON EACH CALL (never captured once), so a test that monkey-patches the `fs` module's own
 * methods (as several of this card's own scenarios do) is still observed.
 */
export interface LiteralGateFsOps {
  realpathNative(p: string): string;
  lstat(p: string): { isSymbolicLink(): boolean };
  readdir(p: string): string[];
}

/**
 * Bound on {@link classifyLiteralGateFromFs}'s own ancestor walk — a cycle or a pathological depth fails
 * CLOSED rather than looping/recursing unboundedly.
 *
 * @decision 0d3b64c6 (round 5, ruling point 3; retained round 6)
 */
export const LITERAL_GATE_WALK_MAX_STEPS = 64;

/**
 * How (if at all) `.literal` may be consulted for `recordIdentity` — classified LOCALLY. Round 6 DELETED
 * the target-composing `"match-target"` outcome entirely (see {@link LiteralGateResult}'s own doc): five
 * straight Code Review rounds each found a fail-open in some form of "does this path's CURRENT target
 * still equal what was stored at clear time" — round 3's `isRepoPathCurrentlyResolvable` bare catch,
 * round 4's leaf-only lstat, round 5's own nearest-link composition (itself reopened by a CHAINED
 * redirection: a target that was a plain directory at clear time later becomes itself a link to a THIRD,
 * now-removed location — composing against the unchanged NEAREST link's own readlink text coincidentally
 * reproduces the old stored form even though the real repo moved twice). The Lead's ruling: stop trying
 * to prove two paths denote "the same place" across time by composing a target; only prove the OPPOSITE
 * ("this could not possibly be the same place") and otherwise fail closed. See the decision record's own
 * Round 6 section for both reproductions and the accepted residual this leaves.
 *
 * The rule, in order:
 * 1. `realpathNative(recordIdentity)` succeeds ⇒ `"direct-only"` — `.direct` alone is trustworthy.
 * 2. It fails. `lstat(recordIdentity)` ITSELF succeeds — ANYTHING exists at that exact path (a directory,
 *    a file, a live link, or a DANGLING link/junction; lstat never follows the final component) ⇒
 *    `"direct-only"`. This is the rule that closes round 5's own MAJOR 2 (a plain, non-link leaf whose
 *    `realpath` throws for an unrelated reason, e.g. a transient permission error, must never fall
 *    through to `.literal`'s presence-based match) — `lstat` succeeding at all, regardless of WHAT it
 *    finds, is enough to know `recordIdentity` names something real right now; composing or comparing
 *    anything further is both unnecessary and (per the five rounds above) unsafe.
 * 3. `lstat(recordIdentity)` fails `ENOENT`/`ENOTDIR` ⇒ walk UP from `recordIdentity`, one component at a
 *    time, checking only `isSymbolicLink()`. ANY existing link found ANYWHERE on the chain ⇒
 *    `"direct-only"` — never compose or compare its target; a chain containing a link is, by this rule,
 *    simply never eligible for `.literal`'s presence-based match, closing round 5's own MAJOR 1 (a
 *    chained redirection where the nearest link's own target text happens to coincide with an unrelated,
 *    older stored form). An existing ancestor that is NOT a link says nothing about ancestors further up
 *    — keep walking past it.
 * 4. Any OTHER lstat errno anywhere in the walk (EACCES/EPERM/EBUSY/EMFILE/ENFILE/ELOOP, a sharing
 *    violation), or the walk exceeding {@link LITERAL_GATE_WALK_MAX_STEPS}, ⇒ `"direct-only"` — fail
 *    CLOSED immediately.
 * 5. The walk reaches the filesystem root (`dirname(probe) === probe`) having found NO link anywhere on
 *    the existing prefix ⇒ `"open"` — genuinely gone, SF2's own shape; `.literal` may be consulted by
 *    presence alone, unchanged since round 4.
 *
 * Round 7 adds TWO presence checks — both only ever WIDEN `"direct-only"`, never compose or compare a
 * target, so neither can reopen a fail-open the way `"match-target"` did (see the Round 7 "Do not"):
 *
 * (i) Whenever an `lstat` in this function fails `ENOENT`/`ENOTDIR` (the leaf's own rule-2 check, or an
 *     ancestor during the walk), that alone no longer proves the component is absent: a junction whose
 *     target is spelled as a `\\?\Volume{GUID}\…` path is INVISIBLE to libuv's own link detection once
 *     DANGLING — `lstat` on the junction's own entry returns `ENOENT` even though the entry genuinely
 *     exists on disk. {@link presentInParentListing} checks the PARENT's own `readdirSync` listing
 *     (case-insensitive on win32) for the component's basename; if it's there, the component is PRESENT
 *     despite `lstat`'s own blindness ⇒ `"direct-only"`. Any `readdir` errno other than `ENOENT`/
 *     `ENOTDIR` ⇒ `"direct-only"` too (fail CLOSED, same posture as every other unexpected errno here).
 * (ii) At the NEAREST EXISTING ancestor found by the walk (the first one whose `lstat` succeeds) — before
 *      trusting "exists, not a link, say nothing about it" — compare `realpathNative(ancestor)` against
 *      the ancestor's own LEXICAL spelling (normalized the same way, lowercased on win32). A LIVE
 *      `\\?\Volume{GUID}\…` junction reports `isSymbolicLink() === false` (the same invisibility as (i),
 *      just live instead of dangling) and so slips past rule 3 undetected — but its `realpath` still
 *      resolves to somewhere textually DIFFERENT from its own name, which this check catches. A
 *      `realpath` failure at this confirmed-existing node ⇒ `"direct-only"` too. Checked ONLY at the
 *      nearest existing ancestor, not re-applied further up the chain — see the decision record's own
 *      Round 7 section for the residual this scope leaves and why it's accepted.
 *
 * @decision 0d3b64c6 (round 6) — see the decision record's own Round 6 section for the two MAJOR repros
 * `"match-target"`'s deletion closes, and the "never re-add a target-composition match" Do-not.
 *
 * @decision 0d3b64c6 (round 7) — see the decision record's own Round 7 section for the volume-GUID-
 * junction MAJOR these two presence checks close, the accepted residual they leave, and the 8.3
 * short-name over-block both deliberately accept.
 */
export function classifyLiteralGateFromFs(recordIdentity: string, ops: LiteralGateFsOps): LiteralGateResult {
  try {
    ops.realpathNative(recordIdentity);
    return "direct-only"; // rule 1
  } catch {
    // realpath failed — fall through.
  }
  const leaf = path.resolve(recordIdentity);
  try {
    ops.lstat(leaf);
    return "direct-only"; // rule 2: anything exists at the leaf at all (dir/file/link/dangling link)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return "direct-only"; // rule 4
    if (presentInParentListing(leaf, ops) !== "absent") return "direct-only"; // round 7, check (i)
  }
  let probe = leaf;
  let foundNearestExistingAncestor = false;
  for (let steps = 0; steps < LITERAL_GATE_WALK_MAX_STEPS; steps++) {
    const parent = path.dirname(probe);
    if (parent === probe) return "open"; // rule 5: reached the fs root; nothing on the chain is a link
    probe = parent;
    let isLink: boolean;
    try {
      isLink = ops.lstat(probe).isSymbolicLink();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return "direct-only"; // rule 4: any other errno
      if (presentInParentListing(probe, ops) !== "absent") return "direct-only"; // round 7, check (i)
      continue; // genuinely absent -- keep walking up
    }
    if (isLink) return "direct-only"; // rule 3: ANY existing link anywhere on the chain
    if (!foundNearestExistingAncestor) {
      foundNearestExistingAncestor = true;
      let real: string;
      try {
        real = ops.realpathNative(probe); // round 7, check (ii)
      } catch {
        return "direct-only";
      }
      if (normalizeForAncestorComparison(real) !== normalizeForAncestorComparison(probe)) return "direct-only";
    }
    // exists, not a link, and (if it was the nearest existing ancestor) passed check (ii) -- keep walking
  }
  return "direct-only"; // rule 4: walk bound exceeded
}

/**
 * `"present"` iff `probe`'s own basename is listed in its PARENT's `readdirSync` output (case-insensitive
 * on win32) despite `lstat(probe)` having just failed `ENOENT`/`ENOTDIR` — the shape a DANGLING
 * `\\?\Volume{GUID}\…`-targeted junction produces (genuinely present on disk, invisible to `lstat`).
 * `"absent"` iff the parent's listing genuinely excludes it, OR the parent itself is also missing
 * (`ENOENT`/`ENOTDIR` on the `readdir` call — consistent with continuing the walk). `"error"` for any
 * OTHER `readdir` errno — fails CLOSED exactly like any other unexpected errno in this module.
 *
 * @decision 0d3b64c6 (round 7, ruling point i)
 */
function presentInParentListing(probe: string, ops: LiteralGateFsOps): "present" | "absent" | "error" {
  let names: string[];
  try {
    names = ops.readdir(path.dirname(probe));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "error";
  }
  const base = path.basename(probe);
  const matches = process.platform === "win32" ? (n: string) => n.toLowerCase() === base.toLowerCase() : (n: string) => n === base;
  return names.some(matches) ? "present" : "absent";
}

/**
 * Normalizes a path for {@link classifyLiteralGateFromFs}'s own check (ii) comparison — applied to BOTH
 * `real` and `probe` before comparing, so a difference that is purely an ARTIFACT of a successful
 * `realpath` call never reads as a hidden redirect.
 *
 * Round 7's own check (ii) compared `realpathNative(probe)` against `probe` ITSELF, lowercased on win32
 * (the SAME rule {@link directPathIdentity} uses for a successful realpath result) but otherwise
 * unchanged. Two artifacts of `realpath` ALONE — never a real redirect — reproduced this as a fail-CLOSED
 * regression on `eccd24c9`:
 * - `realpathNative` strips a local-drive extended-length prefix (`\\?\<drive>:\…` / `//?/<drive>:/…`)
 *   entirely, but `path.dirname`/`path.resolve` (what builds `probe`) never do — every ancestor of a
 *   `\\?\<drive>:\…`-spelled `recordIdentity` (a form `isUnsafeToCanonicalize`, `projects/vault-path.ts`,
 *   deliberately allows through) mismatched, forever, with no redirect anywhere.
 * - `realpathNative` DROPS a UNC share root's own trailing separator (`\\server\share\` ⇒
 *   `\\server\share`), but `path.dirname`/`path.resolve` always ADD one for a share root (the same
 *   convention as a drive root) — every ancestor walk reaching a share root mismatched too.
 *
 * This strips ONLY the local-drive prefix (never `\\?\UNC\…` or `\\?\Volume{…}…`, which are exactly the
 * redirections check (ii) exists to detect — stripping those would silently swallow round 7's own fix),
 * then strips a trailing separator UNLESS what remains is a bare drive root (`C:\`) — a drive root keeps
 * its own trailing separator through `realpath`; nothing else does. Lowercases on win32 last, reusing
 * {@link directPathIdentity}'s own rule rather than re-deriving a second one. A win32-only concern
 * (prefixes, drive letters, UNC shares); returns `p` unchanged elsewhere.
 *
 * Still comparison-only — composes/compares nothing but a NORMALIZED spelling of the SAME two values
 * check (ii) already had.
 *
 * @decision 0d3b64c6 (round 8) — see the decision record's own Round 8 section; the round-6 Do-not
 * (never re-add a target-composition match) still holds.
 */
function normalizeForAncestorComparison(p: string): string {
  if (process.platform !== "win32") return p;
  let out = p;
  const driveLocal = /^[\\/]{2}\?[\\/]([A-Za-z]:)([\\/].*)?$/.exec(out);
  if (driveLocal) out = driveLocal[1] + (driveLocal[2] ?? "\\");
  if (!/^[A-Za-z]:[\\/]$/.test(out)) out = out.replace(/[\\/]+$/, "") || out;
  return out.toLowerCase();
}

/** The real-filesystem binding of {@link classifyLiteralGateFromFs} — looks up each `fs.*` method ON
 *  EACH CALL (never captured once at module load) so a test that monkey-patches `fs`'s own methods is
 *  still observed. See {@link classifyLiteralGateFromFs}'s own doc for the classification itself. */
function classifyLiteralGate(recordIdentity: string): LiteralGateResult {
  return classifyLiteralGateFromFs(recordIdentity, {
    realpathNative: (p) => fs.realpathSync.native(p),
    lstat: (p) => fs.lstatSync(p),
    readdir: (p) => fs.readdirSync(p),
  });
}

/**
 * `true` iff `token` was tombstoned UNDER `recordIdentity` specifically — the same identity-scoped check
 * {@link readSurvivingOnDiskTokens} applies internally, exposed for the three sites that inline their own
 * `clearedTokens` membership test (a coverage proof needing the RAW on-disk array, never `.surviving`
 * alone — see each site's own doc). `undefined` fails CLOSED: never tombstoned for an unknown identity.
 *
 * @decision 8bc779f0 (round 3)
 *
 * @decision 0d3b64c6 (round 2, B1) — matches `direct(recordIdentity)` ONLY against `.direct` and
 * `literal(recordIdentity)` ONLY against `.literal` — never cross-namespace. `recordIdentity` must be
 * the RAW stored `repoPath`, same requirement as {@link tombstoneIfNotSurviving}'s own `clearingIdentity`.
 *
 * @decision 0d3b64c6 (round 6) — `.literal` is consulted by PRESENCE ALONE when
 * {@link classifyLiteralGate} returns `"open"`, never by any target composition — see that function's
 * own doc for why the composing outcome was deleted rather than patched again.
 *
 * @decision d5d705f5 — `memo`, when passed, is scoped to one synchronous caller frame over an identity's
 * tokens; never widen its lifetime past that frame. See the decision record.
 *
 * @decision d5d705f5 (M1 follow-up) — `memo` now ALSO caches {@link directPathIdentity}'s own result,
 * equally token-independent for the same `recordIdentity`, previously recomputed once per token even
 * after the gate itself was memoized. See the decision record's own follow-up section.
 */
function tokenTombstonedForIdentity(token: string, recordIdentity: string | undefined, memo?: IdentityGateMemo): boolean {
  if (recordIdentity === undefined) return false;
  const owners = clearedTokens.get(token);
  if (!owners) return false;
  const directIdentity = memo
    ? (memo.directIdentity === undefined ? (memo.directIdentity = directPathIdentity(recordIdentity)) : memo.directIdentity)
    : directPathIdentity(recordIdentity);
  if (owners.direct.has(directIdentity)) return true;
  const gate = memo
    ? (memo.literalGate === undefined ? (memo.literalGate = classifyLiteralGate(recordIdentity)) : memo.literalGate)
    : classifyLiteralGate(recordIdentity);
  if (gate !== "open") return false;
  return owners.literal.has(literalRepoPathKey(recordIdentity));
}

/**
 * `final`'s own on-disk SURVIVING tokens (via {@link readSurvivingOnDiskTokens}), or `[]` for ENOENT/
 * EISDIR (nothing real there), any other read failure, or corrupt/unparseable JSON — every one of those
 * is already governed by this module's OTHER, identity/reference-based protect checks; this helper feeds
 * ONLY the purely content-based {@link survivingTokenHolderRepoPaths} check below, which never needs to
 * (and must not) distinguish those cases itself.
 *
 * @decision 0dc514dc — see the decision record's Follow-up section.
 */
function readFinalOnDiskSurvivingTokens(final: string): string[] {
  let raw: string;
  try { raw = fs.readFileSync(final, "utf8"); } catch { return []; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!isReadableLatchRecord(parsed)) return []; // e.g. the bare literal `null`
  return readSurvivingOnDiskTokens(parsed, typeof parsed.repoPath === "string" ? parsed.repoPath : undefined).surviving;
}

/**
 * `true` iff `entry` has an INDEPENDENT, confirmed-on-disk backing for `token` at one of its OWN
 * live-armed keys OTHER than `excludeFinalPath` — a real file exists there right now, names the SAME
 * identity, and still carries `token`. Never checks `excludeFinalPath` itself — that would
 * tautologically "confirm" a stale leftover using its own soon-to-be-destroyed/overwritten bytes.
 *
 * @decision sha:a854f455 (0dc514dc, Round 2, CR 582ce5a9) — see the decision record's open-question follow-up: a
 * RESOLVABLE occupant's own content check must not flag a genuinely STALE leftover when that same
 * occupant is ALREADY durably, independently backed elsewhere (e.g. properly migrated to its own key).
 *
 * @decision c52b290e — scans {@link liveArmedKeysOf}, never `entry.armedKeys` alone: `entry` can be a
 * `protectOccupantContentBeforeDelete`-re-pointed multi-key twin whose `armedKeys` field is empty even
 * though it is LIVE-armed at more than one key (`6be6c9ff`'s own gap) — see the decision record.
 */
export function confirmedDurableBackingElsewhere(entry: MergeQuarantineEntry, token: string, excludeFinalPath: string): boolean {
  for (const key of liveArmedKeysOf(entry)) {
    const candidateFinal = quarantinePathForKey(key);
    if (candidateFinal === excludeFinalPath) continue;
    let raw: string;
    try { raw = fs.readFileSync(candidateFinal, "utf8"); } catch { continue; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { continue; }
    if (!isReadableLatchRecord(parsed)) continue; // e.g. the bare literal `null`
    if (typeof parsed.repoPath !== "string" || directPathIdentity(parsed.repoPath) !== directPathIdentity(entry.repoPath)) continue;
    if (readSurvivingOnDiskTokens(parsed, parsed.repoPath).surviving.includes(token)) return true;
  }
  return false;
}

/**
 * repoPaths of every SURVIVING active or pending entry — other than `excludeIdentity` ({@link
 * directPathIdentity}) — that currently holds ANY of `tokens`. Purely CONTENT-based: unlike {@link
 * survivingSharedClaimRepoPaths}, this never looks at `orphanLatchFiles`/`sourceFile` references at all
 * (`9cabd143` bans a reference-based veto) — it answers "does some OTHER entry's own in-memory token set
 * still include one of these exact token strings", regardless of whether that entry has ever heard of
 * the physical file these tokens were just read from. Excluding by IDENTITY (never by object reference)
 * so every record sharing the raiser/clearer's own identity — an active entry and a pending twin alike —
 * is correctly treated as "the one being cleared or raised," never as a foreign survivor of itself.
 *
 * `excludeFinalPath`, when given, additionally excludes an ACTIVE entry whose every matched token is
 * ALREADY confirmed durably backed at one of its OWN other live-armed keys (see {@link
 * confirmedDurableBackingElsewhere}) — optional, and every existing caller that omits it keeps today's
 * behavior byte-identical.
 *
 * @decision 0dc514dc — see the decision record. Must NOT fire when the only on-disk token is the clearer/
 * raiser's own (e.g. `95ea8d3f-r3-orphanref`, where `bToken` is held only by B, which is being cleared).
 */
function survivingTokenHolderRepoPaths(tokens: string[], excludeIdentity: string, excludeFinalPath?: string): string[] {
  if (tokens.length === 0) return [];
  const owners = new Set<string>();
  for (const entry of activeQuarantines.values()) {
    if (directPathIdentity(entry.repoPath) === excludeIdentity) continue;
    const matched = entry.tokens.filter((t) => tokens.includes(t));
    if (matched.length === 0) continue;
    if (excludeFinalPath && matched.every((t) => confirmedDurableBackingElsewhere(entry, t, excludeFinalPath))) continue;
    owners.add(entry.repoPath);
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (directPathIdentity(p.entry.repoPath) === excludeIdentity) continue;
    if (p.entry.tokens.some((t) => tokens.includes(t))) owners.add(p.entry.repoPath);
  }
  return [...owners];
}

/** `true` iff `key`'s live occupant right now is PROVEN to be a different repo than `entry` — an empty
 *  slot or a same-identity occupant both read `false`. Deliberately NOT {@link entryStillOwnsKey}: that
 *  predicate's own empty-slot `false` means "not provably owned", which is the wrong polarity for a
 *  fold-in filter — an entry freshly evicted (e.g. by the 150aed7b EACCES-during-clear path) has nothing
 *  armed yet, so a legitimate secondary's slot reads empty too; dropping it on that basis would be a
 *  fail-open in the OTHER direction (the entry never re-arms there after reboot). This predicate only
 *  ever drops a key POSITIVELY proven foreign right now — never one merely unprovable. */
function positivelyForeignKey(key: string, entry: MergeQuarantineEntry, map: ReadonlyMap<string, MergeQuarantineEntry>): boolean {
  const occupant = map.get(key);
  return occupant !== undefined && directPathIdentity(occupant.repoPath) !== directPathIdentity(entry.repoPath);
}

/** @decision 4e987303 (round 3) — every write-path value a caller may have explicitly REMOVED from its
 *  own `entry` just before writing, threaded through the SAME chokepoints `dropped.tokens` already was
 *  (card 2dd97aaa/58957b1e) so a both-sides disk union can never resurrect it. See the decision record.
 *
 *  @decision 4e987303 (round 4) — `tokens`/`orphanLatchFiles` are RAW strings (plain `Set.has`).
 *  `contributorRepoPaths` is DIFFERENT: normalized `directPathIdentity` values, compared via
 *  `directPathIdentity(c)` at every subtract site. See the decision record. */
interface DroppedSets {
  tokens: ReadonlySet<string>;
  orphanLatchFiles: ReadonlySet<string>;
  /** Normalized `directPathIdentity` values — never raw repoPath strings. See this interface's own doc. */
  contributorRepoPaths: ReadonlySet<string>;
}
/** The common "nothing was removed" case — one shared instance rather than three fresh empty `Set`s
 *  allocated at every call site that drops nothing. NOT actually frozen (a `Set`'s own mutating methods
 *  aren't blocked by `Object.freeze` on the containing object) — every reader only ever calls `.has()`
 *  on these, never a mutator, so there is nothing to enforce; treat it as shared-by-convention. */
const NO_DROPS: DroppedSets = { tokens: new Set(), orphanLatchFiles: new Set(), contributorRepoPaths: new Set() };

/**
 * Shared builder for BOTH placeholder-reingest twins — {@link reconcileMarkedBasenameBeforeWrite}'s own
 * reingest arm and {@link reconcileClearedEntryIfPlaceholder} — once a caller has already confirmed
 * `entry` is itself a bare {@link isUnreadablePlaceholderEntry} AND `parsed` is genuine (non-placeholder)
 * content at the SAME identity. Extracted per card 0bc6305a (from `84c1046f`'s own Code Review, session
 * `690b1e0d`): the two call sites had drifted apart field-by-field before (84c1046f's own bug was
 * exactly that drift). The gating BEFORE this point genuinely differs between the two callers (one
 * distinguishes a corrupt-but-unreadable-right-now file via its own `"unreadable"` sentinel, the other
 * treats every read/parse failure the same, with no such sentinel) and stays separate in each; only this
 * BUILD step — identical in both twins once gating has already passed — is shared here.
 *
 * `final` is the on-disk latch path `parsed` was read from (only its basename-derived hash is used, to
 * exclude `parsed`'s own key from the on-disk key fold). `dropped`/`ownershipMap` are forwarded straight
 * into the SAME union/filter rules this function's own field-by-field comments below explain — pass
 * {@link NO_DROPS} for a caller with nothing of its own to subtract (today, that's
 * {@link reconcileClearedEntryIfPlaceholder}). `callerLabel` is forwarded only into
 * {@link unionResolvedKeysRetaining}'s own diagnostic cap-eviction log line — cosmetic, never read back
 * or branched on.
 *
 * @decision 0bc6305a — never reimplement this build inline at a THIRD call site; route through this
 * helper, passing {@link NO_DROPS} when there is nothing of your own to subtract.
 */
function buildReingestedEntryFromDisk(
  final: string,
  entry: MergeQuarantineEntry,
  parsed: Record<string, unknown> & { repoPath: string; branch: string; reason: string },
  dropped: DroppedSets,
  ownershipMap: ReadonlyMap<string, MergeQuarantineEntry>,
  callerLabel: string,
): MergeQuarantineEntry {
  const reingested = latchEntryFromParsedRecord(parsed);
  // @decision 8bc779f0 — apply the SAME clearedTokens tombstone filter both reingest twins already
  // applied independently; `reingested.tokens` alone is unfiltered raw disk content.
  //
  // Widened to the bare index-signature type below (TS2559: the narrowed intersection has no declared
  // properties in common with `readSurvivingOnDiskTokens`'s own weak `{tokens?; token?}` param type).
  const parsedForTokenRead: Record<string, unknown> = parsed;
  const { surviving: reingestedSurvivingTokens } = readSurvivingOnDiskTokens(parsedForTokenRead, parsed.repoPath);
  const finalOwnHash = path.basename(final, ".json");
  // @decision db0a9db0 (round 4) — run the SAME detector every other re-parse site uses, on the
  // REINGESTED record's own disk-sourced keys, before anything below overrides them — never force
  // `provenanceTracked: true` here.
  const reingestedUnknownProvenance = detectUnknownProvenance(reingested, finalOwnHash);
  // @decision f575cebf — drop a candidate ONLY when positivelyForeignKey proves it belongs to another
  // repo right now; an empty slot or a same-identity occupant both survive the filter unchanged.
  const onDiskKeys = informativeKeysFor(reingested).filter((k) => quarantineHashForKey(k) !== finalOwnHash && !positivelyForeignKey(k, entry, ownershipMap));
  return {
    ...reingested,
    // @decision 2dd97aaa (Follow-up 58957b1e) — filter `dropped.tokens` AFTER the union, same posture as
    // writePendingDivertFile's own re-read-and-union branch.
    // @decision 8bc779f0 — `reingestedSurvivingTokens` (never bare `reingested.tokens`): already
    // excludes every `clearedTokens` member.
    // @decision 702b4241 (round 4/5) — union `entry`'s own tokens forward too, never drop them wholesale:
    // `entry` can ALREADY carry a REAL raiser's own token, not just a placeholder's bare synthetic one —
    // but filter OUT every {@link unreadablePlaceholderTokens} member, which was never returned to a real
    // caller and must never ride into the union.
    tokens: [...new Set([...entry.tokens.filter((t) => !unreadablePlaceholderTokens.has(t)), ...reingestedSurvivingTokens])].filter((t) => !dropped.tokens.has(t)),
    resolvedKey: entry.resolvedKey,
    resolvedKeys: onDiskKeys.length > 0
      ? unionResolvedKeysRetaining(entry.resolvedKeys, onDiskKeys, `${callerLabel}(${entry.repoPath})`)
      : entry.resolvedKeys,
    armedKeys: entry.armedKeys,
    // @decision 84c1046f — carry orphanLatchFiles forward from BOTH sides, never disk-only; never drop
    // an in-memory accumulation this entry already owns.
    // @decision 4e987303 (round 3) — filter `dropped.orphanLatchFiles` AFTER the union: a caller that
    // just consumed/deleted a sourceFile must never see disk resurrect it as a dangling self-reference.
    orphanLatchFiles: (() => {
      const unionedOrphans = entry.orphanLatchFiles || reingested.orphanLatchFiles
        ? [...new Set([...(entry.orphanLatchFiles ?? []), ...(reingested.orphanLatchFiles ?? [])])].filter((f) => !dropped.orphanLatchFiles.has(f))
        : [];
      return unionedOrphans.length > 0 ? unionedOrphans : undefined;
    })(),
    // @decision 84c1046f — carry contributorRepoPaths forward from BOTH sides, never disk-only; a
    // disk-only read silently drops a contributor folded in at runtime.
    // @decision 4e987303 (round 3/4) — filter `dropped.contributorRepoPaths` AFTER the union, compared by
    // `directPathIdentity` (never raw string equality — disk can spell the SAME identity differently).
    contributorRepoPaths: (() => {
      const unioned = entry.contributorRepoPaths || reingested.contributorRepoPaths
        ? [...new Set([...(entry.contributorRepoPaths ?? []), ...(reingested.contributorRepoPaths ?? [])])]
        : [];
      // @decision 0bc6305a — behaviour-identical: an empty `dropped.contributorRepoPaths` can never
      // remove anything, so skip the per-contributor `directPathIdentity` (a realpathSync) entirely
      // rather than pay for it only to retain every element unchanged.
      const unionedContributors = dropped.contributorRepoPaths.size === 0
        ? unioned
        : unioned.filter((c) => !dropped.contributorRepoPaths.has(directPathIdentity(c)));
      return unionedContributors.length > 0 ? unionedContributors : undefined;
    })(),
    // @decision 84c1046f — same carry-forward rule for this field's own sticky membership history
    // (3b1944b6) — dropping it reopens 3b1944b6's second-clear-lifts-the-whole-union bug.
    reducedContributorRepoPaths: entry.reducedContributorRepoPaths || reingested.reducedContributorRepoPaths
      ? [...new Set([...(entry.reducedContributorRepoPaths ?? []), ...(reingested.reducedContributorRepoPaths ?? [])])]
      : undefined,
    // @decision 4913e721 / 84c1046f — OR in `entry`'s own (caller's live) mark too, never disk-only; never
    // originate a fresh `true` here, only propagate one already true on either side.
    provenanceUnknown: reingestedUnknownProvenance || entry.provenanceUnknown || reingested.provenanceUnknown ? true : undefined,
    provenanceTracked: entry.provenanceTracked || reingested.provenanceTracked ? true : undefined,
    // @decision 6de79dc0 (CR round 3, MINOR) — the absorbing union, never a wholesale `...reingested`
    // adopt: `entry` is always a placeholder here, so this always resolves `undefined` — a permanent,
    // fail-closed demotion, never re-promoted later.
    genuineContributorKeys: unionGenuineContributorKeysAbsorbing([entry, reingested]),
  };
}

/**
 * THE chokepoint for a MARKED basename ({@link keptUnreadableLatchFiles}) about to be renamed over by
 * ANY call to {@link writeMergeQuarantineLatch} — a raise, a lazy-graduation, a sibling-consume, or a
 * partial-clear rewrite all funnel through this one check, so none of them can independently reintroduce
 * the shape this closes. The mark means SOME earlier read of `final` failed — a later caller's own
 * successful read (same identity, "none") proves only that read worked, never that nothing was lost from
 * memory in between — the same "same identity is not same content" lesson round 5 of `63e49ee2` already
 * learned, applied here at the write side instead of the read side.
 *
 * Returns `entry` unchanged when there is nothing to protect or carry forward (ENOENT, EISDIR, corrupt,
 * a different identity — the pre-existing write-side guard, or `enterMergeQuarantine`'s own divert
 * decision for a skipped-guard raise, already govern those cases); returns `entry` UNIONED with
 * `final`'s own on-disk tokens AND informative keys when a fresh read confirms the SAME identity
 * physically sitting there right now (closing the same-identity-overwrite-loses-tokens shape, at the one
 * place every writer goes through); returns the literal string `"unreadable"` when `final` is a
 * genuinely unreadable FILE (not a directory) RIGHT NOW — the caller decides what that means for its own
 * write (see {@link writeMergeQuarantineLatch}'s own call site).
 *
 * @decision sha:e5cb5b80 (round 2) — the chokepoint round 1 was missing: its union lived only inside
 * `enterMergeQuarantine`, so a DIFFERENT writer reaching the SAME marked basename (lazy graduation, via
 * {@link consumeMatchedPendingsIntoArmedEntry}) lost whatever only `final`'s own bytes still held.
 *
 * @decision 150aed7b — also folds the on-disk record's own
 * {@link informativeKeysFor}, not just `tokens`; dropping them here silently unblocked a dual-armed
 * entry's own secondary worktrees after the next reboot. See the decision record's own section.
 *
 * @decision 2dd97aaa (Follow-up 58957b1e) — `dropped.tokens` (REQUIRED, same posture as
 * {@link writePendingDivertFile}'s own parameter): this union only consulted the global `clearedTokens`
 * tombstone before. See the decision record.
 *
 * @decision f575cebf — `ownershipMap` (REQUIRED, same precedent as `58957b1e`'s `dropped.tokens`): every
 * newly-folded on-disk key must be filtered through {@link positivelyForeignKey} BEFORE the union below —
 * an unfiltered fold re-persists a foreign key d69a6744's own write-time filter already excluded.
 *
 * @decision 4e987303 (round 3) — `dropped.orphanLatchFiles`/`contributorRepoPaths`, same REQUIRED
 * posture as `dropped.tokens`: a caller's own just-removed sourceFile/contributor must subtract back out
 * after the union below, or it resurrects. See the decision record.
 */
function reconcileMarkedBasenameBeforeWrite(final: string, entry: MergeQuarantineEntry, dropped: DroppedSets, ownershipMap: ReadonlyMap<string, MergeQuarantineEntry>): MergeQuarantineEntry | "unreadable" {
  let raw: string;
  try {
    raw = fs.readFileSync(final, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // EISDIR: `final` is a DIRECTORY, which can never hold valid latch content in this module — this is
    // deliberately NOT treated the same as a genuinely unreadable file. Safe because boot's own recovery
    // only ever reads the top level of MERGE_QUARANTINE_DIR as plain files (never descends into a
    // directory entry there), and a rename can never replace an existing non-empty directory — so a
    // directory blocker can only ever be an obstruction, never a quarantine's own backing content, and
    // the pre-existing tmp-residue-on-failed-write mechanism already handles the obstruction case safely.
    if (code === "ENOENT" || code === "EISDIR") return entry;
    return "unreadable"; // a real file exists but cannot be read right now — never overwrite blind
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return entry; } // corrupt — nothing usable
  if (!isReadableLatchRecord(parsed)) return entry; // e.g. the bare literal `null` — nothing usable
  if (typeof parsed.repoPath !== "string") return entry;
  if (directPathIdentity(parsed.repoPath) !== directPathIdentity(entry.repoPath)) return entry; // a different identity — the pre-existing guard/protect rules already govern this
  // @decision 702b4241 (round 2) — when `entry` is itself card 702b4241's own UNREADABLE placeholder,
  // the generic token-only union below is the WRONG direction: RE-INGEST the on-disk record WHOLESALE
  // instead, or the placeholder's own synthetic branch/reason durably wins over genuine recovered data.
  //
  // @decision 0bc6305a — the build is now the ONE shared {@link buildReingestedEntryFromDisk}, also
  // used by {@link reconcileClearedEntryIfPlaceholder}; only the gating (incl. this function's own
  // `"unreadable"` sentinel elsewhere) stays separate per caller. See that helper's own doc.
  if (isUnreadablePlaceholderEntry(entry) && !isPlaceholderEntryShape(parsed)
    && typeof parsed.branch === "string" && typeof parsed.reason === "string") {
    return buildReingestedEntryFromDisk(final, entry, parsed as Record<string, unknown> & { repoPath: string; branch: string; reason: string }, dropped, ownershipMap, "reconcileMarkedBasenameBeforeWrite-reingest");
  }
  const { surviving: resurrectable } = readSurvivingOnDiskTokens(parsed, parsed.repoPath);
  // @decision 150aed7b — exclude the key `final`'s OWN basename hash names, never
  // a recomputed `canonicalRepoLockKey(entry.repoPath)` (82032b5c/97cff6db's own rule: this write may
  // target a SECONDARY key via `targetKey`, which can differ from entry's own repoPath-derived key).
  const finalOwnHash = path.basename(final, ".json");
  // @decision f575cebf — same positivelyForeignKey filter as the reingest branch above; see that
  // call's own comment.
  const onDiskKeys = informativeKeysFor({
    resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
    resolvedKeys: parseResolvedKeysField(parsed),
  } as MergeQuarantineEntry).filter((k) => quarantineHashForKey(k) !== finalOwnHash && !positivelyForeignKey(k, entry, ownershipMap));
  if (resurrectable.length === 0 && onDiskKeys.length === 0) return entry;
  // @decision 702b4241 (round 4) — the genuine on-disk record's identity wins when OLDER than `entry`'s
  // own (mirrors `unionQuarantineEntries`'s longest-outstanding-raise rule) — see "Round 4" below.
  const onDiskEnteredAt = typeof parsed.enteredAt === "number" ? parsed.enteredAt : undefined;
  const onDiskIdentity = onDiskEnteredAt !== undefined && onDiskEnteredAt < entry.enteredAt
    && typeof parsed.branch === "string" && typeof parsed.reason === "string"
    ? { branch: parsed.branch, reason: parsed.reason, enteredAt: onDiskEnteredAt, opId: typeof parsed.opId === "string" ? parsed.opId : undefined }
    : undefined;
  // @decision 4e987303 — this generic branch used to drop contributorRepoPaths/reducedContributorRepoPaths/
  // orphanLatchFiles/provenance/genuineContributorKeys wholesale; carry each forward from BOTH sides now,
  // same shape as the reingest branch above. See the decision record for the cross-key field-drop this closes.
  const onDiskOrphanLatchFiles = Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string") ? parsed.orphanLatchFiles : undefined;
  const onDiskContributorRepoPaths = Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string") ? parsed.contributorRepoPaths : undefined;
  const onDiskReducedContributorRepoPaths = Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string") ? parsed.reducedContributorRepoPaths : undefined;
  const onDiskGenuineContributorKeys = Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string") ? parsed.genuineContributorKeys : undefined;
  return {
    ...entry,
    ...onDiskIdentity,
    // @decision 2dd97aaa (Follow-up 58957b1e) — filter `dropped.tokens` AFTER the union; see this
    // function's own doc comment.
    tokens: [...new Set([...resurrectable, ...entry.tokens])].filter((t) => !dropped.tokens.has(t)),
    resolvedKeys: onDiskKeys.length > 0
      ? unionResolvedKeysRetaining(entry.resolvedKeys, onDiskKeys, `reconcileMarkedBasenameBeforeWrite(${entry.repoPath})`)
      : entry.resolvedKeys,
    // @decision 4e987303 (round 3) — filter `dropped.orphanLatchFiles`/`contributorRepoPaths` AFTER
    // each union too, same reasoning as the reingest branch above.
    orphanLatchFiles: (() => {
      const unionedOrphans = entry.orphanLatchFiles || onDiskOrphanLatchFiles
        ? [...new Set([...(entry.orphanLatchFiles ?? []), ...(onDiskOrphanLatchFiles ?? [])])].filter((f) => !dropped.orphanLatchFiles.has(f))
        : [];
      return unionedOrphans.length > 0 ? unionedOrphans : undefined;
    })(),
    // @decision 4e987303 (round 4) — compare by `directPathIdentity`, never raw string equality — same
    // reasoning as the reingest branch above.
    contributorRepoPaths: (() => {
      const unionedContributors = entry.contributorRepoPaths || onDiskContributorRepoPaths
        ? [...new Set([...(entry.contributorRepoPaths ?? []), ...(onDiskContributorRepoPaths ?? [])])].filter((c) => !dropped.contributorRepoPaths.has(directPathIdentity(c)))
        : [];
      return unionedContributors.length > 0 ? unionedContributors : undefined;
    })(),
    reducedContributorRepoPaths: entry.reducedContributorRepoPaths || onDiskReducedContributorRepoPaths
      ? [...new Set([...(entry.reducedContributorRepoPaths ?? []), ...(onDiskReducedContributorRepoPaths ?? [])])]
      : undefined,
    provenanceUnknown: entry.provenanceUnknown || parsed.provenanceUnknown === true ? true : undefined,
    provenanceTracked: entry.provenanceTracked || parsed.provenanceTracked === true ? true : undefined,
    genuineContributorKeys: unionGenuineContributorKeysAbsorbing([entry, { genuineContributorKeys: onDiskGenuineContributorKeys }]),
  };
}

/**
 * Convenience over {@link reconcileMarkedBasenameBeforeWrite}, called by every write-arming call site in
 * this module (never a parallel reimplementation — `MAKE IT CALL THE SHARED HELPER`, per the decision
 * record) so its OWN in-memory entry reflects the SAME reconciliation that will decide the durable bytes
 * — and so that reconciliation happens exactly ONCE per write, not once here and again, separately,
 * inside {@link writeMergeQuarantineLatch}'s own chokepoint (round 3, CR2 B2: two independent reads of
 * the SAME `final` for the SAME write could disagree on a transient read failure, letting memory and disk
 * diverge). Skips the read entirely when the basename isn't marked (the fast path every other caller of
 * the chokepoint already takes).
 *
 * Returns `"unreadable"` (never silently swallowed into `entry` unchanged, as round 2 did) when
 * `final` is a genuinely unreadable FILE right now — the caller decides what that means for ITS OWN
 * write: a raise must {@link divertRaiseEntry} rather than arm+write (e1cb7d33 still holds via the
 * divert); a non-raise caller (graduation/sibling-absorb) treats it exactly like a refused write (arm in
 * memory unchanged, never durably write to `final`), same as the pre-round-3 chokepoint behavior.
 *
 * The caller that gets back a reconciled `MergeQuarantineEntry` (not `"unreadable"`) MUST pass it into
 * {@link writeMergeQuarantineLatch} via `reconciledAlready:true` — that is what makes this the single
 * read, not merely an additional one.
 *
 * @decision sha:e5cb5b80 (round 2; round 3 — now a shared result, not a silent swallow)
 * @decision 8db913e2 (round 3) — the Round-3 half of the line above: its own Do-nots live in the core record.
 *
 * @decision 2dd97aaa (Follow-up 58957b1e) — `droppedTokens` (REQUIRED) is forwarded straight to
 * {@link reconcileMarkedBasenameBeforeWrite}; see that function's own doc.
 *
 * @decision f575cebf — `ownershipMap` (REQUIRED) is forwarded straight to
 * {@link reconcileMarkedBasenameBeforeWrite} too; see that function's own doc.
 */
function foldInOnDiskTokensIfMarked(final: string, entry: MergeQuarantineEntry, dropped: DroppedSets, ownershipMap: ReadonlyMap<string, MergeQuarantineEntry>): MergeQuarantineEntry | "unreadable" {
  if (!keptUnreadableLatchFiles.has(path.basename(final))) return entry;
  return reconcileMarkedBasenameBeforeWrite(final, entry, dropped, ownershipMap);
}

/**
 * Durable write, ATOMIC (tmp + rename, FSYNC'd before the rename — round 6, BLOCKER 2), mirrors
 * merge-danger-latch.ts's own discipline. Unlike that latch, this file is NOT consume-on-read at boot: it
 * IS the persistent quarantine state, so boot loads it back in rather than discarding it (see
 * {@link reenterMergeQuarantinesAtBoot}).
 *
 * Returns the entry it ACTUALLY persisted (which can differ from `entry` as passed in — see
 * `reconciledAlready` below), or `false` (never throws) on failure. The in-memory quarantine — already
 * applied by the caller BEFORE this runs — still takes effect for THIS process either way, but a caller
 * MUST treat `false` loudly: a failed durable write means this quarantine will NOT survive a restart,
 * silently reopening the exact restart-lifts-it bypass round 4 closed. This function itself logs the raw
 * failure; the caller ({@link enterMergeQuarantine}) additionally logs the repo-identifying consequence.
 *
 * @decision 4e987303 — NEVER call this directly; the only legitimate call site is
 * {@link writeLatchAndAdopt}, which adopts a divergent returned entry back into memory. Enforced by
 * `merge-quarantine-writelatch-chokepoint-guard.mjs`.
 *
 * @decision 92c645cc — never go back to a deterministic tmp name (it truncates an earlier durable tmp
 * before this write is confirmed); never pass `sweepOtherTmpsOnSuccess:true` unless the entry is proven a
 * superset of any older tmp for the same key.
 *
 * @decision 97cff6db (round 3) — `targetKey`, when given, names the write target directly: a recovered
 * safety-tmp's union can win its identity from a degraded occupant whose `repoPath` does NOT
 * canonical-key back to the key it is actually being recovered for.
 *
 * @decision e1cb7d33 — the ONE chokepoint for {@link wouldOverwriteDifferentUnresolvableOccupant}.
 * TWO opt-out families: `bootWriteLatch` (Phase 0 already secured the at-risk content) and
 * {@link enterMergeQuarantine} (a refused raise is lost on reboot). See the decision record.
 *
 * @decision sha:e5cb5b80 (round 2) — ALSO the ONE chokepoint for {@link reconcileMarkedBasenameBeforeWrite},
 * run for every caller right after the guard above. Its own doc comment has the full behavior; see that
 * instead of restating it here.
 *
 * @decision 8db913e2 (round 3) — `reconciledAlready`: the caller already ran
 * {@link foldInOnDiskTokensIfMarked} for this exact `entry`/`final` pair and is passing the SAME result
 * on, so this chokepoint must not re-read `final` a second, independent time for the same write (CR2 B2:
 * two separate reads of one file for one write can disagree on a transient failure). See that function's
 * own doc for who sets this and why.
 *
 * @decision 2dd97aaa (Follow-up 58957b1e) — `droppedTokens` (REQUIRED) forwards to the internal
 * {@link reconcileMarkedBasenameBeforeWrite} call below when `!reconciledAlready`. Every call site must
 * state what it narrows. See that function's own doc.
 *
 * @decision d69a6744 — `ownershipMap` (REQUIRED, same precedent as `58957b1e`'s `droppedTokens`) feeds
 * `freshSecondaryKeys`'s ownership check: runtime callers pass {@link activeQuarantines};
 * `bootWriteLatch` passes its own `byRepoKey`. See the decision record. */
function writeMergeQuarantineLatch(entry: MergeQuarantineEntry, dropped: DroppedSets, sweepOtherTmpsOnSuccess: boolean, targetKey: string | undefined, skipDegradedOccupantGuard: boolean, reconciledAlready: boolean, ownershipMap: ReadonlyMap<string, MergeQuarantineEntry>): MergeQuarantineEntry | false {
  let fd: number | undefined;
  try {
    fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
    const final = targetKey ? quarantinePathForKey(targetKey) : quarantinePathFor(entry.repoPath);
    if (!skipDegradedOccupantGuard && wouldOverwriteDifferentUnresolvableOccupant(final, entry)) return false;
    if (!reconciledAlready && keptUnreadableLatchFiles.has(path.basename(final))) {
      const reconciled = reconcileMarkedBasenameBeforeWrite(final, entry, dropped, ownershipMap);
      if (reconciled === "unreadable") {
        if (!skipDegradedOccupantGuard) return false;
        // @decision 8db913e2 (round 3) — defensive fallback (every current raise call site already
        // pre-reconciles and diverts itself before reaching here): divert rather than overwrite blind,
        // so e1cb7d33 holds without destroying final's own genuinely-unreadable bytes.
        divertRaiseEntry(entry);
        return entry;
      }
      entry = reconciled;
    }
    const tmp = `${final}.tmp-${process.pid}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    fd = fs.openSync(tmp, "w");
    // `armedKeys` is IN-MEMORY bookkeeping only (see its own doc comment) — never persisted. A restart
    // rebuilds it fresh via arming, and a stale persisted value from a PRIOR process's keying would be
    // actively misleading to a human reading the raw file.
    const { armedKeys: _armedKeys, ...persistable } = entry;
    // @decision 43cf3b26 — the retention formula (prior resolvedKeys UNION this
    // write's own fresh secondary armedKeys) — see the decision record's own "retention rule" section.
    const ownKeyForWrite = targetKey ?? canonicalRepoLockKey(entry.repoPath);
    // @decision d69a6744 — derived from LIVE occupancy (liveArmedKeysOf), filtered by ownership
    // (entryStillOwnsKey), never bare `entry.armedKeys` — a stale/foreign armedKeys member used to
    // persist straight through here. See the decision record.
    const freshSecondaryKeys = liveArmedKeysOf(entry, ownershipMap).filter((k) => k !== ownKeyForWrite && entryStillOwnsKey(k, entry, ownershipMap));
    const retainedResolvedKeys = unionResolvedKeysRetaining(entry.resolvedKeys, freshSecondaryKeys, `writeMergeQuarantineLatch(${entry.repoPath})`);
    const resolvedKeys = retainedResolvedKeys.length > 0 ? retainedResolvedKeys : undefined;
    // Backward compat: an OLD reader only ever looks at the scalar — promote the first surviving
    // informative key into it if the in-memory scalar itself isn't already informative.
    const resolvedKey = isInformativeKey(persistable, ownKeyForWrite)
      ? persistable.resolvedKey
      : retainedResolvedKeys.find((k) => k !== ownKeyForWrite) ?? persistable.resolvedKey;
    // @decision db0a9db0 (round 2) — THE one chokepoint stamping `provenanceTracked: true` unconditionally;
    // see that field's own doc for why only this (never writeSafetyTmpResidueAtHash/writePendingDivertFile).
    fs.writeSync(fd, JSON.stringify({ ...persistable, resolvedKey, resolvedKeys, provenanceTracked: true }, null, 2) + "\n");
    fs.fsyncSync(fd); // round 6 — durable on disk BEFORE the rename makes it visible, not just buffered
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, final);
    // @decision 63e49ee2 (round 5) — this rename just durably overwrote `final` with KNOWN, fresh
    // content; any earlier read-failure mark on this exact basename no longer describes current reality.
    keptUnreadableLatchFiles.delete(path.basename(final));
    // @decision 92c645cc (item 2) — only AFTER this write's own rename has durably superseded whatever was
    // there before (bde5d1fe's rule: sweep/unlink only follows a successful superseding write) — and only
    // when the CALLER has asserted the superset property holds for this entry.
    //
    // @decision be79f4d5 (round 3) — "proven superset" is a claim about THIS entry's own history, never
    // about who else references a same-hash tmp — sweep reference-aware, never unconditional-by-hash.
    //
    // @decision 82032b5c — hash off `targetKey` when given, mirroring `final` above: recomputing from
    // `entry.repoPath` instead sweeps (or fails to sweep) at the wrong key whenever that repoPath is
    // itself unresolvable.
    // @decision 21ec39e5 — `entry.tokens` as `candidateTokens`: this write's own superset argument (see
    // the comment above) now PROVES, rather than assumes, that no older tmp for this key is destroyed.
    if (sweepOtherTmpsOnSuccess) sweepTmpResidueForHashIfUnreferenced(targetKey ? quarantineHashForKey(targetKey) : quarantineHashFor(entry.repoPath), entry.tokens, undefined, false, [], undefined, undefined, new Set([directPathIdentity(entry.repoPath)]));
    return entry;
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already broken; nothing more to close */ } }
    // @decision bde5d1fe (round 2, reverting round 1) — do NOT unlink: fsync'd, it's the ONLY durable
    // record of an ACTIVE quarantine. PASS 1b recovers it at boot; CLEAR paths sweep it instead.
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] FAILED to durably persist the quarantine latch for ${entry.repoPath} (branch '${entry.branch}'): ${(e as Error).message}`);
    return false;
  }
}

/**
 * THE single call site for {@link writeMergeQuarantineLatch} — every write-arming caller in this module
 * routes through here, never that function directly. Writes `current` and, on success, returns whichever
 * entry was ACTUALLY persisted (re-pointing memory to it first if it diverged from `current`); returns
 * `false` on failure, with memory left exactly as the caller already applied it (never rolled back here).
 *
 * @decision 4e987303 — a per-armed-key loop MUST thread the returned entry forward into its own next
 * iteration, never keep writing a captured-before-the-loop local. See the decision record.
 */
function writeLatchAndAdopt(ownershipMap: Map<string, MergeQuarantineEntry>, current: MergeQuarantineEntry, dropped: DroppedSets, sweepOtherTmpsOnSuccess: boolean, targetKey: string | undefined, skipDegradedOccupantGuard: boolean, reconciledAlready: boolean): MergeQuarantineEntry | false {
  const result = writeMergeQuarantineLatch(current, dropped, sweepOtherTmpsOnSuccess, targetKey, skipDegradedOccupantGuard, reconciledAlready, ownershipMap);
  if (result === false) return false;
  if (result !== current) replaceEntryEverywhere(ownershipMap, current, result);
  return result;
}

/**
 * Matches ONLY a safety-tmp residue's own distinct filename shape — `<hash>.json.tmp-safety-<pid>-<hex>`.
 * Deliberately disjoint from the ORDINARY tmp pattern (`\.json\.tmp-\d+(-[0-9a-f]+)?$`, which requires
 * digits immediately after `.tmp-`): recovery must tell the two apart BY NAME, never by inference (Lead
 * ruling, card 97cff6db round 2) — an ordinary tmp is a genuinely-stale, discardable torn-write residue;
 * a safety-tmp is a durable pre-image of a key's own union that must always be UNIONED into that key's
 * final, never blind-deleted. See the decision record for the full reasoning.
 */
const SAFETY_TMP_RE = /\.json\.tmp-safety-\d+-[0-9a-f]+$/;

/** @decision 4be98ac8 — full-basename safety-tmp shape, SHARED by every safety-tmp producer (not just the
 *  divert fallback): match by identity + this shape, never shape alone or a substring. Producers and
 *  why each is safe: the decision record. */
const RELOCATED_SAFETY_TMP_RECORD_RE = /^[0-9a-f]{24}\.json\.tmp-safety-\d+-[0-9a-f]+$/;

/**
 * Durably write `entry`'s own union as a `.json.tmp-safety-<pid>-<hex>` RESIDUE at `hash` directly — the
 * SAME tmp-write primitive `writeMergeQuarantineLatch` itself uses (open, write, fsync, close), but
 * deliberately NEVER renamed to the final name. Returns the tmp's own absolute path on success, or
 * `false` (never throws) on failure.
 *
 * @decision 97cff6db — call this BEFORE any write in the same pass could clobber a path this entry's data
 * currently occupies, never after. See the decision record for the repro and why this is the durable floor.
 *
 * @decision ef651188 — extracted so a PENDING entry (no verified key at all) can secure itself at the
 * hash already embedded in its own `sourceFile`. See the decision record for the mis-attribution residual.
 *
 * @decision ef651188 (round 2, CRITICAL 1) — `selfReference`, when true, bakes this tmp's OWN basename
 * into `entry.orphanLatchFiles` BEFORE writing, so a later boot's recovery read carries the self-reference
 * from disk alone, never only from the caller's own in-memory re-point. See the decision record.
 */
function writeSafetyTmpResidueAtHash(hash: string, entry: MergeQuarantineEntry, selfReference = false): string | false {
  let fd: number | undefined;
  const final = path.join(MERGE_QUARANTINE_DIR, `${hash}.json`);
  const tmp = `${final}.tmp-safety-${process.pid}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  try {
    fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
    fd = fs.openSync(tmp, "w");
    const { armedKeys: _armedKeys, ...persistable } = entry;
    const toPersist = selfReference
      ? { ...persistable, orphanLatchFiles: [...new Set([...(persistable.orphanLatchFiles ?? []), path.basename(tmp)])] }
      : persistable;
    fs.writeSync(fd, JSON.stringify(toPersist, null, 2) + "\n");
    fs.fsyncSync(fd); // durable on disk before this function returns — the whole point of a SAFETY copy
    fs.closeSync(fd);
    fd = undefined;
    return tmp;
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already broken; nothing more to close */ } }
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] FAILED to write a safety-tmp residue for ${entry.repoPath} (branch '${entry.branch}') before a risky write: ${(e as Error).message}`);
    return false;
  }
}

/**
 * `key`-addressed wrapper of {@link writeSafetyTmpResidueAtHash} for a caller holding a VERIFIED key (a
 * migrating/degraded-occupied key's own target) — never derive `key` from `entry.repoPath`: a
 * degraded-occupied union can carry the occupant's own unresolvable `repoPath` as its winning identity
 * (`unionQuarantineEntries`'s tie-break), so recomputing the key from that path produces the wrong hash.
 */
function writeSafetyTmpResidue(key: string, entry: MergeQuarantineEntry): string | false {
  return writeSafetyTmpResidueAtHash(quarantineHashForKey(key), entry);
}

/**
 * Best-effort fsync of `MERGE_QUARANTINE_DIR` itself, never throws. Belt-and-suspenders on top of each
 * safety-tmp's own per-FILE fsync (which is what actually matters for THAT file's content durability):
 * on a filesystem that requires it, the DIRECTORY ENTRY for a newly-created file is not itself durable
 * until the containing directory is also fsync'd. Some platforms (notably Windows) don't support
 * `fsync` on a directory handle at all — that failure is swallowed silently, since the per-file fsync
 * already covers the property this call exists to harden, not originate.
 */
function fsyncQuarantineDir(): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(MERGE_QUARANTINE_DIR, "r");
    fs.fsyncSync(fd);
  } catch { /* best-effort — not every platform/filesystem supports a directory fsync */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already broken; nothing more to close */ } }
  }
}

/**
 * Delete `sourceFile` (a latch basename previously loaded from disk — a stale/legacy/pending source,
 * never a full path) ONLY IF it is NOT the same file `writtenEntry` was just durably written under.
 * Returns `true` on a genuine success (deleted, ENOENT/already-gone, or a no-op skip because it IS the
 * fresh write target) and `false` only when an unlink was actually attempted and failed (e.g. EBUSY) —
 * card `8a1bc2ef`: the caller must fold a `false` into `orphanLatchFiles` rather than silently swallow
 * it, or the surviving file goes untracked (see {@link consumeMatchedPendingsIntoArmedEntry}'s own doc).
 *
 * @decision 54054c01 (Code Review round 3, CRITICAL) — for a repo bound at its own git toplevel, the old
 * and current key algorithms compute the IDENTICAL value, so a stale source's name can equal the file a
 * graduation/merge just wrote — unlinking unconditionally deletes the quarantine just written, not a leftover.
 *
 * Shared by graduation, `enterMergeQuarantine`'s merge-into-pending path, and PASS 1's migrate branch (see
 * docs/decisions/54054c01-clear-lifts-every-key-an-entry-was-armed-under.md for the full repro).
 *
 * @decision 882d6cff (round 3) — ALSO a no-op (kept, `true`) when a DIFFERENT, still-pending entry
 * still names `sourceFile` as its own (multiple unresolvable claimants can share one source) — never
 * collaterally destroy a surviving sibling's own evidence. See the decision record.
 *
 * @decision 97cff6db (round 4, finding G1) — ALSO a no-op (`true`, nothing to fold) when a DIFFERENT,
 * currently-ACTIVE entry now physically owns `sourceFile` ({@link physicalOwnerRepoPaths}, decision
 * 9cabd143) — never unlink a filename a live sibling has since claimed. See the decision record.
 *
 * @decision 97cff6db (round 5) — takes `key` explicitly, never `writtenEntry.repoPath`: the write this
 * call follows already targeted `key` (via `targetKey`), so the deletion check must key off the SAME
 * identity, not a fresh, possibly-degraded recompute. See the decision record.
 */
function deleteSourceLatchIfSuperseded(sourceFile: string, writtenEntry: MergeQuarantineEntry, key: string): boolean {
  const writtenFile = path.basename(quarantinePathForKey(key));
  if (sourceFile === writtenFile) return true; // the "stale" source IS the file we just wrote — nothing to delete
  // @decision 63e49ee2 (round 3) — defensive, same identity-less keep as every other unlink site here.
  if (keptUnreadableLatchFiles.has(sourceFile)) return true;
  if (pendingUnresolvedQuarantines.some((p) => p.sourceFile === sourceFile)) return true; // a sibling still owns it
  // Excludes writtenEntry's OWN identity: a legitimately dual-armed entry can have ITS OWN alternate key
  // hash to this exact filename too (physicalOwnerRepoPaths doesn't special-case "the entry being
  // written"), and that must never be mistaken for a DIFFERENT repo's live ownership.
  const owners = physicalOwnerRepoPaths(sourceFile).filter((o) => directPathIdentity(o) !== directPathIdentity(writtenEntry.repoPath));
  if (owners.length > 0) return true; // owned elsewhere now — not ours to touch, and nothing to fold
  try {
    fs.unlinkSync(path.join(MERGE_QUARANTINE_DIR, sourceFile));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"; // already gone is a genuine success, never a fold-worthy failure
  }
}

/**
 * THE ONE place `pendingUnresolvedQuarantines` entries at `indices` get consumed into a single armed
 * entry under `key` — shared by {@link activeMergeQuarantineFor}'s lazy-graduation branch and
 * {@link enterMergeQuarantine}'s own pending-merge branch (card 188b145f, round 3; Delta Code Review
 * `f61b7f6e` found the two callers had drifted — `enterMergeQuarantine`'s own inline copy never spliced
 * or folded on a FAILED write). `extra` is an additional entry to union in last (a fresh raise, for
 * `enterMergeQuarantine`) — omit it for a bare graduation query, which has nothing else to union.
 *
 * Splices every matched index out of `pendingUnresolvedQuarantines` UNCONDITIONALLY, before the durable
 * write is even attempted — enforcement for THIS process must not wait on disk I/O succeeding, and a
 * LATER query/raise must never re-discover these as still pending (that re-discovery, via a stale
 * `findIndex` that only ever consumed the first match, is the whole defect class this helper exists to
 * close once, for every caller, rather than per call site).
 *
 * @decision be79f4d5 — every matched entry's own `sourceFile` is stripped from the unioned
 * `orphanLatchFiles` BEFORE the write is attempted, or a dangling self-reference falsely "protects" a
 * file this same write is about to delete on success.
 *
 * On success, every matched `sourceFile` is deleted via {@link deleteSourceLatchIfSuperseded} (a safe
 * per-file no-op, looped). On FAILURE, every matched `sourceFile` (skipping only one that already equals
 * the fresh write target) is folded into the armed entry's `orphanLatchFiles` instead — so a raw
 * clear-by-id of ANY of their stale hashes keeps them, never destroying the quarantine's only durable copy.
 *
 * @decision 8a1bc2ef (item 2) — a per-file delete failure (EBUSY) on an otherwise-successful write is
 * folded into `orphanLatchFiles` too, like the whole-write failure branch — see the decision record for
 * the untracked-file/fail-closed-reboot repro this closes.
 *
 * @decision 8a1bc2ef (item 1) — `armedKeys` is UNIONED and armed at every one of those keys, never
 * overwritten to `[key]` alone — see the decision record for the dual-arm stranding this closes.
 *
 * @decision e1cb7d33 — `skipDegradedOccupantGuard` forwards to both own `writeMergeQuarantineLatch` calls;
 * passed `true` ONLY by {@link enterMergeQuarantine}'s own call sites (a RAISE must persist). Every other
 * caller (`activeMergeQuarantineFor`, a QUERY) leaves it `false`. See the decision record.
 */
function consumeMatchedPendingsIntoArmedEntry(
  indices: number[],
  key: string,
  extra?: MergeQuarantineEntry,
  skipDegradedOccupantGuard = false,
): { armed: MergeQuarantineEntry; matched: PendingUnresolvedQuarantine[]; writeSucceeded: boolean; diverted?: true } {
  const matched = indices.map((i) => pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine);
  for (const i of [...indices].sort((a, b) => b - a)) pendingUnresolvedQuarantines.splice(i, 1); // descending so earlier indices stay valid
  const first = matched[0] as PendingUnresolvedQuarantine;
  let unioned = matched.slice(1).reduce((acc, p) => unionQuarantineEntries(acc, p.entry), first.entry);
  if (extra) unioned = unionQuarantineEntries(unioned, extra);
  // @decision 82032b5c (round 6, Follow-up b5c94cbe) — stamp every LOSING identity into
  // contributorRepoPaths here too (additive only, computed after both reduces above, against the FINAL
  // winner) — never refuses clear-by-id's own masked-hard-delete recurrence at this site otherwise.
  const contributingRepoPaths = extra ? [...matched.map((p) => p.entry.repoPath), extra.repoPath] : matched.map((p) => p.entry.repoPath);
  const losingRepoPaths = contributingRepoPaths.filter((p) => directPathIdentity(p) !== directPathIdentity(unioned.repoPath));
  if (losingRepoPaths.length > 0) {
    unioned = { ...unioned, contributorRepoPaths: [...new Set([...(unioned.contributorRepoPaths ?? []), ...losingRepoPaths])] };
  }
  const sourceFiles = matched.map((p) => p.sourceFile);
  const strippedOrphanLatchFiles = unioned.orphanLatchFiles?.filter((f) => !sourceFiles.includes(f));
  const armedKeys = [...new Set([...(unioned.armedKeys ?? []), key])];
  // @decision 500e307a — stamp provenanceTracked on the newly-armed in-memory entry too; never a
  // launder, since provenanceUnknown (if any) already arrived via unioned's own sticky OR and wins at
  // the next boot's parse regardless. See the decision record.
  //
  // @decision 43cf3b26 — never self-stamp `resolvedKey` away from an already-
  // informative value; fold it into `resolvedKeys` too — see the decision record's own "silent loss" section.
  const resolvedKeysForArm = unionResolvedKeysRetaining(
    unioned.resolvedKeys,
    unioned.resolvedKey !== undefined ? [unioned.resolvedKey] : [],
    `consumeMatchedPendingsIntoArmedEntry(${unioned.repoPath})`,
  );
  let armed: MergeQuarantineEntry = {
    ...unioned,
    resolvedKey: isInformativeKey(unioned, key) ? unioned.resolvedKey : key,
    resolvedKeys: resolvedKeysForArm.length > 0 ? resolvedKeysForArm : undefined,
    armedKeys, orphanLatchFiles: strippedOrphanLatchFiles, provenanceTracked: true,
  };
  // @decision 8db913e2 (round 3) — the Round-3 half of the anchor below: its own Do-nots live in the core record.
  // @decision sha:e5cb5b80 (round 2; round 3 — now also the ONE read for the write below, per
  // foldInOnDiskTokensIfMarked's own doc) — fold on-disk tokens forward before arming, so every caller
  // here sets an in-memory record matching the durable bytes.
  // @decision 2dd97aaa (Follow-up 58957b1e) — this union only ever ADDS matched pendings' tokens, never
  // drops any — tokens/contributorRepoPaths drops are empty.
  // @decision 4e987303 (round 3) — `sourceFiles` were just stripped from `armed.orphanLatchFiles` above
  // (be79f4d5) — drop them here too, or a marked disk record's own union resurrects the dangling
  // self-reference this strip exists to prevent.
  const droppedHere: DroppedSets = { ...NO_DROPS, orphanLatchFiles: new Set(sourceFiles) };
  const folded = foldInOnDiskTokensIfMarked(quarantinePathForKey(key), armed, droppedHere, activeQuarantines);
  if (folded === "unreadable") {
    if (skipDegradedOccupantGuard) {
      // @decision 6c04633d — a divert union keeps the RAISER's own identity for the raiser's own tokens;
      // never fold one identity's tokens into a record keyed to a DIFFERENT identity — group matched
      // entries by identity and divert each identity separately (decision record, Follow-up 6c04633d).
      const raiserIdentity = directPathIdentity((extra ?? first.entry).repoPath);
      const ownGroup = matched.filter((p) => directPathIdentity(p.entry.repoPath) === raiserIdentity);
      const foreignGroups = new Map<string, PendingUnresolvedQuarantine[]>();
      for (const p of matched) {
        const id = directPathIdentity(p.entry.repoPath);
        if (id === raiserIdentity) continue;
        const group = foreignGroups.get(id);
        if (group) group.push(p); else foreignGroups.set(id, [p]);
      }
      let raiserUnion = ownGroup.reduce((acc, p) => unionQuarantineEntries(acc, p.entry), extra ?? (ownGroup[0] as PendingUnresolvedQuarantine).entry);
      // @decision 6c04633d (M2) — PRESERVE the field set this function's own `armed` object always
      // stamped before a divert (resolvedKey/armedKeys/provenanceTracked, `500e307a`) — this card is
      // about identity partition, never about what a divert record carries. See the decision record.
      // @decision 43cf3b26 — never self-stamp away an already-informative
      // `resolvedKey` here either — same `isInformativeKey` guard as this function's own main arm above.
      raiserUnion = {
        ...raiserUnion,
        resolvedKey: isInformativeKey(raiserUnion, key) ? raiserUnion.resolvedKey : key,
        armedKeys: [...new Set([...(raiserUnion.armedKeys ?? []), key])],
        provenanceTracked: true,
      };
      // @decision 6c04633d (b) — fold EVERY own-group sourceFile in UNCONDITIONALLY, never excluding the
      // assumed fresh-divert filename — `divertRaiseEntry` may instead reuse an unmatched same-identity
      // pending's own `base.sourceFile`, leaving an excluded file untracked and fail-open at reboot.
      const ownSourceFiles = ownGroup.map((p) => p.sourceFile);
      if (ownSourceFiles.length > 0) {
        raiserUnion = { ...raiserUnion, orphanLatchFiles: [...new Set([...(raiserUnion.orphanLatchFiles ?? []), ...ownSourceFiles])] };
      }
      // @decision af948556 — an `ownGroup` member can already be an 883e29bc/64283e06 boot twin, armed
      // under a DIFFERENT key — re-point it (replacement only, never a union source, c9114934) before
      // diverting, or that slot is stranded holding a stale, pre-raise snapshot. See the decision record.
      for (const p of ownGroup) replaceEntryEverywhere(activeQuarantines, p.entry, raiserUnion);
      // Raise: divert this union rather than arm/write at `key`'s own final — e1cb7d33 still holds via
      // the divert. `key` itself is never armed here (this raise's own final goes through the divert,
      // never `activeQuarantines.set(key, ...)`) — see the `replaceEntryEverywhere` call just above for
      // why a DIFFERENT, pre-existing key can already hold this identity regardless.
      divertRaiseEntry(raiserUnion);
      // Every OTHER identity's own matched entries never touched the raiser's write at all — put each
      // group straight back under its OWN identity, merged only within itself (never across identities).
      for (const group of foreignGroups.values()) {
        if (group.length === 1) {
          // Content genuinely unchanged — re-insert the exact same object, never rewritten or re-pointed.
          pendingUnresolvedQuarantines.push(group[0] as PendingUnresolvedQuarantine);
          continue;
        }
        const base = group.reduce((a, b) => (a.entry.enteredAt <= b.entry.enteredAt ? a : b));
        const others = group.filter((p) => p !== base);
        let foreignUnion = others.reduce((acc, p) => unionQuarantineEntries(acc, p.entry), base.entry);
        const otherSourceFiles = others.map((p) => p.sourceFile);
        foreignUnion = { ...foreignUnion, orphanLatchFiles: [...new Set([...(foreignUnion.orphanLatchFiles ?? []), ...otherSourceFiles])] };
        // @decision 67136b71 — a foreign-group member can ALSO be an 883e29bc/64283e06 boot twin, armed
        // under a DIFFERENT key — re-point it (replacement only, never a union source, c9114934) before
        // re-inserting, or that slot is stranded holding a stale, pre-raise snapshot.
        for (const p of group) replaceEntryEverywhere(activeQuarantines, p.entry, foreignUnion);
        // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to, never
        // `base.sourceFile` unconditionally: a marked basename redirects to a fresh record instead.
        // @decision 2dd97aaa (Follow-up 535fd69d) — `foreignUnion` only ever UNIONS this group's own members; it never drops
        // a token, so `droppedTokens` is empty.
        const written = writePendingDivertFile(base.sourceFile, foreignUnion, new Set());
        if (written.ok) {
          if (written.entry !== foreignUnion) replaceEntryEverywhere(activeQuarantines, foreignUnion, written.entry);
          pendingUnresolvedQuarantines.push({ entry: written.entry, sourceFile: written.filename });
        } else {
          // @decision 59e758e5 (round 3) — never unlink here: this write was not proven secured
          // elsewhere (the round-1 "strict subset" reasoning was retracted — see the decision record).
          // @decision bdb09095 — track the stranded tmp's basename into orphanLatchFiles (never the
          // absolute path, never unlink — 59e758e5 still stands) so a later full lift's own sweep finds
          // and cleans it; boot's tmp-recovery pass is now a backstop only, not the expected outcome.
          if (written.strandedTmp) {
            const trackedForeignUnion: MergeQuarantineEntry = {
              ...foreignUnion,
              orphanLatchFiles: [...new Set([...(foreignUnion.orphanLatchFiles ?? []), path.basename(written.strandedTmp)])],
            };
            replaceEntryEverywhere(activeQuarantines, foreignUnion, trackedForeignUnion);
            foreignUnion = trackedForeignUnion;
          }
          pendingUnresolvedQuarantines.push({ entry: foreignUnion, sourceFile: base.sourceFile });
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] could not durably persist a merged sibling pending latch for ${foreignUnion.repoPath} at ${base.sourceFile} after an unrelated raise's own divert — tracked its stranded tmp into orphanLatchFiles so a later clear's own sweep can still find and clean it; the PRE-EXISTING durable state there is left UNTOUCHED (still enforced in THIS process).`);
        }
      }
      return { armed: raiserUnion, matched, writeSucceeded: true, diverted: true };
    }
    // Non-raise (graduation/sibling-absorb): arm `armed` unchanged (no union was possible) and treat the
    // write as refused, exactly like the pre-round-3 chokepoint already did for this same outcome — fall
    // through to the ordinary arm+refused-write bookkeeping below rather than calling the write at all.
  } else {
    armed = folded;
  }
  // @decision 96e6aa58 (round 2) — anchor set = extra (if any) + every matched pending entry's own object;
  // each is being consumed into this union, so re-pointing what it already owns is correct and matches
  // main. Gate non-anchor keys on ownership by ANY anchor, then replaceEntryEverywhere per anchor.
  const anchors: MergeQuarantineEntry[] = extra ? [extra, ...matched.map((p) => p.entry)] : matched.map((p) => p.entry);
  for (const k of armedKeys) {
    if (k === key) { activeQuarantines.set(k, armed); continue; }
    if (anchors.some((o) => entryStillOwnsKey(k, o))) activeQuarantines.set(k, armed);
  }
  for (const o of anchors) replaceEntryEverywhere(activeQuarantines, o, armed);
  // @decision 97cff6db (round 4) — pass `key` explicitly, never derived from `armed.repoPath` — same
  // "never trust entry.repoPath at a site that can see a degraded identity" rule as every boot write site.
  //
  // @decision 8db913e2 (round 3) — `writeSucceeded` is forced `false` without calling the write at all
  // when the fold above already determined "unreadable" for a non-raise caller — the chokepoint would
  // only re-read the SAME file and reach the SAME answer (ONE READ PER WRITE).
  // @decision 2dd97aaa (Follow-up 58957b1e) — `armed` is a union (above), never a token narrowing.
  // @decision 4e987303 (round 3) — `droppedHere` is a no-op here (reconciledAlready:true means the
  // chokepoint never re-reads `dropped` at all), passed for consistency with the fold call above.
  const writeResult = folded === "unreadable" ? false : writeLatchAndAdopt(activeQuarantines, armed, droppedHere, false, key, skipDegradedOccupantGuard, true);
  const writeSucceeded = writeResult !== false;
  if (writeResult !== false) armed = writeResult;
  if (writeSucceeded) {
    const failedToDelete = sourceFiles.filter((sourceFile) => !deleteSourceLatchIfSuperseded(sourceFile, armed, key));
    if (failedToDelete.length > 0) {
      const updated: MergeQuarantineEntry = { ...armed, orphanLatchFiles: [...new Set([...(armed.orphanLatchFiles ?? []), ...failedToDelete])] };
      // @decision 96e6aa58 — same-identity rebuild of `armed` itself: route through replaceEntryEverywhere,
      // never a bare per-key `.set()` — safe here because every slot currently holding `armed` by
      // reference was already placed there correctly by the fix above (never a slot belonging to W).
      replaceEntryEverywhere(activeQuarantines, armed, updated);
      armed = updated;
      // @decision 4e987303 (round 4, nit) — NO_DROPS here, never `droppedHere`: `armed` just re-ADDED
      // `failedToDelete` back in (kept, not dropped) — the ORIGINAL drop set would be wrong here.
      const rewriteResult = writeLatchAndAdopt(activeQuarantines, armed, NO_DROPS, false, key, skipDegradedOccupantGuard, true);
      if (rewriteResult === false) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] graduated ${armed.repoPath} but could NOT re-persist it after ${failedToDelete.length} stale source file(s) (${failedToDelete.join(", ")}) failed to unlink — those file(s) stay on disk, UNTRACKED by this entry's own bookkeeping in THIS process; a restart may re-arm this quarantine from them (fail-closed, never open, but investigate the unlink failure).`);
      } else {
        armed = rewriteResult;
      }
    }
  } else {
    // @decision 97cff6db (round 5) — key off `key`, never `armed.repoPath` — same rule as the write above.
    const freshWriteTarget = path.basename(quarantinePathForKey(key));
    const toFold = sourceFiles.filter((f) => f !== freshWriteTarget);
    if (toFold.length > 0) {
      const updated: MergeQuarantineEntry = { ...armed, orphanLatchFiles: [...new Set([...(armed.orphanLatchFiles ?? []), ...toFold])] };
      // @decision 96e6aa58 — same-identity rebuild, same reason as the success branch above.
      replaceEntryEverywhere(activeQuarantines, armed, updated);
      armed = updated;
    }
  }
  return { armed, matched, writeSucceeded };
}

/**
 * A fresh, successful read of `final` RIGHT NOW, proving every token physically there is already one of
 * `candidateTokens` — the tokens this clear is about to durably drop. ENOENT/EISDIR (nothing real there)
 * is trivially covered; any OTHER read failure, corrupt/unparsable JSON, or a real on-disk token not in
 * `candidateTokens`, cannot be proven safe.
 *
 * @decision dd34da46 (Item 1) — see the decision record for the stale-mark-outliving-a-transient-read-failure
 * shape this closes, and why this content-containment check differs from round 5 of `63e49ee2`'s
 * forbidden identity-only detector trust.
 *
 * @decision sha:5477a9fc (95ea8d3f, Round 2) — corrupt/unparsable content is NO LONGER trivially covered — a corrupt
 * latch can be a card-882d6cff shared backing for SEVERAL distinct claimants at once, and unparseable
 * content can never prove it holds nothing but `candidateTokens`' own tokens. See the decision record.
 *
 * @decision 495fd320 — a bare scalar (number/string/boolean, never `null`) now ALSO counts as "cannot
 * prove coverage" rather than vacuously `true`, a strictly safer tightening. See the decision record.
 */
function markedFinalFullyCoveredByClear(final: string, candidateTokens: string[]): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(final, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "EISDIR";
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; } // corrupt — cannot prove coverage
  if (!isReadableLatchRecord(parsed)) return false; // e.g. the bare literal `null` — cannot prove coverage
  // @decision 25f6a7dc — tests the RAW on-disk tokens, each covered by being cleared NOW (candidateTokens)
  // or ALREADY tombstoned (clearedTokens) — never `.surviving` alone, which folds "already cleared"
  // silently into the array instead of deciding it here. See the decision record.
  // @decision 8bc779f0 (round 3) — `recordIdentity` (this record's OWN repoPath, `undefined` when not a
  // validated string) scopes the clearedTokens half — a token cleared under a DIFFERENT identity must
  // never count as coverage for THIS record. `undefined` fails CLOSED (never covered by clearedTokens).
  const recordIdentity = typeof parsed.repoPath === "string" ? parsed.repoPath : undefined;
  // @decision d5d705f5 (M2 follow-up) — never let this memo cell outlive this one synchronous frame;
  // share it between this read and the `.every()` below, never recompute separately for each.
  const identityMemo: IdentityGateMemo = {};
  const { raw: onDiskTokens } = readSurvivingOnDiskTokens(parsed, recordIdentity, identityMemo);
  return onDiskTokens.every((t) => candidateTokens.includes(t) || tokenTombstonedForIdentity(t, recordIdentity, identityMemo));
}

/** Test-only pass-through to {@link markedFinalFullyCoveredByClear} — this module's own functions are not
 *  exported, so a unit test exercising its own memo-sharing fix (card d5d705f5, M2 follow-up) needs a
 *  seam that doesn't require driving the whole clear state machine. Never imported by `index.ts` — the
 *  `TestOnly` suffix is load-bearing: `no-src-testonly-import-guard.mjs` matches `/TestOnly$/`
 *  specifically to catch a future import of this exact kind of seam into production code. */
export function markedFinalFullyCoveredByClearTestOnly(final: string, candidateTokens: string[]): boolean {
  return markedFinalFullyCoveredByClear(final, candidateTokens);
}

/**
 * @decision 656fdf39 (CR 66fad7ed round 2) — before a clear decides anything, re-ingest a marked
 * basename's real content as a successful boot read would (reusing {@link latchEntryFromParsedRecord}/
 * {@link detectUnknownProvenance}); the decision record's "Round 2" has the full rationale.
 *
 * Gated on {@link isUnreadablePlaceholderEntry}: a bare placeholder was never independently verified, so
 * adopting disk's content wholesale is safe. A NON-placeholder entry is returned UNCHANGED — touching its
 * tokens could adopt a degraded-key co-occupant's own token (CR 66fad7ed's B1 adversarial probe); see the
 * record for why the pre-existing coverage check, not this function, must be what refuses that shape.
 *
 * @decision 656fdf39 (CR d1e02886 round 3) — ONLY called from the three identity-wide human clear routes
 * (gated via `identityWideHumanClear:true`, never a token-scoped clear). Every disk field is now UNIONED
 * into `entry`'s own, never overwritten either direction.
 */
function reconcileClearedEntryIfPlaceholder(entry: MergeQuarantineEntry, physicalPath: string): MergeQuarantineEntry {
  if (!isUnreadablePlaceholderEntry(entry)) return entry;
  let raw: string;
  try { raw = fs.readFileSync(physicalPath, "utf8"); } catch { return entry; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return entry; } // corrupt — nothing usable to re-ingest
  if (!isReadableLatchRecord(parsed)) return entry; // e.g. the bare literal `null`
  if (typeof parsed.repoPath !== "string" || directPathIdentity(parsed.repoPath) !== directPathIdentity(entry.repoPath)) return entry; // a different identity — never ours to adopt
  if (isPlaceholderEntryShape(parsed) || typeof parsed.branch !== "string" || typeof parsed.reason !== "string") return entry; // still not genuine content
  // @decision 0bc6305a — the build is now the ONE shared {@link buildReingestedEntryFromDisk}, also used
  // by {@link reconcileMarkedBasenameBeforeWrite}'s own reingest arm; this caller has nothing of its own
  // to drop ({@link NO_DROPS}) and reads live `activeQuarantines` as its ownership map.
  return buildReingestedEntryFromDisk(physicalPath, entry, parsed as Record<string, unknown> & { repoPath: string; branch: string; reason: string }, NO_DROPS, activeQuarantines, "reconcileClearedEntryIfPlaceholder");
}

/** Test-only pass-through to {@link reconcileClearedEntryIfPlaceholder} — this module's own functions are
 *  not exported, so a unit test pinning its exact return SHAPE (card 0bc6305a: an empty
 *  orphanLatchFiles/contributorRepoPaths union collapses to `undefined`, never a defined `[]`) needs a
 *  seam that doesn't require driving the whole clear-decision machinery (which may or may not lift the
 *  entry depending on unrelated refusal reasons, making the reconciled intermediate unobservable through
 *  any real entry point). Never imported by `index.ts` — the `TestOnly` suffix is load-bearing, same
 *  precedent as {@link markedFinalFullyCoveredByClearTestOnly}. */
export function reconcileClearedEntryIfPlaceholderTestOnly(entry: MergeQuarantineEntry, physicalPath: string): MergeQuarantineEntry {
  return reconcileClearedEntryIfPlaceholder(entry, physicalPath);
}

/** Best-effort; a missing file is not an error. Never throws. Also sweeps any leftover `.json.tmp-<pid>`
 *  residue for KEY — a failed write DELIBERATELY leaves its tmp behind (round 2: it's the only durable
 *  record of an active quarantine until resolved) — HERE, at clear time, is where it gets swept.
 *
 * @decision 54054c01 — takes a raw KEY, never a repoPath: a clear must address BOTH a key an entry is
 * armed under, not just the one `canonicalRepoLockKey(repoPath)` recomputes fresh right now.
 *
 * @decision e1cb7d33 — an ordinary clear through this function is OUT OF SCOPE for the WRITE-side
 * degraded-occupant guard (never refused — `d4b25feb`/`e1cb7d33` already ruled the clear must proceed).
 *
 * @decision c9114934 — `clearingRepoPath`, when passed, durably copies a DIFFERENT degraded occupant's
 * content aside BEFORE the unconditional unlink below — see the decision record. The unlink itself is
 * unaffected either way: this never refuses, only protects.
 *
 * @decision d163aef5 (round 4) — supersedes round 3's resolvability gate: `clearIdentity` is a PRIMARY
 * ownership check; `clearedEntry`'s token-overlap protect is now an UNCONDITIONAL backstop. Neither
 * gates on resolvability. See the decision record's "Round 4" section.
 *
 * @decision d163aef5 (round 5) — a `foreignPending` claim can name THIS file even when its on-disk
 * content is genuinely the clearer's own (a prior eviction's inference, see
 * `armKeyUnlessDegradedCollision`); gate the protect on content identity, not the claim alone.
 *
 * @decision d2582692 — `clearedEntry`'s protect now also receives `clearIdentity`, and {@link
 * protectForeignTmpResidueBeforeSweep} protects a FOREIGN occupant's own tmp residue at this key before
 * the unconditional sweep below. See the decision record.
 *
 * @decision 4900c365 — a protect call that FAILS to durably write must not be followed by the unlink it
 * was guarding against: `final` is left on disk (never unlinked) whenever any protect call above
 * returns `false` — the failed tmp-residue case protects itself (see that function's own doc).
 *
 * @decision 63e49ee2 — `false` now also covers a read failure of UNKNOWN cause (no content was ever
 * parsed), for both `final` (this function's own unlink below) and a tmp residue (protected inside
 * {@link protectForeignTmpResidueBeforeSweep} itself). See the decision record.
 *
 * @decision sha:5477a9fc (95ea8d3f, Round 2, Critical) — returns the repoPaths of every SURVIVING structural shared
 * claimant ({@link survivingSharedClaimRepoPaths}) that kept `final` on disk (empty if none) — a check
 * that never yields to `provenCoverage`. See the decision record.
 */
// @decision 1fea8b15 — `clearIdentity` is REQUIRED, never optional: every current caller already passes
// a real `directPathIdentity(...)` value, and the content-check protection above depends on it structurally.
function deleteMergeQuarantineLatchByKey(key: string, clearingRepoPath: string | undefined, clearedEntry: MergeQuarantineEntry | undefined, clearIdentity: string, liftedKeys: ReadonlySet<string>, identityWideHumanClear: boolean, pendingBeingRemoved?: ReadonlySet<PendingUnresolvedQuarantine>): { kept: Array<{ repoPath: string; sourceFile: string }>; relocated: Array<{ repoPath: string; sourceFile: string }>; contentKept: Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }>; unattributed?: true; writeFailed?: true; unlinkFailedFiles?: string[] } {
  const final = quarantinePathForKey(key);
  // @decision 4b06875f (Round 2/3) — every key THIS clear is itself touching, never
  // `key` alone — the caller computes it (via `ownedKeysIncluding`/`keysToLift`) and must pass it
  // explicitly; see the decision record's Follow-up 78fccd3f for why there is deliberately no default.
  // @decision 0dc514dc — ONLY when neither protect call below would read `final` at all (both
  // `clearingRepoPath`/`clearedEntry` absent) — a new read here otherwise steals an injected-failure
  // slot several tests key to a specific read NUMBER. See the decision record's Follow-up.
  const contentClaimants = clearIdentity && !clearingRepoPath && !clearedEntry
    ? survivingTokenHolderRepoPaths(readFinalOnDiskSurvivingTokens(final), clearIdentity)
    : [];
  let finalProtectOk = true;
  // @decision 182c01cc — collects every protect call's own already-computed `persisted`, never re-derived
  // — `sharedClaimants`/`contentClaimants` below are keyed on the OLD filename and can't see a co-occupant
  // a successful protect just moved OFF it. See the decision record.
  //
  // @decision 182c01cc (round 4, CR3 MAJOR) — split by `r.relocated`; a double-fault stays KEPT, never
  // relocated — see ProtectResult's own doc and the decision record's "Round 4" section.
  const persistedRelocated: Array<{ repoPath: string; sourceFile: string }> = [];
  const persistedKept: Array<{ repoPath: string; sourceFile: string }> = [];
  const collectPersisted = (r: ProtectResult) => { if (r.persisted) (r.relocated ? persistedRelocated : persistedKept).push(r.persisted); };
  if (clearingRepoPath) {
    // @decision 4913e721 — thread `clearedEntry` through as `knownOccupant`: this clear's own caller
    // already deleted that identity's live map slot before this read runs, so only this pre-delete
    // snapshot can still recover a memory-only `provenanceUnknown`.
    const r = protectDegradedOccupantBeforeDelete(final, clearingRepoPath, undefined, liftedKeys, clearedEntry);
    finalProtectOk = r.ok && finalProtectOk;
    collectPersisted(r);
  }
  if (clearIdentity) {
    const finalBasename = path.basename(final);
    const foreignPending = pendingUnresolvedQuarantines.find((p) => p.sourceFile === finalBasename && directPathIdentity(p.entry.repoPath) !== clearIdentity);
    if (foreignPending) {
      const contentIdentity = quarantineFileRepoPathIdentity(final);
      if (contentIdentity !== clearIdentity) {
        // @decision 69635a8d — never act on `foreignPending`'s own claim to `final` unverified: a boot-
        // time degraded-entry eviction can durably mis-associate it with the WRONG physical file. Verify
        // against `final`'s own real content (read once, above) first.
        const pendingClaimIdentity = directPathIdentity(foreignPending.entry.repoPath);
        const liftedEntryIdentity = clearedEntry ? directPathIdentity(clearedEntry.repoPath) : undefined;
        if (contentIdentity !== undefined && contentIdentity !== pendingClaimIdentity
          && liftedEntryIdentity !== undefined && contentIdentity === liftedEntryIdentity) {
          // Case (b): the claim is STALE — `final` genuinely belongs to the entry THIS clear is itself
          // lifting (`clearedEntry`), never to `foreignPending`'s own identity. Never protect under a false
          // identity (that is exactly how a legacy union's own real record gets relocated out from under
          // it instead of being cleanly lifted) — drop the stale claim outright so it can never misattribute
          // this physical file again on a later clear or boot. A fresh `indexOf` immediately before the
          // splice, never a precomputed index — mirrors every other removal site in this module (9c681680).
          const staleIdx = pendingUnresolvedQuarantines.indexOf(foreignPending);
          if (staleIdx !== -1) pendingUnresolvedQuarantines.splice(staleIdx, 1);
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] dropping a stale pending claim on ${finalBasename}: tracked as belonging to '${foreignPending.entry.repoPath}', but its real on-disk content genuinely names '${clearedEntry!.repoPath}' (the entry this clear is itself lifting) — the pending claim was never correct (likely a boot-time degraded-eviction inference artifact); removed so it can never misattribute this physical file again.`);
        } else {
          // Case (a) (content confirms the pending claim), case (c) (content names a genuinely THIRD
          // identity — protect under what the content itself says, never the stale pending label), or
          // case (d) (unreadable/unparseable — `contentIdentity` is `undefined`; unchanged, fail-closed
          // exactly as before this card: protect under the pending label, the only identity available).
          const occupantRepoPath = contentIdentity !== undefined && contentIdentity !== pendingClaimIdentity
            ? contentIdentity
            : foreignPending.entry.repoPath;
          const r = protectOccupantContentBeforeDelete(final, occupantRepoPath, clearIdentity, liftedKeys);
          finalProtectOk = r.ok && finalProtectOk;
          collectPersisted(r);
        }
      }
    }
  }
  if (clearedEntry) {
    const r = protectUnincorporatedOccupantBeforeDelete(final, clearedEntry, clearIdentity, liftedKeys);
    finalProtectOk = r.ok && finalProtectOk;
    collectPersisted(r);
  }
  // @decision 63e49ee2 (round 5) — ALWAYS, unconditionally: a fresh read or a detector "none" never
  // overrides a mark — only a durable rename-over or copy-aside (both already removed it by this point).
  //
  // @decision dd34da46 (Item 1) — a THIRD way to settle a mark: a fresh content read
  // proving every token in `final` is one THIS clear is dropping, with the mark itself dropped only AFTER
  // the unlink below CONFIRMS removal. See the decision record for the N4 EPERM/EBUSY ordering fix.
  const finalBasename = path.basename(final);
  const marked = keptUnreadableLatchFiles.has(finalBasename);
  const provenCoverage = marked && finalProtectOk && !!clearedEntry && markedFinalFullyCoveredByClear(final, clearedEntry.tokens);
  if (marked && !provenCoverage) finalProtectOk = false;
  // @decision sha:5477a9fc (95ea8d3f, Round 2, Critical, CR c9af122d) — a SURVIVING structural shared claim on this
  // exact file is NEVER overridden by provenCoverage (or anything else above) — see this function's own
  // doc. Checked last, after every other signal, so it can only ever narrow `finalProtectOk` further.
  const sharedClaimants = survivingSharedClaimRepoPaths(finalBasename);
  if (sharedClaimants.length > 0) finalProtectOk = false;
  // @decision 0dc514dc — `contentClaimants` (computed at this function's own top, before any mutation
  // above) is NEVER overridden by `provenCoverage` either — same "checked last, only ever narrows"
  // posture as `sharedClaimants`, applied to a content-based rather than structural claim.
  if (contentClaimants.length > 0) finalProtectOk = false;
  const keptClaimants = [...new Set([...sharedClaimants, ...contentClaimants])];
  // @decision 702b4241 (round 2) — set ONLY in the bare "kept, no claimant to name" branch below — the
  // ONE shape this function's own return had no way to represent at all (card 702b4241's own basename-
  // only unreadable mark, with no foreign identity attached), silently losing the keep at every caller.
  let unattributedKept = false;
  // @decision d2592cd5 (round 4, card 3d4467cf) — a non-ENOENT unlink failure here IS a write failure:
  // `final` still physically holds whatever tokens this clear meant to remove. Surfaced so every caller
  // can fold it into its own `anyWriteFailed`/`writeFailedIdentitiesThisCall` — see the decision record.
  let ownFinalWriteFailed = false;
  const unlinkFailedFiles: string[] = [];
  if (finalProtectOk) {
    let unlinkConfirmed = true;
    try {
      fs.unlinkSync(final);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") unlinkConfirmed = false;
    }
    // @decision a6690287 — an unconfirmed unlink of `final` is an unattributed keep (latchKept), ENOENT is
    // confirmed. Never widen to `anyWriteFailed => latchKept`: other write failures keep the clean return.
    if (!unlinkConfirmed) { ownFinalWriteFailed = true; unattributedKept = true; unlinkFailedFiles.push(finalBasename); }
    if (provenCoverage) {
      if (unlinkConfirmed) {
        keptUnreadableLatchFiles.delete(finalBasename);
      } else {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] ${finalBasename} could not be CONFIRMED removed (an EPERM/EBUSY-shaped unlink failure) even though its content was just proven fully covered by this clear — the mark stays set, fail-closed, until a later successful read or delete resolves it.`);
      }
    } else if (!unlinkConfirmed) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] ${finalBasename}'s own unlink could not be CONFIRMED (an EPERM/EBUSY-shaped failure) — it may still physically hold tokens this clear meant to remove; the caller must withhold any durable tombstone for this clear until that is resolved.`);
    }
    // @decision sha:e5cb5b80 (round 4, CR3 BLOCKER 1) — NEVER tombstone here: `finalProtectOk` true also
    // covers "copied aside, still enforced". The caller's own top-level clear tombstones once, at its own
    // end, via `tombstoneIfNotSurviving` — the only place that knows the full outcome.
  } else if (keptClaimants.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] keeping ${finalBasename} on disk — ${keptClaimants.length} other claimant(s) still depend on it (${keptClaimants.join(", ")}); never destroyed, even though this clear's own content coverage would otherwise be proven.`);
  } else {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] keeping ${path.basename(final)} on disk — a foreign occupant's content could not be durably protected (or could not be read) before this clear; see the error just above. It also stays marked kept in THIS PROCESS (a real self-owned record, or a basename-only read-failure mark), not only after a later boot.`);
    unattributedKept = true;
  }
  // @decision 182c01cc (round 2, finding 1) — fold this sweep's OWN relocations (and, round 4, its own
  // kept double-faults) in too; it used to discard them, so a clear whose only foreign content sat in a
  // tmp residue returned a bare success.
  let clearIdentityOwnTmpTokensByFile: Array<{ sourceFile: string; tokens: string[] }> = [];
  if (clearIdentity) {
    const tmpResult = protectForeignTmpResidueBeforeSweep(key, clearIdentity, liftedKeys);
    persistedRelocated.push(...tmpResult.relocated);
    persistedKept.push(...tmpResult.kept);
    clearIdentityOwnTmpTokensByFile = tmpResult.ownTokensByFile;
  }
  // @decision be79f4d5 (round 3) — reference-aware, never the unconditional-by-hash sibling: a same-hash
  // tmp a DIFFERENT, surviving entry's own `orphanLatchFiles` still lists must not be destroyed just
  // because THIS key's own entry is being legitimately cleared.
  //
  // @decision 1fea8b15 — never the removed unconditional mode here again: it let a resolvable-now (or
  // repoPath-less) foreign tmp be deleted with zero content check, destroying its sole durable token copy.
  //
  // @decision 1fea8b15 (round 2) — `clearIdentityOwnTmpTokensByFile` folds in ONLY for an identity-WIDE
  // human clear, and even then STRICTLY per-file (see that function's own doc) — a narrower token-scoped
  // clear must never get it, and no file's own tokens may ever cover a DIFFERENT file's own check.
  //
  // @decision 656fdf39 (CR 66fad7ed round 2) — pass `clearedEntry`: a marked same-hash tmp residue can
  // now be re-ingested (iff still a bare placeholder) and discharged once proven covered, never kept forever.
  // @decision 656fdf39 (CR d1e02886 round 3) — and pass `identityWideHumanClear` straight through, unmodified.
  // @decision 25d0d45b — `excludeIdentities: new Set([clearIdentity])`: the caller already removed
  // `clearIdentity` from `activeQuarantines` before this runs — see the decision record.
  // @decision f8e11853 — `freedKeys: new Set([key])`: this call is the one site that genuinely frees `key` before
  // it runs, so it also arms/classifies any foreign tmp residue filed under a DIFFERENT hash whose own
  // content canonicalises onto `key`.
  // @decision c4f0d786 — exempt ONLY the pending entry OBJECTS the caller will remove later in this call (`pendingBeingRemoved`), never the whole identity: an untied / reduced / unreduced same-identity entry stays pending and needs the file.
  const trailingSweep = sweepTmpResidueForHashIfUnreferenced(
    quarantineHashForKey(key),
    clearedEntry?.tokens ?? [],
    clearedEntry,
    identityWideHumanClear,
    identityWideHumanClear ? clearIdentityOwnTmpTokensByFile : [],
    new Set([clearIdentity]),
    new Set([key]),
    undefined,
    pendingBeingRemoved,
  );
  // @decision 1fea8b15 — fold this sweep's own REFERENCE-owned keeps in too, the same way
  // `protectForeignTmpResidueBeforeSweep`'s own result is folded a few lines above (content-checked mode
  // can now genuinely KEEP a tmp here, never just silently discard it from this function's own return).
  //
  // @decision 1fea8b15 (round 2, Code Review) — `contentKeptEntries` is NEVER folded into `kept`: it has
  // no live entry backing it (`0a783fb2`'s own rule) — returned as its own `contentKept` field instead.
  persistedKept.push(...trailingSweep.keptEntries);
  const contentKept = trailingSweep.contentKeptEntries;
  if (trailingSweep.anyUnattributed) unattributedKept = true;
  // @decision 59f4ebe8 — a tmp residue whose unlink failed still holds tokens this clear meant to remove.
  if (trailingSweep.unlinkFailed) ownFinalWriteFailed = true;
  unlinkFailedFiles.push(...trailingSweep.unlinkFailedFiles);
  // @decision 182c01cc (round 2/4) — two SEPARATE buckets, never merged: `kept` (never unlinked) and
  // `relocated` (moved to its own new sourceFile) are genuinely different physical outcomes.
  return {
    kept: [...keptClaimants.map((repoPath) => ({ repoPath, sourceFile: finalBasename })), ...persistedKept],
    relocated: persistedRelocated,
    contentKept,
    ...(unattributedKept ? { unattributed: true as const } : {}),
    ...(ownFinalWriteFailed ? { writeFailed: true as const } : {}),
    ...(unlinkFailedFiles.length > 0 ? { unlinkFailedFiles } : {}),
  };
}

/**
 * The Windows/MSYS-hook guidance appended to EVERY `enterMergeQuarantine` reason raised for an unconfirmed
 * KILL — ONE shared string, never hand-copied per call site, so a wording change lands in one place and
 * `test/quarantine-reason-windows-guidance.mjs` can assert every real call site carries it. Deliberately
 * does NOT say the repo is "probably/very likely fine" — names a concrete check instead.
 *
 * @decision b966962b — do not re-attempt a PID/creation-time or MSYS-`ps`-based confirmation mechanism for
 * this residual without reading the record first; both were verified non-viable on a real host.
 */
export const UNCONFIRMED_KILL_WINDOWS_GUIDANCE =
  "on Windows this commonly happens with an ordinary sh-based hook (husky/lefthook/pre-commit) whose MSYS " +
  "child process can't be confirmed dead; before clearing, check that no git/sh/hook process is still " +
  "running for this repo (Git-for-Windows' bundled `usr/bin/ps.exe -W`, or Task Manager filtered by the " +
  "hook's own tool name), then POST /internal/merge-quarantine/clear";

/**
 * Build an `enterMergeQuarantine` `reason` string for an UNCONFIRMED-KILL raise: `detail` (what actually
 * failed, specific to the call site) plus the shared {@link UNCONFIRMED_KILL_WINDOWS_GUIDANCE} clause — the
 * ONE place every such call site assembles this text, so the guidance can never drift between call sites or
 * be silently omitted at a new one. Every `enterMergeQuarantine` call raised from a `treeDeathUnconfirmed`
 * branch (`git/worktrees.ts`, `git/batch-merge.ts`, `git/writer.ts`) must route its `reason` through this —
 * never hand-build an equivalent string. NOT for the boot-time corrupt-latch fail-closed path
 * ({@link quarantineAllRegisteredFailClosed} below) — that cause has nothing to do with an unconfirmed kill
 * or MSYS hooks, and naming this guidance there would be actively misleading.
 */
export function unconfirmedKillReason(detail: string): string {
  return `${detail} — ${UNCONFIRMED_KILL_WINDOWS_GUIDANCE}`;
}

/**
 * The trailing route clause of {@link UNCONFIRMED_KILL_WINDOWS_GUIDANCE} — derived by slicing the
 * constant itself at its own last `", then "` marker, never hand-duplicated, so a future wording edit to
 * the guidance can't silently desync this from what a real raise actually embeds via {@link
 * unconfirmedKillReason}.
 */
const UNCONFIRMED_KILL_ROUTE_CLAUSE = UNCONFIRMED_KILL_WINDOWS_GUIDANCE.slice(UNCONFIRMED_KILL_WINDOWS_GUIDANCE.lastIndexOf(", then "));

/**
 * Strip exactly {@link UNCONFIRMED_KILL_ROUTE_CLAUSE} — and nothing else — out of an embedded `reason`
 * string, for a render site that must never name `/clear` (an AMBIGUOUS refusal; see {@link
 * remediationTextFor}'s own doc for why). Every real unconfirmed-kill raise builds its `reason` via
 * {@link unconfirmedKillReason}, which unconditionally appends the full guidance — route clause included
 * — correct for an ORDINARY (non-ambiguous) raise, where naming `/clear` is right, but wrong the instant
 * that SAME reason string is embedded inside an ambiguous refusal (round 5 CR `14877941`: the ambiguous
 * branch of `assertRepoNotQuarantined` embeds `q.reason` verbatim, so a real unconfirmed-kill raise's own
 * guidance still named `/clear` right next to `remediationTextFor`'s own single-route text). Matched
 * literally against the guidance CONSTANT (never a hand-typed duplicate, and never a loose regex) — a
 * reason that never carried the clause (not an unconfirmed-kill raise, or a legacy latch whose stored
 * reason predates this guidance's wording) passes through byte-identical, so this is safe to call
 * unconditionally wherever an ambiguous refusal embeds a free-text reason.
 *
 * @decision 82032b5c (round 5) — never embed a free-text reason in remediation output without stripping
 * any route it names; a reason built elsewhere can carry a route this call site must not repeat.
 */
export function stripUnconfirmedKillRouteClause(reason: string): string {
  return reason.includes(UNCONFIRMED_KILL_ROUTE_CLAUSE) ? reason.split(UNCONFIRMED_KILL_ROUTE_CLAUSE).join("") : reason;
}

/**
 * Matches ONLY {@link enterMergeQuarantine}'s own pending-divert filename shape — `pending-<24hex>.json`.
 * Deliberately disjoint, BY A DISTINCT PREFIX, from every other name this module writes: a canonical or
 * legacy key hash is always a BARE `<24hex>.json` with no prefix, and a safety-tmp/ordinary-tmp residue
 * always carries a `.tmp-...` suffix a bare `.json` final never does — so this can never collide with, or
 * be mistaken for, any of them.
 *
 * @decision d4b25feb — never write a pending-divert entry under a canonical/legacy key-hash filename — a
 * degraded, walked-up `canonicalRepoLockKey(repoPath)` may already belong to an unrelated entry. See the
 * decision record for the existing machinery this format reuses (boot's scan, graduation, clear-by-path).
 */
const PENDING_DIVERT_RE = /^pending-[0-9a-f]{24}\.json$/;

/** Matches a crash-left TORN-WRITE residue of {@link writePendingDivertFile}'s own fresh-divert write —
 *  the ORDINARY `.json.tmp-<pid>(-<hex>)?` shape every write in this module uses, just with the
 *  `pending-<24hex>` prefix instead of a bare hash (e.g. a process crash between this module's own
 *  `fsyncSync`/`close` and `renameSync`). Already correctly RECOVERED by PASS 1b's own pre-existing,
 *  content-based "no resolvedKey, unresolvable" branch with zero code changes (a pending-divert entry
 *  never carries `resolvedKey`, matching that branch's existing gate exactly) — this regex exists ONLY so
 *  {@link pendingLatchIdFor} can also derive a valid 24-hex id for it, mirroring {@link PENDING_DIVERT_RE}'s
 *  own branch below. */
const PENDING_DIVERT_TMP_RE = /^pending-[0-9a-f]{24}\.json\.tmp-\d+(-[0-9a-f]+)?$/;

/** Matches {@link pendingDivertCollisionFilenameFor}'s own output — a fresh mint diverted to a distinct
 *  filename because {@link pendingDivertFilenameFor}'s own deterministic path was already occupied by a
 *  different, still-live (or unreadable) record at mint time. Exists ONLY so {@link pendingLatchIdFor} can
 *  hash the whole basename for it, same posture as {@link PENDING_DIVERT_RE}'s own branch below — never
 *  written to directly by anything other than {@link mintPendingDivert}.
 *
 *  @decision 8a79dd31 */
const PENDING_DIVERT_COLLISION_RE = /^pending-[0-9a-f]{24}-collision-[0-9a-f]{8}\.json$/;

/** Matches a crash-left TORN-WRITE residue of {@link writePendingDivertFile}'s own write to a
 *  {@link pendingDivertCollisionFilenameFor} target — the SAME `.json.tmp-<pid>(-<hex>)?` shape
 *  {@link PENDING_DIVERT_TMP_RE} matches for an ORDINARY pending-divert file, just with the
 *  `-collision-<8hex>` infix inserted before `.json`. Already correctly RECOVERED by PASS 1b's own
 *  pre-existing, content-based "no resolvedKey, unresolvable" branch with zero code changes (same reason
 *  {@link PENDING_DIVERT_TMP_RE} needs no boot-side change either) — this regex exists ONLY so
 *  {@link pendingLatchIdFor} can also derive a valid id for it, rather than falling through to the generic
 *  `.json`-index cut (which recovers a non-24-hex basename `clearMergeQuarantineLatchFile` then rejects as
 *  an "invalid latch id").
 *
 *  @decision 8a79dd31 */
const PENDING_DIVERT_COLLISION_TMP_RE = /^pending-[0-9a-f]{24}-collision-[0-9a-f]{8}\.json\.tmp-\d+(-[0-9a-f]+)?$/;

/** Deterministic, collision-proof filename for a repoPath's own pending-divert entry — hashes
 *  {@link directPathIdentity}, NEVER `canonicalRepoLockKey` (which is exactly the degraded, walked-up
 *  value this format exists to avoid writing under). Determinism is a convenience (the SAME identity
 *  raising twice while still unresolvable reuses one file rather than minting garbage) — correctness never
 *  depends on it, since every match against this file is by entry CONTENT (`directPathIdentity`), never by
 *  filename. */
function pendingDivertFilenameFor(repoPath: string): string {
  return `pending-${createHash("sha256").update(directPathIdentity(repoPath)).digest("hex").slice(0, 24)}.json`;
}

/** A collision-suffixed fallback filename for `repoPath`'s own pending-divert entry — used ONLY by
 *  {@link mintPendingDivert} when {@link pendingDivertFilenameFor}'s own deterministic path is occupied by
 *  a different, still-live record (or an unreadable/corrupt one) at mint time. The random suffix makes a
 *  SECOND collision vanishingly unlikely — the same residual-risk posture this module already accepts for
 *  every other PID/random-suffixed tmp name.
 *
 *  @decision 8a79dd31 */
function pendingDivertCollisionFilenameFor(repoPath: string): string {
  const base = pendingDivertFilenameFor(repoPath).slice(0, -".json".length); // "pending-<24hex>"
  return `${base}-collision-${randomUUID().replace(/-/g, "").slice(0, 8)}.json`;
}

/**
 * Durable write primitive for a pending entry at its own `filename` — mirrors
 * {@link writeMergeQuarantineLatch}'s own open/write/fsync/close/rename discipline, but with no
 * degraded-occupant guard and no key/sweep logic. `filename` is NOT always a freshly-minted
 * `pending-<24hex>.json` name (that shape is ONLY what `enterMergeQuarantine`'s own brand-new-entry
 * divert branch mints) — {@link mergeTokenIntoPendingEntries} and {@link clearTokenFromPendingIndices}'s
 * own partial-clear branch both call this to rewrite an ALREADY-EXISTING pending entry's own `sourceFile` IN
 * PLACE, which can be a canonical-shaped `<24hex>.json`, a `.tmp-<pid>(-<hex>)?` residue, or a filename
 * shared by multiple unresolvable claimants (card `882d6cff`) — whatever name that entry already lives
 * under on disk (Code Review `beea936c`, round 2, MINOR — ruled correct as designed, not a redesign: the
 * disjointness guarantee below applies ONLY to a freshly-minted name, never to a reused `sourceFile`).
 * This call never calls {@link writeMergeQuarantineLatch} (a THIRD site, alongside `bootWriteLatch` and
 * `enterMergeQuarantine`'s own 4): a fresh divert's name is disjoint by construction; a reused `sourceFile`
 * is this SAME entity's own existing file, never a different one — nothing for that guard to protect here.
 * NOT a claim that a reused `sourceFile` can never collide with an unrelated occupant elsewhere in this
 * module — that residual is card `2a6a8073`'s own, at `enterMergeQuarantine`'s brand-new-entry arm instead.
 *
 * @decision d4b25feb (round 2) — see the paragraph above for why this site needs no degraded-occupant guard.
 *
 * @decision 702b4241 (round 3) — REFUSES to rename over a `filename` still marked
 * {@link keptUnreadableLatchFiles}, diverting to a fresh record instead (see the decision record's
 * "Round 3" section). The caller MUST use the RETURNED `filename`/`entry`, never its own arguments.
 *
 * @decision 702b4241 (round 7) — a marked `filename` is RE-READ right here before redirecting: a stale
 * mark must not force a redirect once the content is readable again and genuinely this same identity.
 * See the decision record's "Round 7" section for the mechanism and why this is the one chokepoint fix.
 *
 * @decision 2dd97aaa (Follow-up 535fd69d) — `droppedTokens` is REQUIRED, never optional: every caller states explicitly
 * whether it narrows (`new Set()` when it does not), or the re-read-and-union above can resurrect a
 * caller's own just-dropped token. See the decision record.
 */
/**
 * @decision 59e758e5 (B1) — the CALLER decides when unlinking a stranded tmp is safe, never this
 * function itself; never call this before that decision is made. Never throws past the caller's error.
 */
function unlinkStrandedTmpBestEffort(tmp: string): void {
  try {
    fs.unlinkSync(tmp);
  } catch (unlinkErr) {
    if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] also failed to remove the tmp ${tmp} left behind by a failed pending-divert write: ${(unlinkErr as Error).message}`);
    }
  }
}

/**
 * Recovers the "clean" `<prefix>.json` base a staging tmp name should be suffixed onto, so a rename
 * failure never NESTS a second `.tmp-<pid>-<hex>` suffix onto a `target` that is already `.tmp-`-shaped
 * (an orphan tmp being narrowed in place — {@link rewriteOrphanLatchFilesAfterPartialClear} is the one
 * caller that can pass such a `target`). A nested stranded name matches none of this module's residue
 * regexes (`PENDING_DIVERT_TMP_RE`/`TMP_RESIDUE_FILENAME_RE`/`SAFETY_TMP_RE`, all anchored on the suffix
 * immediately following `.json`) and leaks forever, unrecognized by any sweep or boot-recovery pass.
 * Returns `undefined` when `target` does not contain EXACTLY ONE `.json` substring — every filename this
 * module ever produces does (a final, a collision name, or any `.tmp-`/`.tmp-safety-` residue of one), so
 * this is a never-expected degenerate case; the caller then falls back to the pre-existing
 * append-onto-`target` construction rather than risk mis-slicing a shape this was never designed for.
 *
 * @decision e1572b69 — see the decision record for the nested-tmp defect this closes.
 */
function cleanJsonDivertBase(target: string): string | undefined {
  const firstIdx = target.indexOf(".json");
  if (firstIdx === -1) return undefined;
  if (target.indexOf(".json", firstIdx + 1) !== -1) return undefined;
  return target.slice(0, firstIdx + 5);
}

/**
 * @decision 59e758e5 (B1) — on a failed rename, never unlink the stranded tmp here (reverts 0a9fc7fc's
 * own unconditional unlink) — it can be the ONLY durable copy of `toWrite` left anywhere, and unlinking
 * it before a caller's own fallback secures that content elsewhere is a real data-loss fail-open.
 */
function writePendingDivertFile(filename: string, entry: MergeQuarantineEntry, droppedTokens: ReadonlySet<string>, rebaseOntoRealDiskRecord = false): { ok: true; filename: string; entry: MergeQuarantineEntry } | { ok: false; strandedTmp?: string } {
  let target = filename;
  let toWrite = entry;
  if (keptUnreadableLatchFiles.has(filename)) {
    const reread = readPendingDivertFileAt(path.join(MERGE_QUARANTINE_DIR, filename));
    if (reread.state === "entry" && directPathIdentity(reread.entry.repoPath) === directPathIdentity(entry.repoPath)) {
      // Proven safe, right now: the SAME identity already occupies `filename`, readably. Discharge the
      // stale mark by overwriting in place below, unioning the on-disk content forward — never dropped.
      //
      // @decision 2dd97aaa — EXCEPT for `droppedTokens`: a caller NARROWING `entry` (a reduce/partial
      // clear that has already decided these specific tokens are gone) must never have this on-disk
      // union silently resurrect them from a stale copy that predates the narrowing write.
      const unioned = unionIntoOnDiskPendingEntry(reread.entry, entry);
      toWrite = droppedTokens?.size ? { ...unioned, tokens: unioned.tokens.filter((t) => !droppedTokens.has(t)) } : unioned;
    } else if (reread.state === "enoent") {
      // Nothing real there any more — safe to write `entry` unchanged, in place (mirrors
      // reconcilePendingDivertTarget's own ENOENT branch).
    } else {
      // Still genuinely unreadable, corrupt, or a DIFFERENT identity entirely — never overwrite blind.
      target = pendingDivertCollisionFilenameFor(entry.repoPath);
      toWrite = { ...entry, orphanLatchFiles: [...new Set([...(entry.orphanLatchFiles ?? []), filename])] };
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to rename over ${filename} — it is still marked UNREADABLE (never confirmed safe to overwrite); diverting ${entry.repoPath}'s own pending-divert record to ${target} instead and tracking ${filename} as an orphan reference.`);
    }
  } else if (rebaseOntoRealDiskRecord && droppedTokens.size > 0) {
    // @decision 028837ad (Round 3, BLOCKING 1) — rebases onto `filename`'s REAL on-disk record, opt-in
    // ONLY (never other callers' own default) — their `entry` is already the correct computed value.
    const reread = readPendingDivertFileAt(path.join(MERGE_QUARANTINE_DIR, filename));
    if (reread.state === "entry" && directPathIdentity(reread.entry.repoPath) === directPathIdentity(entry.repoPath)) {
      // @decision 028837ad (Round 5, B-1) — union EVERY field via `unionIntoOnDiskPendingEntry` (never a
      // tokens-only hand-rolled merge, Round 4's own gap) so an IN-MEMORY-ONLY field (a prior failed
      // write) survives too; carry `entry.armedKeys` forward — it is never persisted to disk.
      // @decision 6b327712 (item 3) — `retainConflictingKeysInResolvedKeys:true` ONLY at this one call
      // site: a conflicting resolvedKey survives as a plural candidate instead of being dropped entirely.
      const unioned = unionIntoOnDiskPendingEntry(reread.entry, entry, { retainConflictingKeysInResolvedKeys: true });
      // @decision 6b327712 (item 1, Round 2 B-1) — strip a contributor ONLY when DISK resurrected it (it
      // is in `entry.reducedContributorRepoPaths` but NOT in `entry.contributorRepoPaths`) — a re-raise
      // can LEGITIMATELY re-add a reduced contributor in memory; never strip what memory itself affirms.
      const reducedIdentities = new Set((entry.reducedContributorRepoPaths ?? []).map((r) => directPathIdentity(r)));
      const entryContributorIdentities = new Set((entry.contributorRepoPaths ?? []).map((c) => directPathIdentity(c)));
      const contributorRepoPaths = unioned.contributorRepoPaths?.filter((c) => !reducedIdentities.has(directPathIdentity(c)) || entryContributorIdentities.has(directPathIdentity(c)));
      toWrite = {
        ...unioned,
        tokens: unioned.tokens.filter((t) => !droppedTokens.has(t)),
        armedKeys: entry.armedKeys,
        contributorRepoPaths: contributorRepoPaths && contributorRepoPaths.length > 0 ? contributorRepoPaths : undefined,
      };
    } else if (reread.state === "enoent") {
      // Nothing real there to preserve — `entry` already reflects the drop; write it as given.
    } else {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to narrow ${filename} — its own current on-disk content is unreadable, corrupt, or belongs to a DIFFERENT identity than ${entry.repoPath} (changed underneath); failing CLOSED rather than risk silently dropping a field disk still has. The PRE-EXISTING durable state there is left UNTOUCHED, so a restart before this is fixed may re-arm with the token(s) this call meant to drop still counted as outstanding.`);
      return { ok: false }; // never attempted a write — nothing stranded
    }
  }
  let fd: number | undefined;
  const final = path.join(MERGE_QUARANTINE_DIR, target);
  // @decision e1572b69 — stage onto the CLEAN `.json` base (see {@link cleanJsonDivertBase}), never onto
  // `final` directly: `target` can already be `.tmp-`-shaped, and nesting a second suffix onto it strands
  // an unrecognized residue name on a rename failure. See the decision record.
  const cleanBase = cleanJsonDivertBase(target);
  const tmpBase = cleanBase !== undefined ? path.join(MERGE_QUARANTINE_DIR, cleanBase) : final;
  const tmp = `${tmpBase}.tmp-${process.pid}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  try {
    fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
    fd = fs.openSync(tmp, "w");
    const { armedKeys: _armedKeys, ...persistable } = toWrite;
    fs.writeSync(fd, JSON.stringify(persistable, null, 2) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, final);
    // @decision 63e49ee2 (round 5) — same rule as writeMergeQuarantineLatch's own identical rename.
    keptUnreadableLatchFiles.delete(target);
    // @decision d4b25feb (round 2, MINOR) — this write is never batched the way boot's own safety-tmp
    // writes are (Phase 0 fsyncs the directory ONCE after the whole batch) — fsync the directory here,
    // per call, so the rename's own directory-entry visibility is durable too, not just the file's bytes.
    fsyncQuarantineDir();
    return { ok: true, filename: target, entry: toWrite };
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already broken; nothing more to close */ } }
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] FAILED to durably persist the pending-divert latch for ${entry.repoPath} (branch '${entry.branch}'): ${(e as Error).message}`);
    return { ok: false, strandedTmp: tmp };
  }
}

/**
 * @decision c9114934 — called right BEFORE `final` is unlinked by a clear for a DIFFERENT identity. Never
 * preemptively at boot — see the decision record for the double-report regression that caused.
 *
 * @decision c9114934 (round 3, Lead ruling — FAIL CLOSED) — protects EVERY `differentUnresolvableOccupantRepoPathAt`
 * hit, no further "is this really foreign" check: losing a foreign repo's quarantine is unrecoverable
 * where a stale-subdir re-block is not. `protectResolvableToo` (default false) is per call site below.
 *
 * @decision 4900c365 — `false` means a foreign occupant was found but its protective copy failed to
 * write; the caller must NOT unlink/sweep `final` on a `false`. See {@link deleteMergeQuarantineLatchByKey}.
 *
 * @decision 63e49ee2 — an `"unknown"` detector result also returns `false` (keep `final`, never unlink)
 * — there is no parsed content to copy aside, so this never reaches {@link protectOccupantContentBeforeDelete}.
 * See the decision record.
 */
/**
 * Shared return of every protect-before-delete wrapper (this one, {@link
 * protectUnincorporatedOccupantBeforeDelete}, and the chokepoint both delegate to, {@link
 * protectOccupantContentBeforeDelete}): whether the occupant survived safely, and — ONLY when a caller
 * can actually name it (a successful copy-aside, a union/re-point onto an existing same-identity slot, or
 * the in-memory-only double-fault fallback) — the exact `repoPath`/`sourceFile` it now lives under. Every
 * value here was already computed by the function returning it; a caller folds it straight into its own
 * "still blocked" report without a second lookup. `persisted` is deliberately absent on "nothing to
 * protect" (none/corrupt/unreadable) outcomes — there is no occupant to name there.
 *
 * @decision 182c01cc — introduced so `deleteMergeQuarantineLatchByKey` (and `clearMergeQuarantineByKey`
 * above it) can name a co-occupant a clear re-homed to a NEW pending id instead of returning bare `void`
 * — see the decision record for the repro this closes.
 */
// @decision 182c01cc (round 4, CR3 MAJOR) — `relocated:true` means a BRAND-NEW latch was actually
// minted/re-pointed; false/absent (the double-fault fallback) means the occupant stays at its OWN
// pre-existing file — a caller must bucket THAT as KEPT, never relocated. See the decision record.
type ProtectResult = { ok: boolean; persisted?: { repoPath: string; sourceFile: string }; relocated?: boolean };

/** A still-blocked co-occupant named in a clear's own result (card 182c01cc): its repoPath, plus both
 *  forms of the clear-by-path route — `{repoPath}` (always valid) and `{id}` (derived from the exact
 *  sourceFile it is currently filed under, via {@link pendingLatchIdFor}) — mirroring {@link
 *  stillQuarantinedReason}'s own route-naming pattern for the SAME "name it and how to clear it" job.
 *
 * @decision 182c01cc (round 3, M1) — `alsoClear` is set ONLY when the SAME repoPath is independently
 * found BOTH relocated (`route`, clear FIRST) and kept under its OLD name (clear SECOND) — the ONLY
 * durable ordering; see the decision record's "Round 3" section for the measured proof.
 *
 * @decision 182c01cc (round 5, MAJOR) — `route.id` is OPTIONAL: it is omitted rather than hand back a
 * known-non-working id (see {@link blockedCoOccupantForReferencer}). See the decision record's "Round 5".
 */
export type BlockedCoOccupant = {
  repoPath: string;
  route: { repoPath: string; id?: string };
  alsoClear?: { repoPath: string; id?: string };
};

/** A content-kept repoPath that is, right now, genuinely refused by a DIFFERENT identity's own entry —
 *  never a working clear route for the content-kept repoPath itself (clearing `repoPath` here does NOT
 *  release the content-kept identity). See {@link classifyKeptRepoPath}'s own doc.
 *
 * @decision 25d0d45b (Round 4 ruling) — new disclosure shape; never conflate with {@link BlockedCoOccupant}. */
export type ContentKeptBlockedBy = { repoPath: string; id?: string };

/** One {@link ContentKeptBlockedBy} disclosure, tagged with WHICH content-kept `repoPath` it belongs to
 *  — a clear result can content-keep more than one repoPath, so the bare disclosure alone (its own
 *  `repoPath` names the BLOCKER, not the content-kept identity) is ambiguous without this wrapper. */
export type ContentKeptBlockedByEntry = { repoPath: string; blockedBy: ContentKeptBlockedBy };

function contentKeptBlockedByEntries(map: ReadonlyMap<string, ContentKeptBlockedBy>): ContentKeptBlockedByEntry[] {
  return [...map.entries()].map(([repoPath, blockedBy]) => ({ repoPath, blockedBy }));
}

function blockedCoOccupant(repoPath: string, sourceFile: string): BlockedCoOccupant {
  return routeWithFollowableId(repoPath, pendingLatchIdFor(sourceFile));
}

/**
 * THE one rule for whether handing out `ids` (a route id plus any `alsoClear` id) for the claimant `repoPath`
 * is truthful: following exactly those ids must RELEASE the claimant and touch nobody else. A pure function of
 * the in-memory entries (no latch file is read or written; identity is {@link directPathIdentity}, the one
 * every claimant/co-occupant helper here compares with). All four must hold:
 *  (i)  every entry the ids match (active by key hash, pending by {@link pendingLatchIdFor}) is the claimant's;
 *  (ii) every active AND pending entry of the claimant is matched (none left behind), unless `repoPathStepFollows`
 *       (a two-step route whose other step is a {repoPath} clear, which releases every entry of the claimant);
 *  (iii) the by-id clear would not refuse an id ({@link routeIdWouldBeRefused});
 *  (iv) nothing else still blocks the claimant afterwards: {@link stillBlockedEntryFor}, with the matched entries
 *       excluded, names no other identity (a foreign host, or an entry folding the claimant in as a contributor).
 *
 * @decision 613e4592 — every producer of a followable id routes through this; never offer an id on "a file with this id exists".
 */
function routeIdsReleaseOnlyClaimant(repoPath: string, ids: ReadonlyArray<string | undefined>, repoPathStepFollows = false): boolean {
  const idSet = new Set(ids.filter((i): i is string => i !== undefined));
  if (idSet.size === 0) return false;
  if ([...idSet].some((i) => routeIdWouldBeRefused(i))) return false; // (iii)
  const wanted = directPathIdentity(repoPath);
  const hit = new Set<MergeQuarantineEntry>();
  // Mirrors clearMergeQuarantineLatchFile: an id with an ACTIVE match takes the active branch (its first active match only,
  // a same-id pending entry is NOT removed by it); only an id with no active match removes every pending entry sharing it.
  for (const id of idSet) {
    let activeMatch: MergeQuarantineEntry | undefined;
    for (const [key, entry] of activeQuarantines) if (quarantineHashForKey(key) === id) { activeMatch = entry; break; }
    if (activeMatch) { hit.add(activeMatch); continue; }
    for (const p of pendingUnresolvedQuarantines) if (pendingLatchIdFor(p.sourceFile) === id) hit.add(p.entry);
  }
  for (const e of hit) if (directPathIdentity(e.repoPath) !== wanted) return false; // (i)
  const everyEntry = [...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)];
  for (const e of everyEntry) {
    if (!repoPathStepFollows && !hit.has(e) && directPathIdentity(e.repoPath) === wanted) return false; // (ii)
  }
  // (iv) the SAME "is it blocked" lookup every route uses, asked of the state AFTER the matched entries are gone: the
  // claimant's own entry must not hide a foreign blocker (ownIdentityEntryFor returns it first while it exists).
  const blocker = stillBlockedEntryFor(repoPath, hit);
  return !blocker || directPathIdentity(blocker.repoPath) === wanted;
}

/** `id`, only when {@link routeIdsReleaseOnlyClaimant} says following it releases exactly `claimantRepoPath`. */
function followableIdFor(claimantRepoPath: string, id: string | undefined): string | undefined {
  return id !== undefined && routeIdsReleaseOnlyClaimant(claimantRepoPath, [id]) ? id : undefined;
}

/**
 * The `{repoPath}` route plus `id` ONLY when following it releases exactly `repoPath` ({@link followableIdFor}).
 *
 * @decision b6f573cf — do not hand out an `{id}` route the by-id clear refuses; mirror its active-vs-
 * different-repo-pending check (first active match, `directPathIdentity`) at the one place ids are built.
 */
function routeWithFollowableId(repoPath: string, id: string | undefined): BlockedCoOccupant {
  const followable = followableIdFor(repoPath, id);
  const co: BlockedCoOccupant = followable === undefined ? { repoPath, route: { repoPath } } : { repoPath, route: { repoPath, id: followable } };
  if (id !== undefined) candidateIdOf.set(co, id);
  return co;
}

/** What the by-id clear sees for one id: its first ACTIVE match and EVERY pending entry sharing it. */
interface ByIdClearView { activeMatch: { key: string; entry: MergeQuarantineEntry } | undefined; matchedPending: PendingUnresolvedQuarantine[] }

type ByIdClearRefusal =
  | { kind: "ambiguous-active"; ambiguousIdentities: AmbiguousIdentities; ambiguousCount: number }
  | { kind: "active-vs-different-pending"; differentRepoPending: PendingUnresolvedQuarantine[] }
  | { kind: "pending-contributor-or-unknown"; pendingContributors: string[]; pendingUnknownProvenance: boolean };

/**
 * THE one decision of whether {@link clearMergeQuarantineLatchFile} refuses `id` outright, as a PURE
 * function of the entries passed in (`view`) and the live pending list: it mutates nothing (it may read the
 * filesystem, e.g. `canonicalSiblingsFor`/`directPathIdentity`).
 * The clear calls it on its live, already-re-ingested state and only WORDS the result; every route-id
 * builder calls it through {@link routeIdWouldBeRefused}, so refusal text and action cannot disagree.
 * It reads no entry by reference identity, so it is safe on a purely computed reconciled copy; the
 * reference-identity helpers (`selfClearRefusesForStaleKeyContributors`, `liveArmedKeysOf`,
 * `entryGenuinelyOwnsALiveArmedKeyOfItsOwn`) appear only in the clear's reason TEXT, never here.
 *
 * Deliberately NOT here (not a static refusal): `preClearForeignKeyStamp` — see {@link foreignKeyStampNeeded}.
 *
 * @decision 8e8bc0be — a route id is handed out ONLY if the clear would follow it; the converse (every
 * followable id is handed out) is deliberately NOT guaranteed. Never re-copy this logic into a builder.
 */
function byIdClearRefusalFor(view: ByIdClearView): ByIdClearRefusal | undefined {
  const { activeMatch, matchedPending } = view;
  if (activeMatch) {
    const ambiguousIdentities = ambiguousIdentitiesFor(activeMatch.key, activeMatch.entry);
    const ambiguousCount = totalAmbiguousCount(ambiguousIdentities);
    if (ambiguousCount > 0) return { kind: "ambiguous-active", ambiguousIdentities, ambiguousCount };
    const activeIdentity = directPathIdentity(activeMatch.entry.repoPath);
    const differentRepoPending = matchedPending.filter((p) => directPathIdentity(p.entry.repoPath) !== activeIdentity);
    return differentRepoPending.length > 0 ? { kind: "active-vs-different-pending", differentRepoPending } : undefined;
  }
  if (matchedPending.length === 0) return undefined;
  const pendingContributors = [...new Set(matchedPending.flatMap((p) => p.entry.contributorRepoPaths ?? []))];
  const pendingUnknownProvenance = matchedPending.some((p) => p.entry.provenanceUnknown);
  return pendingContributors.length > 0 || pendingUnknownProvenance ? { kind: "pending-contributor-or-unknown", pendingContributors, pendingUnknownProvenance } : undefined;
}

/**
 * True when the by-id clear would refuse `id` NOW, or would refuse it after its own re-ingest of a bare
 * placeholder. The re-ingest is computed PURELY ({@link reconcileClearedEntryIfPlaceholder} returns a
 * new object and touches no map) and evaluated against the LIVE pending list, no shadow state: a
 * placeholder's `directPathIdentity` cannot change through re-ingest (it returns the entry unchanged
 * otherwise), but its contributors / `provenanceUnknown` can, so both views are asked and EITHER refusing
 * omits the id (conservative: at worst a followable id goes unoffered, never a dead one is offered).
 *
 * Named residual, not modelled: the clear's `preClearForeignKeyStamp` durable write can fail at runtime
 * (`refusedBeforeClear`, lifts nothing) — unforeseeable by any predicate.
 */
function routeIdWouldBeRefused(id: string): boolean {
  let activeMatch: ByIdClearView["activeMatch"];
  for (const [key, entry] of activeQuarantines) {
    if (quarantineHashForKey(key) === id) { activeMatch = { key, entry }; break; }
  }
  const matchedPending = pendingUnresolvedQuarantines.filter((p) => pendingLatchIdFor(p.sourceFile) === id);
  if (byIdClearRefusalFor({ activeMatch, matchedPending }) !== undefined) return true;
  const reconciledActive = activeMatch
    ? { key: activeMatch.key, entry: reconcileClearedEntryIfPlaceholder(activeMatch.entry, quarantinePathForKey(activeMatch.key)) }
    : undefined;
  const reconciledPending = matchedPending.map((p) => ({ sourceFile: p.sourceFile, entry: reconcileClearedEntryIfPlaceholder(p.entry, path.join(MERGE_QUARANTINE_DIR, p.sourceFile)) }));
  return byIdClearRefusalFor({ activeMatch: reconciledActive, matchedPending: reconciledPending }) !== undefined;
}

/**
 * The SAME "name it and how to clear it" job as {@link blockedCoOccupant}, for a `repoPath` reached via
 * one of {@link sweepOrphanLatchFilesUnioned}/{@link sweepOwnLatchFileUnlessOwnedElsewhere}/
 * {@link sweepTmpResidueForHashIfUnreferenced}'s own `referencingRepoPaths`/`keptEntries` — a repoPath can
 * land there two structurally different ways, and only one of them makes `sourceFile`'s own id a WORKING
 * clear-by-id route for it.
 *
 * @decision 182c01cc (round 5, MAJOR) — a mere `orphanLatchFiles` cross-reference to `sourceFile` is NOT
 * physical ownership of it; using `sourceFile`'s own id for such an owner is a FIXED POINT that never
 * lifts it. See the decision record's "Round 5" section for the full case split and the measured repro.
 *
 * @decision 25d0d45b (Round 4) — REVERTS Round 3's widening to `stillBlockedEntryFor`: routing
 * `repoPath` to an independent identity's own entry is a DEAD route everywhere, lifting the WRONG one.
 * Back to pre-Round-3's exact-identity-match contract — see {@link classifyKeptRepoPath} instead.
 *
 * @decision 53d2c734 — own-entry match is by {@link directPathIdentity}, never a raw string compare —
 * a spelling variant of `repoPath` is still its OWN entry. See the decision record for the scope.
 */
function blockedCoOccupantForReferencer(repoPath: string, sourceFile: string): BlockedCoOccupant {
  if (physicalOwnerRepoPaths(sourceFile).includes(repoPath)) return blockedCoOccupant(repoPath, sourceFile);
  const wantedIdentity = directPathIdentity(repoPath);
  const ownEntry = [...activeQuarantines.values()].find((e) => directPathIdentity(e.repoPath) === wantedIdentity)
    ?? pendingUnresolvedQuarantines.find((p) => directPathIdentity(p.entry.repoPath) === wantedIdentity)?.entry;
  if (!ownEntry) return { repoPath, route: { repoPath } };
  return routeWithFollowableId(repoPath, quarantineLatchFileIdsFor(ownEntry)[0]);
}

function foreignBlockerDisclosure(foreign: MergeQuarantineEntry): ContentKeptBlockedBy {
  return { repoPath: foreign.repoPath, id: followableIdFor(foreign.repoPath, quarantineLatchFileIdsFor(foreign)[0]) };
}

/**
 * The foreign blocker standing behind `repoPath`'s OWN entries (asked with those excluded), or undefined. Used to record
 * `blockedBy` for a LIVE co-occupant that a sweep classified without it.
 *
 * @decision 613e4592 (round 4) — a foreign blocker never demotes an oracle-blocked claimant to content-kept.
 */
function foreignBlockerBehindOwnEntries(repoPath: string): ContentKeptBlockedBy | undefined {
  const wantedIdentity = directPathIdentity(repoPath);
  const ownEntries = new Set([...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)].filter((e) => directPathIdentity(e.repoPath) === wantedIdentity));
  if (ownEntries.size === 0) return undefined;
  const foreign = stillBlockedEntryFor(repoPath, ownEntries);
  return foreign && directPathIdentity(foreign.repoPath) !== wantedIdentity ? foreignBlockerDisclosure(foreign) : undefined;
}

/**
 * The ordered "clear the blocker FIRST, then the claimant" clause for every kept referencer that is BOTH still blocked by its own
 * entry AND held behind a foreign blocker (`blockedBy` keyed by a repoPath in `liveRefs`). Empty string when none.
 *
 * @decision 613e4592 (round 4) — the first result carries every step, in order.
 */
function liveForeignBlockedOrderClause(liveRefs: readonly string[], blockedBy?: ReadonlyMap<string, ContentKeptBlockedBy>): string {
  const clauses = liveRefs.flatMap((rp) => {
    const b = blockedBy?.get(rp);
    if (!b) return [];
    const first = b.id ? `clear '${b.repoPath}' first (POST /internal/merge-quarantine/clear-by-path with {"id":"${b.id}"}, or its repoPath)` : `clear '${b.repoPath}' first (by its repoPath)`;
    return [`'${rp}' is ALSO blocked behind a DIFFERENT identity's entry ('${b.repoPath}') — to release it, in order: ${first}, THEN clear '${rp}' by its own repoPath (its stillBlockedCoOccupants route).`];
  });
  return clauses.join(" ");
}

/**
 * The ONE shared classification for a kept `{repoPath, sourceFile}` pair, from EITHER
 * {@link protectForeignTmpResidueBeforeSweep}'s own double-fault `kept` array or either sweep function's
 * own `keptEntries`/`referencingRepoPaths` — report it as a genuine, routable {@link BlockedCoOccupant}
 * ONLY when {@link blockedCoOccupantForReferencer} finds a working `{id}` (i.e. the entry backing that
 * route is `repoPath`'s OWN content, via physical ownership or an exact identity match); in EVERY other
 * case, `repoPath` is CONTENT-KEPT, with an optional {@link ContentKeptBlockedBy} disclosure naming
 * whichever DIFFERENT identity's own entry refuses it right now (if any) — clearing that OTHER identity
 * does NOT release `repoPath`.
 *
 * @decision 25d0d45b (Round 4) — REPLACES `repoPathIsLiveBlockedCoOccupant`, which routed `repoPath` to
 * WHATEVER entry blocked it, even an independent identity's own. Call identically at every kept-pair site.
 */
function classifyKeptRepoPath(repoPath: string, sourceFile: string): { live: true; coOccupant: BlockedCoOccupant; blockedBy?: ContentKeptBlockedBy } | { live: false; blockedBy?: ContentKeptBlockedBy } {
  const co = blockedCoOccupantForReferencer(repoPath, sourceFile);
  if (co.route.id !== undefined) return { live: true, coOccupant: co };
  // An id-less route means EITHER "no entry of repoPath's own" OR "its own entry, but the id is ambiguous
  // (routeWithFollowableId)". The `stillBlockedEntryFor` fallback below tells the two apart: an own-entry
  // blocker keeps it LIVE (id-less route), anything else is content-kept.
  const wantedIdentity = directPathIdentity(repoPath);
  // @decision 613e4592 — ask the SAME lookup with the claimant's OWN entries excluded: its own entry must not hide a foreign blocker (ownIdentityEntryFor returns it first), and clearing the claimant never releases it from that blocker.
  const ownEntries = new Set([...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)].filter((e) => directPathIdentity(e.repoPath) === wantedIdentity));
  const foreign = ownEntries.size > 0 ? stillBlockedEntryFor(repoPath, ownEntries) : undefined;
  if (foreign && directPathIdentity(foreign.repoPath) !== wantedIdentity) {
    // @decision 613e4592 (round 4) — the claimant has its OWN live entry, which the un-excluded oracle names, so it IS blocked: it stays a live co-occupant (its id-less {repoPath} route, from `co`) AND records the foreign blocker, both at once. Content-kept is only for a NON-blocked owner.
    return { live: true, coOccupant: co, blockedBy: foreignBlockerDisclosure(foreign) };
  }
  const blocker = stillBlockedEntryFor(repoPath);
  // @decision 613e4592 — a still-blocked list names ONLY what the oracle (stillBlockedEntryFor) says is blocked: a mere physical owner of the kept file is not, so it is content-kept, never given a route.
  if (!blocker) return { live: false };
  // @decision 25d0d45b (Round 5, MINOR) — a spelling/case/separator variant of `repoPath` ITSELF can
  // fail `blockedCoOccupantForReferencer`'s bare string match yet still resolve here. Compare by
  // `directPathIdentity`, never raw strings, before concluding a DIFFERENT identity is blocking it.
  if (directPathIdentity(blocker.repoPath) === directPathIdentity(repoPath)) {
    return { live: true, coOccupant: routeWithFollowableId(repoPath, quarantineLatchFileIdsFor(blocker)[0]) };
  }
  return { live: false, blockedBy: { repoPath: blocker.repoPath, id: followableIdFor(blocker.repoPath, quarantineLatchFileIdsFor(blocker)[0]) } };
}

/**
 * Mutates `referencing`/`contentKept`/`contentKeptBlockedBy` IN PLACE: every entry in `referencing` NOT
 * also in `relocated` is reclassified via {@link classifyKeptRepoPath} and, when not genuinely live,
 * moved OUT of `referencing` and INTO `contentKept` (with its `blockedBy` disclosure, when any). Call
 * this ONCE, late, right before building a clear result's own `stillBlockedCoOccupants`/
 * `contentKeptRepoPaths` — every `referencing` map this module builds (from
 * {@link deleteMergeQuarantineLatchByKey}'s own `kept`, {@link protectForeignTmpResidueBeforeSweep}'s own
 * double-fault `kept`, or either sweep's `keptEntries`) can carry a non-own-identity entry that must never
 * reach `stillBlockedCoOccupants` with a dead route (Round 4 ruling).
 *
 * @decision 25d0d45b (Round 4) — `relocated` is exempt: a repoPath found BOTH relocated and kept under
 * its old name always has its OWN freshly-minted entry (the relocate itself creates it) — see the
 * decision record's "Round 4" section for why that combo never needs reclassification.
 */
function reclassifyNonLiveReferencing(
  referencing: Map<string, string>,
  contentKept: Map<string, string>,
  contentKeptBlockedBy: Map<string, ContentKeptBlockedBy>,
  relocated: ReadonlySet<string>,
): void {
  for (const [rp, sf] of [...referencing]) {
    if (relocated.has(rp)) continue;
    const classification = classifyKeptRepoPath(rp, sf);
    if (!classification.live) {
      referencing.delete(rp);
      contentKept.set(rp, sf);
      if (classification.blockedBy) contentKeptBlockedBy.set(rp, classification.blockedBy);
    } else if (classification.blockedBy) {
      // @decision 613e4592 (round 4) — live AND behind a foreign blocker: stays in `referencing`, blockedBy recorded.
      contentKeptBlockedBy.set(rp, classification.blockedBy);
    }
  }
}

/**
 * Re-derives the content keeps a clear classified BEFORE its own pending entries were dropped, and
 * RETRACTS the ones whose only stated blocker was the clearing identity itself. It only ever removes an
 * entry from the two paired maps; it never adds a keep, a withhold or any other state.
 *
 * An entry is retracted only when ALL hold: (a) `blockedBy` names the clearing identity; (b) nothing of
 * that identity survives (no own/contributor entry, active or pending); (c) the kept file
 * is readable and holds none of `candidateTokens`. A keep with no `blockedBy`, any unreadable/unparsable
 * file, or a file naming no token is left in place (fail-closed).
 *
 * Clause (c) is load-bearing: `identityHasAnyPhysicalRecordHoldingToken` only matches files whose recorded
 * repoPath is the clearing identity and skips every basename it TRACKS, so a foreign residue (a different
 * recorded repoPath, and tracked once armed) is invisible to that scan even when it holds a cleared token.
 *
 * @decision 1fb27e46 — returns the retracted repoPaths so a later caller (card 8596ddfb's stale-disclosure
 * case) can reuse it. Do not add a retraction rule here that is not one of (a)-(c).
 */
function retractContentKeepsBlockedOnlyByClearedIdentity(
  contentKept: Map<string, string>,
  contentKeptBlockedBy: Map<string, ContentKeptBlockedBy>,
  clearedIdentityRepoPath: string,
  candidateTokens: readonly string[],
): string[] {
  const clearedIdentity = directPathIdentity(clearedIdentityRepoPath);
  const retracted: string[] = [];
  let survivorChecked = false;
  let survivor = true;
  for (const [rp, sourceFile] of [...contentKept]) {
    const blockedBy = contentKeptBlockedBy.get(rp);
    if (!blockedBy || directPathIdentity(blockedBy.repoPath) !== clearedIdentity) continue;
    if (!survivorChecked) { survivor = ownIdentityEntryFor(clearedIdentityRepoPath) !== undefined; survivorChecked = true; }
    if (survivor) continue;
    let parsed: { tokens?: unknown; token?: unknown };
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, sourceFile), "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const onDisk = readSurvivingOnDiskTokens(parsed, directPathIdentity(rp)).raw;
    if (onDisk.length === 0 || onDisk.some((t) => candidateTokens.includes(t))) continue;
    contentKept.delete(rp);
    contentKeptBlockedBy.delete(rp);
    retracted.push(rp);
  }
  return retracted;
}

/** @decision 8596ddfb — folds ByKey's per-repoPath keep file into the identity-wide caller's out-map. */
function recordContentKeptFiles(into: Map<string, Set<string>>, kept: ReadonlyMap<string, string>): void {
  for (const [rp, sourceFile] of kept) noteContentKeptFile(into, rp, sourceFile);
}
function noteContentKeptFile(into: Map<string, Set<string>>, repoPath: string, sourceFile: string): void {
  const files = into.get(repoPath);
  if (files) files.add(sourceFile); else into.set(repoPath, new Set([sourceFile]));
}

/**
 * The identity-wide route's own ghost drop (the 2dd97aaa rule, applied AFTER the pending branch's tmp sweep):
 * removes a content keep from the paired set/map only when EVERY file recorded for it is gone from the
 * quarantine dir. A keep with no recorded file, or any file still present, stays (fail-closed). It only
 * removes; it never adds a keep or a withhold, and it never touches a tombstone decision.
 *
 * @decision 8596ddfb — do not make this feed `deferred.writeFailed` or a job's `nonFailureOk`; the tombstone half of the stale keep is a documented won't-fix.
 */
function dropContentKeepsWhoseFilesAreGone(
  contentKept: Set<string>,
  contentKeptBlockedBy: Map<string, ContentKeptBlockedBy>,
  files: ReadonlyMap<string, Set<string>>,
): string[] {
  const dropped: string[] = [];
  for (const rp of [...contentKept]) {
    const recorded = files.get(rp);
    if (!recorded || recorded.size === 0) continue;
    if ([...recorded].some((f) => fs.existsSync(path.join(MERGE_QUARANTINE_DIR, f)))) continue;
    contentKept.delete(rp);
    contentKeptBlockedBy.delete(rp);
    dropped.push(rp);
  }
  return dropped;
}

/**
 * Removes, IN PLACE, every DELEGATED kept referencer (one ByKey kept, with the exact `sourceFile` it kept it for,
 * carried in `delegated`) that is no longer a LIVE referencer of that exact file — the body's own pending pass can
 * remove the entry that made ByKey's earlier sweep keep it. "Live" is {@link classifyKeptRepoPath}, the SAME decision
 * ByKey's {@link reclassifyNonLiveReferencing} makes, decided from MEMORY: a referencer stays live iff it physically
 * owns `sourceFile` (`physicalOwnerRepoPaths`) OR still has its own followable entry; the file only decides when the
 * referencer has no own entry. Never keyed on the route id (a plain tmp's id is the bare hash shared with `<hash>.json`
 * and sibling tmps) and never on disk existence. Only an entry that is still the very object the delegated call
 * returned is considered. It only removes a disclosure.
 *
 * @decision c4f0d786 (round 6) — keep both routes agreeing by construction: do not key this on the route id or on disk.
 */
function dropDelegatedReferencersNoLongerLive(referencing: Map<string, BlockedCoOccupant>, relocated: ReadonlyMap<string, unknown>, delegated: ReadonlyMap<string, { co: BlockedCoOccupant; sourceFile: string }>): void {
  for (const [rp, d] of delegated) {
    if (relocated.has(rp) || referencing.get(rp) !== d.co) continue;
    if (!classifyKeptRepoPath(rp, d.sourceFile).live) referencing.delete(rp);
  }
}

/** @decision 182c01cc (round 3, M1) — the SAME repoPath found both relocated (`relocatedSourceFile`,
 *  the PRIMARY route — clear it first) and kept under its old name (`keptSourceFile`, the SECOND,
 *  required route) in one clear. Never dedupe this down to one route — see this type's own doc.
 *
 * @decision 182c01cc (round 4, CR3 MAJOR) — a SAFETY NET on top of the real fix: `alsoClear` is set ONLY
 * when the two sourceFiles genuinely differ. See the decision record's "Round 4" section. */
function blockedCoOccupantBothRoutes(repoPath: string, relocatedSourceFile: string, keptSourceFile: string): BlockedCoOccupant {
  if (relocatedSourceFile === keptSourceFile) return blockedCoOccupant(repoPath, relocatedSourceFile);
  return twoStepRoute(repoPath, pendingLatchIdFor(relocatedSourceFile), pendingLatchIdFor(keptSourceFile));
}

/** The raw (pre-guard) candidate id a route was built from, so {@link mergeKeptAndRelocatedCoOccupant} can judge the UNION. */
const candidateIdOf = new WeakMap<BlockedCoOccupant, string>();

/** THE one two-step (route + alsoClear) builder, shared by {@link blockedCoOccupantBothRoutes} and {@link mergeKeptAndRelocatedCoOccupant}. */
function twoStepRoute(repoPath: string, relocCandidate: string | undefined, keptCandidate: string | undefined): BlockedCoOccupant {
  // @decision b6f573cf — a dead id (either one) drops the ID, never the STEP: the OLD file still durably holds this
  // identity's record, so `alsoClear` stays (id-less) and the reason text names the second step by repoPath.
  const [relocId, keptId] = [relocCandidate, keptCandidate].map((i) => (i === undefined || routeIdWouldBeRefused(i) ? undefined : i));
  const liveIds = [relocId, keptId].filter((i): i is string => i !== undefined);
  // @decision c4f0d786 — ids (route + alsoClear) that do not TOGETHER release exactly this claimant: no id step is offered, {repoPath} alone is. (613e4592 widened the test to the shared guard.)
  if (liveIds.length > 0 && !routeIdsReleaseOnlyClaimant(repoPath, liveIds, liveIds.length < 2)) return { repoPath, route: { repoPath } };
  return {
    repoPath,
    route: relocId === undefined ? { repoPath } : { repoPath, id: relocId },
    alsoClear: keptId === undefined ? { repoPath } : { repoPath, id: keptId },
  };
}

/** The same combination as {@link blockedCoOccupantBothRoutes}, for a caller (clearMergeQuarantineByRecordedPath)
 *  that already holds two independently-built `BlockedCoOccupant` objects for the SAME repoPath (one
 *  pure-relocated, one pure-kept — e.g. found via two different matched active entries) rather than two
 *  bare sourceFile strings. `relocatedCo`'s own `alsoClear` (if any — an already-combined entry from a
 *  nested delegated call) is intentionally overwritten, never chained.
 *
 * @decision 182c01cc (round 4, CR3 MAJOR) — the SAME safety net as {@link blockedCoOccupantBothRoutes}:
 * two IDENTICAL route ids collapse to one route, never a nonsensical "clear id X FIRST, THEN id X". */
function mergeKeptAndRelocatedCoOccupant(relocatedCo: BlockedCoOccupant, keptCo: BlockedCoOccupant): BlockedCoOccupant {
  if (relocatedCo.route.id !== undefined && relocatedCo.route.id === keptCo.route.id) return { repoPath: relocatedCo.repoPath, route: relocatedCo.route };
  // @decision 613e4592 — each input route was judged ALONE, so a claimant with two entries had both ids withheld; judge the UNION of the
  // candidate ids instead (id1 then id2 release it), exactly as blockedCoOccupantBothRoutes does.
  return twoStepRoute(relocatedCo.repoPath, candidateIdOf.get(relocatedCo) ?? relocatedCo.route.id, candidateIdOf.get(keptCo) ?? keptCo.route.id);
}

/**
 * Splits a clearMergeQuarantineByKey-shaped result's own `stillBlockedCoOccupants` into the "kept"
 * subset (also named in `referencingRepoPaths` — its physical file literally survives on disk, under its
 * OLD name) and the "relocated" subset (everything NEEDING the relocated reason clause — a pure
 * relocation, or a combined kept+relocated entry; see below). Every caller that aggregates such a result
 * uses this, rather than assuming `stillBlockedCoOccupants` is uniformly "kept" — a relocation must never
 * be folded into `latchKept`/`referencingRepoPaths` (round 2, finding 2: the old file's physical absence
 * makes "stays on disk … clear by its 24-hex id" text false for a relocated entry).
 *
 * @decision 182c01cc (round 3, M1) — NOT mutually exclusive anymore: a combined entry (`alsoClear` set)
 * lands in BOTH buckets — see the decision record's "Round 3" section.
 */
function splitCoOccupants(coOccupants: BlockedCoOccupant[] | undefined, referencingRepoPaths: string[] | undefined): { kept: BlockedCoOccupant[]; relocated: BlockedCoOccupant[] } {
  const keptSet = new Set(referencingRepoPaths ?? []);
  const kept: BlockedCoOccupant[] = [];
  const relocated: BlockedCoOccupant[] = [];
  for (const co of coOccupants ?? []) {
    if (keptSet.has(co.repoPath)) kept.push(co);
    if (!keptSet.has(co.repoPath) || co.alsoClear) relocated.push(co);
  }
  return { kept, relocated };
}

/** The reason clause for a clear that durably RELOCATED one or more foreign co-occupants to their own
 *  new latch(es) — the physical file at the OLD name is genuinely gone (unlike the shared-latch "WILL
 *  RE-DIVERT" case, nothing stays on disk under the old name), so the wording must say so explicitly,
 *  never imply the old file "stays on disk".
 *
 * @decision 182c01cc (round 3, M1) — a co-occupant carrying `alsoClear` gets its OWN clause stating the
 * required two-step order explicitly — see BlockedCoOccupant's own doc for why neither id alone is
 * durable.
 */
function relocatedCoOccupantsReason(coOccupants: BlockedCoOccupant[]): string {
  // @decision 182c01cc (round 5, nit) — "a record of this same identity", never "this same record": the
  // old file can legitimately hold a DIFFERENT record (cd5a3cf9/c93e9e7a's stale-sourceFile gap).
  const names = coOccupants.map((c) => {
    if (!c.alsoClear) {
      return c.route.id !== undefined
        ? `'${c.repoPath}' (now filed under id '${c.route.id}')`
        : `'${c.repoPath}' (its latch id is shared and ambiguous — clear it by repoPath)`;
    }
    // Two steps in every id/no-id combination. A single clear by repoPath does NOT lift both latches
    // (verified with a real reboot: the OLD file survives and the identity re-quarantines), so the second
    // step is always named — by id when followable, else as the OLD file whose shared id cannot be followed.
    const first = c.route.id !== undefined
      ? `clear id '${c.route.id}'`
      : `clear '${c.repoPath}' by repoPath`;
    const second = c.alsoClear.id !== undefined
      ? `THEN id '${c.alsoClear.id}' (its OLD file, which also still durably holds a record of this same identity)`
      : `THEN its OLD file, which also still durably holds a record of this same identity (that file's id is shared with another identity and cannot be followed by id; this identity is re-quarantined on the next restart until that file is cleared — inspect it via GET /internal/merge-quarantine/list before clearing anything)`;
    return `'${c.repoPath}' — ${first} FIRST (its new, relocated latch), ${second} — clearing only one of the two leaves it re-quarantined on the next restart`;
  }).join(", ");
  return `this clear also found ${coOccupants.length} other, unrelated identit${coOccupants.length === 1 ? "y" : "ies"} whose own content was sitting at the same physical file this clear just removed — durably RELOCATED to its own new, independent latch before deletion, never lost (${names}). Still genuinely quarantined; clear it separately via POST /internal/merge-quarantine/clear-by-path with {id} (or {repoPath}).`;
}

/** Test seam for {@link relocatedCoOccupantsReason} (pure string builder). */
export function relocatedCoOccupantsReasonTestOnly(coOccupants: BlockedCoOccupant[]): string { return relocatedCoOccupantsReason(coOccupants); }

/** Test seams (card 8e8bc0be) over the route-id builders, so a fixture can drive them against real module
 *  state built through the other `*TestOnly` seams. Never imported by `index.ts` (the `TestOnly` suffix is
 *  load-bearing for `no-src-testonly-import-guard.mjs`). */
export function routeIdWouldBeRefusedTestOnly(id: string): boolean { return routeIdWouldBeRefused(id); }
export function routeIdsReleaseOnlyClaimantTestOnly(repoPath: string, ids: Array<string | undefined>): boolean { return routeIdsReleaseOnlyClaimant(repoPath, ids); }
export function classifyKeptRepoPathTestOnly(repoPath: string, sourceFile: string): ReturnType<typeof classifyKeptRepoPath> { return classifyKeptRepoPath(repoPath, sourceFile); }
export function blockedCoOccupantBothRoutesTestOnly(repoPath: string, relocatedSourceFile: string, keptSourceFile: string): BlockedCoOccupant { return blockedCoOccupantBothRoutes(repoPath, relocatedSourceFile, keptSourceFile); }
export function blockedCoOccupantTestOnly(repoPath: string, sourceFile: string): BlockedCoOccupant { return blockedCoOccupant(repoPath, sourceFile); }
export function mergeKeptAndRelocatedCoOccupantTestOnly(relocatedCo: BlockedCoOccupant, keptCo: BlockedCoOccupant): BlockedCoOccupant { return mergeKeptAndRelocatedCoOccupant(relocatedCo, keptCo); }

/** Appends {@link relocatedCoOccupantsReason}'s own clause onto an existing (possibly absent) base
 *  reason — never silently drops the relocation just because there was nothing else to say. */
function composeReasonWithRelocated(baseReason: string | undefined, relocated: BlockedCoOccupant[]): string | undefined {
  if (relocated.length === 0) return baseReason;
  const relocatedText = relocatedCoOccupantsReason(relocated);
  return baseReason ? `${baseReason} ${relocatedText}` : relocatedText;
}

/** The reason text for a clear whose OWN identity is genuinely lifted, but a latch file it referenced is
 *  kept on disk for `refs`' own sake — shared by {@link clearMergeQuarantineByRecordedPath}'s own kept
 *  branch and {@link clearMergeQuarantineReporting}'s ByKey kept-only branch (round 5, nit) so the two
 *  never drift and neither silently omits a reason for a genuinely kept result.
 */
function keptOnlyReasonFor(refs: string[]): string {
  return `this identity's own quarantine is lifted and will NOT itself re-divert, but a latch file it referenced is still needed by ${refs.length} other claimant(s) that still structurally depend on it (${refs.join(", ")}) — it stays on disk, and every one of THOSE claimants still depending on it WILL RE-DIVERT on the next restart until EVERY one of them has been cleared too (note: a named claimant here can be OVER-reported due to a known, separately-tracked stale-sourceFile gap — it may already be resolved). If they share this exact degraded key, you can lift all of them durably right now by clearing the shared latch by its own 24-hex id instead (POST /internal/merge-quarantine/clear-by-path with {id}); otherwise, clear each one by its own repoPath or id (see stillBlockedCoOccupants).`;
}

/** The reason text for a GRADUATED claimant's clear whose shared corrupt/unreadable latch file survives for
 *  still-pending siblings. Unlike {@link keptOnlyReasonFor}, the cleared claimant itself is NOT exempt: it
 *  shares that file, so it may re-divert on the next boot until the shared latch is cleared (882d6cff). */
function sharedLatchKeptAfterGraduatedClearReasonFor(refs: string[]): string {
  return `this identity's own quarantine record is lifted, but it shares a corrupt/unreadable latch file that is still needed by ${refs.length} other pending claimant(s) (${refs.join(", ")}) — the file stays on disk, so this identity MAY RE-DIVERT from that shared latch on the next restart, along with those claimants, until the shared latch is cleared by its own 24-hex id (POST /internal/merge-quarantine/clear-by-path with {id}), which lifts this identity and the named claimants together (see stillBlockedCoOccupants).`;
}

/** Picks the kept-latch reason for an identity-wide clear's `refs` by SUBSET: any ref in `sharedGraduatedRefs`
 *  means the cleared claimant itself may re-divert, so {@link keptOnlyReasonFor} is used only when none is. */
function keptReasonForRefs(refs: string[], sharedGraduatedRefs: ReadonlySet<string>, pass2OrphanRefs: ReadonlySet<string> = new Set()): string {
  // A ref in BOTH sets goes to the ORPHAN group: the graduated text's 24-hex id remedy does nothing for its orphan
  // part, while clearing each named claimant by its own repoPath (the orphan text) is true for both.
  const graduatedRefs = refs.filter((r) => sharedGraduatedRefs.has(r) && !pass2OrphanRefs.has(r));
  const orphanRefs = refs.filter((r) => pass2OrphanRefs.has(r));
  const otherRefs = refs.filter((r) => !sharedGraduatedRefs.has(r) && !pass2OrphanRefs.has(r));
  if (graduatedRefs.length === 0 && orphanRefs.length === 0) return keptOnlyReasonFor(refs);
  if (orphanRefs.length === 0) return otherRefs.length === 0 ? sharedLatchKeptAfterGraduatedClearReasonFor(refs) : mixedKeptReasonAfterGraduatedClearFor(graduatedRefs, otherRefs);
  // A PASS-2 orphan ref is present: state the orphan disclosure (never "will NOT itself re-divert"), then ONE
  // "Separately, …" clause per other kind, so the composed text is a single grammatical paragraph.
  return [
    pass2OrphanKeptReasonFor(orphanRefs),
    graduatedRefs.length > 0 ? separatelySharedLatchClauseFor(graduatedRefs) : "",
    otherRefs.length > 0 ? separatelyKeptClauseFor(otherRefs) : "",
  ].filter((s) => s !== "").join(" ");
}

/** The "Separately, …" clause for pending shared-corrupt-latch claimants when a PASS-2 orphan text leads the reason. */
function separatelySharedLatchClauseFor(refs: string[]): string {
  return `Separately, it also shares a corrupt/unreadable latch file that is still needed by ${refs.length} other pending claimant(s) (${refs.join(", ")}) — that file stays on disk too, so this identity MAY RE-DIVERT from it as well; clearing that shared latch by its own 24-hex id (POST /internal/merge-quarantine/clear-by-path with {id}) lifts this identity and those claimants together.`;
}
export function keptReasonForRefsTestOnly(refs: string[], sharedGraduatedRefs: string[], pass2OrphanRefs: string[] = []): string { return keptReasonForRefs(refs, new Set(sharedGraduatedRefs), new Set(pass2OrphanRefs)); }

/** True when `file` (a latch basename) is still present in the quarantine dir. */
function latchBasenameStillOnDisk(file: string): boolean {
  try { return fs.existsSync(path.join(MERGE_QUARANTINE_DIR, file)); } catch { return true; }
}

/** The still-pending identities among `refs` that are fan-out claimants of a shared corrupt latch file that is
 *  STILL ON DISK: at least one pending entry of the identity carries the in-memory `sharedCorruptLatch` mint-time
 *  fact and that entry's own file survives. For these the cleared claimant re-arms on the next boot too,
 *  so the pending-branch text must not claim it will NOT re-divert (card 7d767b90). Decided from the live
 *  pending state, never from content shape; a ref with no pending entry is simply not counted (fails toward
 *  the unchanged wording). */
function sharedCorruptPendingRefsAmong(refs: string[]): Set<string> {
  const out = new Set<string>();
  for (const ref of refs) {
    const id = directPathIdentity(ref);
    const mine = pendingUnresolvedQuarantines.filter((p) => directPathIdentity(p.entry.repoPath) === id);
    // SOME tagged entry still having its file on disk is the shared fact: in a two-file shape (a shared corrupt
    // `<hash>.json` beside a tmp/safety-tmp residue of the same hash) each claimant carries one pending entry
    // per file, and the clear keeps both files (c4f0d786) — either one re-arms every claimant.
    if (mine.some((p) => p.sharedCorruptLatch === true && latchBasenameStillOnDisk(p.sourceFile))) out.add(ref);
  }
  return out;
}

/** True when `file` (a `.json` latch basename named in some entry's `orphanLatchFiles`) is still on disk, boot
 *  would treat its content as corrupt ({@link parseLatchRecordForBoot}) and its hash stem matches NO registered
 *  repo under boot's own three tiers ({@link buildLatchOwnerIndex}) — i.e. the shape boot's PASS 2 fans out to
 *  EVERY registered repo. The file is read and classified FIRST; the registered-repo index is built (via `owners`,
 *  memoized by the caller) only once a corrupt candidate exists, so a clear with no orphan never touches a
 *  registered path. A read failure other than a missing file counts as corrupt (fails toward MAY RE-DIVERT). */
function orphanLatchStillCorruptUnmatched(file: string, owners: () => ReturnType<typeof buildLatchOwnerIndex>): boolean {
  // `.json`, `.json.tmp-<pid>` and `.json.tmp-safety-<pid>-<hex>` are all collected into boot's orphanFilenames.
  const stem = latchHashStemOf(file);
  if (stem === undefined) return false;
  let raw: string | undefined;
  try { raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, file), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    // Unreadable: boot routes it to the hash's owner when one matches, else it is an orphan — so fall through
    // to the owner check below rather than calling it unmatched outright.
  }
  if (raw !== undefined) {
    try { parseLatchRecordForBoot(raw); return false; } catch { /* boot treats it as corrupt */ }
    // PASS 1b attributes a plain (non-safety) tmp whose content names an absolute repo BY CONTENT, never orphans it.
    if (!file.includes(".json.tmp-safety-") && /\.json\.tmp-/.test(file)) {
      let named: string | undefined;
      try { named = namedAbsoluteRepoPathOf(JSON.parse(raw)); } catch { /* unparsable: no content identity */ }
      if (named !== undefined) return false;
    }
  }
  const o = owners();
  return !(o.hashToRepo.has(stem) || o.unresolvedClaimantsByHash.has(stem) || (o.ancestorHashToRepo().get(stem)?.length ?? 0) > 0);
}

/** The refs among `refs` whose live entry (armed or pending) names a still-corrupt latch file that matches no
 *  registered repo (a PASS-2 orphan). A restart re-runs PASS 2 over that file, so the CLEARED claimant is
 *  re-diverted too — the kept-latch text must not claim it will NOT re-divert (card c56b4f39). Decided from live
 *  state; a ref with no such entry is simply not counted (fails toward the unchanged wording). */
function pass2OrphanRefsAmong(refs: string[]): Set<string> {
  const out = new Set<string>();
  if (refs.length === 0) return out;
  const withOrphanFiles = [...new Set([...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)])]
    .filter((e) => (e.orphanLatchFiles?.length ?? 0) > 0)
    .map((e) => ({ id: directPathIdentity(e.repoPath), files: e.orphanLatchFiles ?? [] }));
  if (withOrphanFiles.length === 0) return out;
  let ownersCache: ReturnType<typeof buildLatchOwnerIndex> | undefined;
  const owners = () => (ownersCache ??= buildLatchOwnerIndex(liveRegisteredRepoPaths()));
  const verdicts = new Map<string, boolean>();
  const isOrphan = (f: string): boolean => {
    let v = verdicts.get(f);
    if (v === undefined) { v = orphanLatchStillCorruptUnmatched(f, owners); verdicts.set(f, v); }
    return v;
  };
  for (const ref of refs) {
    const id = directPathIdentity(ref);
    if (withOrphanFiles.some((e) => e.id === id && e.files.some(isOrphan))) out.add(ref);
  }
  return out;
}

/** Machine-readable `code` of a clear-by-id refusal of a PASS-2 orphan stem. */
export const PASS2_ORPHAN_CLEAR_BY_ID_REFUSED_CODE = "pass2_orphan_clear_by_id_refused";

/**
 * The refusal for a clear-by-id of `id` when `<id>.json` (or its tmp residue) is a PASS-2 orphan — still corrupt, matching
 * no registered repo ({@link orphanLatchStillCorruptUnmatched}, boot's own classification) — AND at least one live entry
 * still names it in `orphanLatchFiles`. No entry lives at the orphan's hash, so a by-id clear could only no-op or lift
 * every repo at once; it refuses and names the referencing repos instead (card 3dcb1892). Undefined when it is not such
 * an orphan, or nothing references it (the raw-file fallback then deletes it as before).
 */
function pass2OrphanClearByIdRefusalFor(id: string): { ok: false; reason: string; code: typeof PASS2_ORPHAN_CLEAR_BY_ID_REFUSED_CODE } | undefined {
  const entries = [...new Set([...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)])];
  const refs = new Set<string>();
  let ownersCache: ReturnType<typeof buildLatchOwnerIndex> | undefined;
  const owners = () => (ownersCache ??= buildLatchOwnerIndex(liveRegisteredRepoPaths()));
  const verdicts = new Map<string, boolean>();
  for (const e of entries) {
    for (const f of e.orphanLatchFiles ?? []) {
      if (latchHashStemOf(f) !== id) continue;
      let v = verdicts.get(f);
      if (v === undefined) { v = orphanLatchStillCorruptUnmatched(f, owners); verdicts.set(f, v); }
      if (v) refs.add(e.repoPath);
    }
  }
  if (refs.size === 0) return undefined;
  const named = [...refs].sort();
  return {
    ok: false,
    code: PASS2_ORPHAN_CLEAR_BY_ID_REFUSED_CODE,
    reason: `latch id '${id}' is a corrupt/unreadable latch file that matches no registered repo — it has no entry of its own to clear, and boot fans it out to EVERY registered repo, so a clear by this id is refused (it can neither lift one repo's quarantine nor, by design, lift every repo's in one call). It is still referenced by ${named.length} claimant(s) (${named.join(", ")}). Nothing was cleared. Clear each named claimant by its own repoPath (POST /internal/merge-quarantine/clear-by-path with {"repoPath": <claimant>}) or route id; once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.`,
  };
}

/** The "Separately, …" clause for referencers kept by another route (shared by the mixed texts below). */
function separatelyKeptClauseFor(otherRefs: string[]): string {
  return `Separately, a latch file it referenced is also still needed by ${otherRefs.length} other claimant(s) that structurally depend on it (${otherRefs.join(", ")}) — it stays on disk, and those claimants WILL RE-DIVERT on the next restart until each of them is cleared too (clear each by its own repoPath or id; see stillBlockedCoOccupants).`;
}

/** The reason text when a GRADUATED clear's referencers are a MIX: `graduatedRefs` (the shared-latch
 *  disclosure — the cleared claimant itself MAY re-divert) plus `otherRefs` (kept by another route). The
 *  "will NOT itself re-divert" claim of {@link keptOnlyReasonFor} is never stated here, since it is false
 *  whenever any graduated ref is present. */
function mixedKeptReasonAfterGraduatedClearFor(graduatedRefs: string[], otherRefs: string[]): string {
  return `${sharedLatchKeptAfterGraduatedClearReasonFor(graduatedRefs)} ${separatelyKeptClauseFor(otherRefs)}`;
}

/** The reason text when the kept latch file is a PASS-2 ORPHAN (a corrupt file matching no registered repo): no
 *  entry lives at its hash, so a clear by its 24-hex id lifts nothing — the working remedy is clearing each
 *  referencer by its own repoPath/route id, after which the clear deletes the file. The cleared identity MAY
 *  RE-DIVERT because boot fails every registered repo closed on that file (card c56b4f39). */
function pass2OrphanKeptReasonFor(refs: string[]): string {
  return `this identity's own quarantine record is lifted, but a corrupt/unreadable latch file matching no registered repo is still on disk and is still referenced by ${refs.length} other claimant(s) (${refs.join(", ")}) — the file stays on disk, and on the next restart boot fails EVERY registered repo closed on it, so this identity MAY RE-DIVERT too, along with those claimants. Clear each named claimant by its own repoPath or route id (see stillBlockedCoOccupants); once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.`;
}

/** The reason text for a clear whose OWN identity is genuinely lifted, but a latch file it referenced is
 *  kept on disk purely because its own CONTENT parsed to a different repoPath (no true in-memory
 *  referencer at all — see {@link keptOnlyReasonFor}'s own doc for that case instead). {@link
 *  keptOnlyReasonFor}'s wording assumes a true referencer and reads as a garbled "0 other claimant(s) …
 *  ()" when `refs` is empty — this is the DISTINCT clause for a content-only keep, so every content-only
 *  branch names a real reason instead of falling through to that broken text or to none at all.
 *
 * @decision 0a783fb2 (Code Review 47289f8d) — shared by every call site that can
 * report a content-only keep (clearMergeQuarantineReporting, clearMergeQuarantineByRecordedPath), so
 * neither drifts from the other.
 */
// @decision 25d0d45b (Round 5) — `blockedBy` (optional, keyed by repoPath) adds the human-facing text
// for "refused right now by a different identity" — it used to exist only in a sweep's console.error.
function contentKeptOnlyReasonFor(repoPaths: string[], blockedBy?: ReadonlyMap<string, ContentKeptBlockedBy>): string {
  const base = `this identity's own quarantine is lifted, but a latch file it referenced holds ${repoPaths.length} other repo${repoPaths.length === 1 ? "'s" : "s'"} own outstanding token${repoPaths.length === 1 ? "" : "s"} (${repoPaths.join(", ")}, content-parsed — see contentKeptRepoPaths) and was kept rather than destroyed; it will re-divert on the next restart until a later successful clear resolves it.`;
  const blockedClauses = repoPaths.flatMap((rp) => {
    const b = blockedBy?.get(rp);
    if (!b) return [];
    return [`'${rp}' is refused RIGHT NOW by a DIFFERENT identity's own entry ('${b.repoPath}') — its own content stays on disk and arms at the next boot; clearing '${b.repoPath}' does NOT release '${rp}'.`];
  });
  return blockedClauses.length > 0 ? `${base} ${blockedClauses.join(" ")}` : base;
}

/** The reason text for a clear whose OWN identity is genuinely lifted, but a kept latch file could be
 *  attributed to NEITHER a true referencer NOR a content-parsed repoPath (an unconfirmed EPERM/EBUSY
 *  unlink, or a marked-but-unprovable-coverage keep) — shared so this exact wording never drifts between
 *  every branch that can report it.
 *
 * @decision 0a783fb2 (Code Review 47289f8d) — factored out of
 * clearMergeQuarantineByRecordedPath's own inline literal so clearMergeQuarantineReporting's own
 * latchKept branch can share it instead of hand-rolling a second copy.
 */
function unattributedKeptReasonFor(): string {
  return "this identity's own quarantine is lifted, but a physical latch file it referenced is still on disk — its content could not be durably confirmed removed or fully covered, so no specific other claimant can be named; it will re-divert on the next restart until it is removed (by hand, or by a later successful clear, which may need a daemon restart first).";
}

/** Max latch basenames an unlink-failed clause names before collapsing the rest into "and N more". */
const UNLINK_FAILED_CLAUSE_MAX_NAMES = 5;

/** The still-present subset of `names` (deduped, order kept): a file an LATER step of the same call
 *  removed is not a failure the human can act on, so it is never named.
 *
 * @decision b11056a9 — names come ONLY from real failed-unlink events recorded next to the sweeps'
 * existing `unlinkFailed` flags, never from a keep (a retracted content keep must never be named).
 */
function liveUnlinkFailedNames(names: Iterable<string>): string[] {
  const out: string[] = [];
  for (const n of names) {
    if (out.includes(n)) continue;
    if (fs.existsSync(path.join(MERGE_QUARANTINE_DIR, n))) out.push(n);
  }
  return out;
}

/** The actionable sentence for a clear that kept latch file(s) because an unlink FAILED — basenames only
 *  (no directory, no errno text, no content), at most {@link UNLINK_FAILED_CLAUSE_MAX_NAMES} named.
 *  Empty string when there is nothing to name, so a caller can append it unconditionally.
 *
 * @decision b11056a9 — appended to (never substituted for) the base reason, so it cannot hide another cause.
 *
 * @decision dff9a607 — never advise an in-process retry: it can silently no-op, so only remove-by-hand or restart-and-clear is named.
 */
function unlinkFailedClauseFor(names: readonly string[]): string {
  if (names.length === 0) return "";
  const shown = names.slice(0, UNLINK_FAILED_CLAUSE_MAX_NAMES).join(", ");
  const more = names.length > UNLINK_FAILED_CLAUSE_MAX_NAMES ? ` and ${names.length - UNLINK_FAILED_CLAUSE_MAX_NAMES} more` : "";
  return `An unlink failed for ${shown}${more} (in the merge-quarantine directory); remove ${names.length === 1 ? "it" : "them"} by hand, or restart the daemon and clear again once the cause is gone — a retry in the same process may not reach ${names.length === 1 ? "it" : "them"}.`;
}

/** `base` with the unlink-failed clause appended when `names` has any still-present file; else `base`
 *  unchanged. An empty `base` yields the clause alone (the by-id route has no base reason of its own). */
function withUnlinkFailedClause(base: string | undefined, names: Iterable<string>): string | undefined {
  const clause = unlinkFailedClauseFor(liveUnlinkFailedNames(names));
  if (!clause) return base;
  return base ? `${base} ${clause}` : clause;
}

/** @decision 4913e721 — `knownOccupant`, when given, is a pre-delete snapshot of whatever entry the
 *  caller already had armed at this key, passed through so a lost-from-the-live-maps `provenanceUnknown`
 *  can still be recovered — see {@link protectOccupantContentBeforeDelete}'s own doc. */
function protectDegradedOccupantBeforeDelete(final: string, clearingRepoPath: string, protectResolvableToo = false, liftedKeys: ReadonlySet<string> = new Set(), knownOccupant?: MergeQuarantineEntry): ProtectResult {
  const result = differentUnresolvableOccupantRepoPathAt(final, clearingRepoPath, protectResolvableToo);
  if (result.state === "none") return { ok: true };
  if (result.state === "unknown") {
    // @decision 63e49ee2 (round 3) — mark this basename kept via the identity-less ownership set so
    // every OTHER reference-aware sweep in this module also honours it. See {@link keptUnreadableLatchFiles}.
    keptUnreadableLatchFiles.add(path.basename(final));
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] keeping ${path.basename(final)} on disk — its content could not be read (for a reason other than being missing) while clearing ${clearingRepoPath}, so it may genuinely be a different, unresolvable entry's own exclusive backing; treating this as UNKNOWN rather than assuming nothing to protect. It is marked kept in THIS PROCESS too (fail-closed, over-broad until a reboot or a later successful read resolves it), and it survives on disk for either to recover.`);
    return { ok: false };
  }
  return protectOccupantContentBeforeDelete(final, result.repoPath, clearingRepoPath, liftedKeys, knownOccupant);
}

/**
 * @decision d163aef5 (round 3) — the TOKEN-OVERLAP-gated twin of {@link protectDegradedOccupantBeforeDelete},
 * for when `clearedEntry`'s own claim to this key could be a tautological walk-up; see {@link
 * unincorporatedOccupantRepoPathAt}'s own doc for why this needs a different gate.
 *
 * @decision d2582692 — `clearIdentity` forwards to the SAME skip {@link unincorporatedOccupantRepoPathAt}
 * now carries — see that function's own doc.
 *
 * @decision 4900c365 — same `false`-only-on-a-failed-write contract as {@link protectDegradedOccupantBeforeDelete}.
 *
 * @decision 63e49ee2 — same `"unknown"`-returns-`false`-without-content contract as
 * {@link protectDegradedOccupantBeforeDelete}. See the decision record.
 */
function protectUnincorporatedOccupantBeforeDelete(final: string, clearedEntry: MergeQuarantineEntry, clearIdentity?: string, liftedKeys: ReadonlySet<string> = new Set()): ProtectResult {
  const result = unincorporatedOccupantRepoPathAt(final, clearedEntry, clearIdentity);
  if (result.state === "none") return { ok: true };
  if (result.state === "unknown") {
    // @decision 63e49ee2 (round 3) — same identity-less ownership set as
    // {@link protectDegradedOccupantBeforeDelete}'s own "unknown" branch.
    keptUnreadableLatchFiles.add(path.basename(final));
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] keeping ${path.basename(final)} on disk — its content could not be read (for a reason other than being missing) while clearing ${clearedEntry.repoPath}, so it may genuinely belong to an unincorporated foreign occupant; treating this as UNKNOWN rather than assuming nothing to protect. It is marked kept in THIS PROCESS too, fail-closed and over-broad until a reboot or a later successful read resolves it.`);
    return { ok: false };
  }
  return protectOccupantContentBeforeDelete(final, result.repoPath, clearedEntry.repoPath, liftedKeys);
}

/**
 * THE single chokepoint deciding whether an occupant's own `resolvedKey` may ride along onto a
 * protective copy — called BOTH before any union (on the freshly-read `toPersist`) and again AFTER one
 * (on whatever `toWrite`/`kept` the union actually produced), so a union against an on-disk or in-memory
 * sibling can never reintroduce a key this call already excluded. Excludes on EITHER condition:
 * `resolvedKey` is a member of `liftedKeys` (every key the CURRENT clear/raise operation is itself
 * touching — see each call site's own `liftedKeys` computation), or it names the same key `final` is
 * physically filed under right now (the caller-independent fallback — safe even if some future call site
 * forgets to thread a complete `liftedKeys`).
 *
 * @decision 4b06875f — see the decision record's "Follow-up 4b06875f" (Round 2)
 * section for the two-finding repro this chokepoint closes and why a single shared helper, not two
 * independently-written checks, is required.
 */
function excludeLiftedResolvedKey(resolvedKey: string | undefined, final: string, liftedKeys: ReadonlySet<string>): string | undefined {
  if (resolvedKey === undefined) return undefined;
  if (liftedKeys.has(resolvedKey)) return undefined;
  const finalJsonIdx = path.basename(final).indexOf(".json");
  const finalOwnHash = finalJsonIdx === -1 ? path.basename(final) : path.basename(final).slice(0, finalJsonIdx);
  if (quarantineHashForKey(resolvedKey) === finalOwnHash) return undefined;
  return resolvedKey;
}

/** The plural counterpart of {@link excludeLiftedResolvedKey} — applies the SAME per-key exclusion to
 *  every member of a `resolvedKeys` array, so a protective copy made during a clear can never carry
 *  forward a key that clear is itself lifting.
 *
 *  @decision 43cf3b26 — see the decision record's own "retention rule" section. */
function excludeLiftedResolvedKeys(keys: string[] | undefined, final: string, liftedKeys: ReadonlySet<string>): string[] | undefined {
  const filtered = (keys ?? []).filter((k): k is string => excludeLiftedResolvedKey(k, final, liftedKeys) !== undefined);
  return filtered.length > 0 ? filtered : undefined;
}

/** Disclosure-safe, logging-ONLY warning for `protectOccupantContentBeforeDelete`'s own
 *  `atFinalBasenameIdx` re-point (both the both-indices branch and the atFinalBasenameIdx-only branch) —
 *  never a fix, never a behavior change. `c9114934` forbids unioning `oldAtFinalBasename`'s own tokens
 *  into `toWrite`/`written.entry` (its token set can be contaminated by a boot-time `armQuarantineKey`
 *  cross-identity union that never stamps `contributorRepoPaths`/`provenanceUnknown` — see
 *  docs/decisions/f00e9de8-*.md for why no safe discriminator exists today), so a re-point can silently
 *  drop an in-memory-only token this twin genuinely owned. This logs the COUNT and the twin's own
 *  disclosure-safe identity (`repoPath`, `armedKeys`) — NEVER a token value — so the loss is audited
 *  instead of silent. No-op (and logs nothing) when nothing is actually dropped.
 *
 * @decision f00e9de8 — accepted residual; see the decision record for why a union fix is unsafe without
 * card `398f476c`'s own token-level identity model. */
function logProtectRepointDroppedTokens(oldAtFinalBasename: MergeQuarantineEntry, writtenEntry: MergeQuarantineEntry): void {
  const keptTokens = new Set(writtenEntry.tokens);
  const droppedCount = oldAtFinalBasename.tokens.filter((t) => !keptTokens.has(t)).length;
  if (droppedCount === 0) return;
  const keys = oldAtFinalBasename.armedKeys?.length ? oldAtFinalBasename.armedKeys.join(", ") : "(no armedKeys recorded)";
  // eslint-disable-next-line no-console
  console.warn(`[merge-quarantine] protect-repoint-dropped-tokens — re-pointing an armed twin for '${oldAtFinalBasename.repoPath}' (armed at key(s): ${keys}) during protectOccupantContentBeforeDelete dropped ${droppedCount} in-memory-only token(s) never reflected in the durable copy (c9114934 forbids unioning them in; never logging token values).`);
}

/** Shared tail for both protect-before-delete wrappers above — durably copies `final`'s own content
 *  aside (under `occupantRepoPath`'s own pending-divert filename) before the caller's own unconditional
 *  unlink proceeds. `describeClearer` is used only for the failure log's own wording.
 *
 * @decision 4900c365 — `false` ONLY when genuine foreign content existed and its durable write failed;
 * every other outcome (nothing to protect, or a successful write) is `true`. See the decision record.
 *
 * @decision 63e49ee2 — ALSO `false` on a non-ENOENT read failure of `final`: there is no parsed content
 * left to copy aside, so keeping `final` itself, unmodified, is the only remaining protection. See the
 * decision record.
 *
 * @decision 7a7e041b — reads on-disk tokens via {@link readSurvivingOnDiskTokens} (shared with
 * {@link reconcileMarkedBasenameBeforeWrite}) and skips the copy-aside when every real on-disk token is
 * already cleared — see the decision record for why that's safe.
 *
 * @decision 4913e721 — `provenanceUnknown` is OR'd with {@link inMemoryProvenanceUnknownFor}'s own live
 * scan AND (when its identity matches `occupantRepoPath`) `knownOccupant`'s own mark — never disk bytes
 * alone. See the decision record. */
function protectOccupantContentBeforeDelete(final: string, occupantRepoPath: string, describeClearer: string, liftedKeys: ReadonlySet<string> = new Set(), knownOccupant?: MergeQuarantineEntry): ProtectResult {
  let raw: string;
  try {
    raw = fs.readFileSync(final, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true }; // missing — nothing to protect
    // @decision 63e49ee2 (round 3) — the caller already confirmed `occupantRepoPath` via an EARLIER
    // successful read; THIS read failing (a second, independent attempt) still needs the same
    // identity-less ownership mark as every other "unknown" branch, or no one ever marks this file kept.
    keptUnreadableLatchFiles.add(path.basename(final));
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] could not read ${path.basename(final)} (for a reason other than being missing) while protecting it for ${occupantRepoPath} before clearing ${describeClearer} — treating this as UNKNOWN rather than nothing to protect; it is marked kept in THIS PROCESS too, and ${path.basename(final)} is kept on disk, unmodified, instead of being overwritten or deleted.`);
    return { ok: false };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: true }; } // corrupt — nothing to protect
  if (!isReadableLatchRecord(parsed)) return { ok: true }; // e.g. the bare literal `null` — nothing to protect
  if (typeof parsed.repoPath !== "string" || typeof parsed.branch !== "string" || typeof parsed.reason !== "string") return { ok: true };
  const { raw: rawTokens, surviving: survivingTokens } = readSurvivingOnDiskTokens(parsed, parsed.repoPath);
  // @decision 7a7e041b — every real on-disk token was already deliberately cleared by
  // THIS process — there is no owner left to protect, so skip the copy-aside entirely rather than persist
  // an empty or random-token record. See this function's own jsdoc above for why this is safe.
  if (rawTokens.length > 0 && survivingTokens.length === 0) return { ok: true };
  const tokens = survivingTokens.length > 0 ? survivingTokens : [randomUUID()];
  // @decision 4b06875f — carry the occupant's own on-disk `resolvedKey` onto
  // `toPersist` via the shared {@link excludeLiftedResolvedKey} chokepoint — see that function's own doc.
  const occupantResolvedKey = typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined;
  const resolvedKeyToCarry = excludeLiftedResolvedKey(occupantResolvedKey, final, liftedKeys);
  // @decision 43cf3b26 — plural counterpart of the scalar carry-forward just above.
  const occupantResolvedKeys = Array.isArray(parsed.resolvedKeys) && parsed.resolvedKeys.every((s): s is string => typeof s === "string")
    ? parsed.resolvedKeys : undefined;
  const resolvedKeysToCarry = excludeLiftedResolvedKeys(occupantResolvedKeys, final, liftedKeys);
  // NOTE: this literal's TAIL (through `const finalBasename`) is a withDistMutation anchor in merge-quarantine-unknown-provenance.mjs — add new fields near the top, not the end.
  const toPersist: MergeQuarantineEntry = {
    repoPath: parsed.repoPath, branch: parsed.branch, reason: parsed.reason,
    opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
    // @decision c02784b5 — carry the placeholder flag too (same predicate as the disk readers): this copy
    // is the SAME occupant, and a dropped flag leaves the in-process entry unflagged until a reboot.
    placeholder: isPlaceholderEntryShape(parsed) ? true : undefined,
    enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
    tokens,
    orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
      ? parsed.orphanLatchFiles : undefined,
    // @decision 3be11be4 (Round 3) — carry `identityAtRaise` forward too, same reason as
    // `contributorRepoPaths` just below: this IS the same occupant, never a new raise.
    identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
    // @decision 6de79dc0 — same reason, carry `genuineContributorKeys` forward too.
    genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
      ? parsed.genuineContributorKeys : undefined,
    // @decision 82032b5c — carry `contributorRepoPaths` forward too, or this protective copy silently
    // drops the runtime-union provenance the on-disk `final` was carrying, reopening clear-by-id ambiguity
    // for whatever survives via this copy.
    contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.contributorRepoPaths : undefined,
    // @decision 3b1944b6 (Round 4) — same carry-forward, same reason, for its own sticky history field.
    reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.reducedContributorRepoPaths : undefined,
    // @decision db0a9db0 — same carry-forward, same reason, for this explicit field whitelist.
    // @decision 4913e721 — see this function's own doc for the two in-memory sources OR'd in here too.
    provenanceUnknown: parsed.provenanceUnknown === true
      || inMemoryProvenanceUnknownFor(occupantRepoPath)
      || (knownOccupant !== undefined && directPathIdentity(knownOccupant.repoPath) === directPathIdentity(occupantRepoPath) && knownOccupant.provenanceUnknown === true)
      ? true : undefined,
    // @decision db0a9db0 (round 2) — same carry-forward for the precision-guard field.
    provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
    // @decision 4b06875f — see the guard computed just above; `undefined` here is the pre-existing,
    // unchanged behavior for every self-consistently-filed (collision) occupant.
    resolvedKey: resolvedKeyToCarry,
    resolvedKeys: resolvedKeysToCarry,
  };
  const finalBasename = path.basename(final);
  // @decision 6451a749 — route through the SAME chokepoint `mintPendingDivert`
  // uses, never an in-memory-only lookup: an on-disk occupant never scanned, or now living at a
  // `-collision-` file, must never be silently overwritten.
  const diskReconciled = reconcilePendingDivertTarget(toPersist);
  const { filename } = diskReconciled;
  const atFilenameIdx = pendingUnresolvedQuarantines.findIndex((p) => p.sourceFile === filename);
  const atFinalBasenameIdx = finalBasename === filename ? -1 : pendingUnresolvedQuarantines.findIndex((p) => p.sourceFile === finalBasename);
  // Capture BOTH indices' own current entries NOW, before anything below unions against them or mutates
  // the array — `oldAtFinalBasename` in particular must be read now, since branch 1 below splices that
  // slot away.
  const oldAtFilename = atFilenameIdx >= 0 ? pendingUnresolvedQuarantines[atFilenameIdx]!.entry : undefined;
  const oldAtFinalBasename = atFinalBasenameIdx >= 0 ? pendingUnresolvedQuarantines[atFinalBasenameIdx]!.entry : undefined;
  // @decision cd5a3cf9 — a basename match is never proof of same identity; gate
  // every union/re-point use of `oldAtFilename`/`oldAtFinalBasename` below on a verified identity match
  // against `toPersist.repoPath`, captured here before any union or mutation. See the decision record.
  const occupantIdentity = directPathIdentity(toPersist.repoPath);
  const atFilenameSameIdentity = oldAtFilename !== undefined && directPathIdentity(oldAtFilename.repoPath) === occupantIdentity;
  const atFinalBasenameSameIdentity = oldAtFinalBasename !== undefined && directPathIdentity(oldAtFinalBasename.repoPath) === occupantIdentity;
  // @decision 6451a749 (Round 2) — ALSO union the in-memory record at
  // `atFilenameIdx` (never `atFinalBasenameIdx`) ON TOP of the disk read above — memory can legitimately
  // outrun disk (an earlier durable write for this identity already failed); see the decision record.
  // @decision 050a4428 — ACCEPTED RESIDUAL: this entry's own `resolvedKey` can be a STALE,
  // never-filtered copy that resurrects an unrelated key a prior union already excluded (fail-closed only).
  // @decision cd5a3cf9 — gated on `atFilenameSameIdentity`, never the bare index.
  const toWriteUnfiltered = atFilenameSameIdentity
    ? unionQuarantineEntries(diskReconciled.toWrite, oldAtFilename!, { explicitResolvedKeyRule: true })
    : diskReconciled.toWrite;
  // @decision 4b06875f (Round 2) — re-apply the SAME exclusion to whatever either
  // union above produced — a union against an on-disk or in-memory sibling can reintroduce a key
  // `toPersist` already correctly excluded; never trust a union's own output unfiltered.
  // @decision 43cf3b26 — plural counterpart of the re-filter just above.
  const toWriteFiltered: MergeQuarantineEntry = toWriteUnfiltered.resolvedKey === undefined && toWriteUnfiltered.resolvedKeys === undefined
    ? toWriteUnfiltered
    : {
      ...toWriteUnfiltered,
      resolvedKey: excludeLiftedResolvedKey(toWriteUnfiltered.resolvedKey, final, liftedKeys),
      resolvedKeys: excludeLiftedResolvedKeys(toWriteUnfiltered.resolvedKeys, final, liftedKeys),
    };
  // @decision da7bf48e (M1) — carry `oldAtFinalBasename`'s own `orphanLatchFiles` forward also into
  // `toWrite`, in addition to `kept`'s own carry below, which must stay: `written.entry` is built from
  // `toWrite` alone, so a replaced slot's tracked strays must be handed forward here too.
  // @decision da7bf48e (M1, Code Review round 2) — but exclude `finalBasename` itself: unlike `kept`
  // (which physically lives there), `written.entry` relocates away, and `final` gets unlinked and can be
  // reused by a DIFFERENT occupant's own latch next — see the decision record's "M1" section.
  const toWrite: MergeQuarantineEntry = atFinalBasenameSameIdentity
    ? {
      ...toWriteFiltered,
      orphanLatchFiles: [...new Set([...(toWriteFiltered.orphanLatchFiles ?? []), ...(oldAtFinalBasename!.orphanLatchFiles ?? [])])]
        .filter((f) => f !== finalBasename),
    }
    : toWriteFiltered;
  // @decision 4be98ac8 — match relocated records by identity + exact safety-tmp name shape, never by
  // `orphanLatchFiles`; fold into the write only (not `toWrite`), so the double-fault branch stays fail-closed.
  const relocatedHits = pendingUnresolvedQuarantines.filter((p) =>
    RELOCATED_SAFETY_TMP_RECORD_RE.test(p.sourceFile)
    && directPathIdentity(p.entry.repoPath) === occupantIdentity);
  const relocatedNames = new Set(relocatedHits.map((p) => p.sourceFile));
  const toWriteMerged: MergeQuarantineEntry = relocatedHits.length === 0
    ? toWrite
    : (() => {
      const u = relocatedHits.reduce((acc, p) => unionQuarantineEntries(acc, p.entry, { explicitResolvedKeyRule: true }), toWrite);
      const orphans = (u.orphanLatchFiles ?? []).filter((f) => !relocatedNames.has(f));
      return { ...u, orphanLatchFiles: orphans.length > 0 ? orphans : undefined };
    })();
  // @decision 4b06875f — `toPersist`/`toWrite` carry `resolvedKey` ONLY as filtered by
  // `excludeLiftedResolvedKey` (never `armedKeys`) — including the in-memory entry a union below may
  // introduce; nothing here bypasses that filter. This keeps 82032b5c/c9114934's own invariant intact.
  // @decision 702b4241 (round 4) — use whatever `writePendingDivertFile` ACTUALLY wrote to below, never
  // `filename`/`toWrite` unconditionally — `filename` can itself be marked `keptUnreadableLatchFiles`
  // (see the decision record's "Round 4" section), in which case the write redirects elsewhere.
  // @decision 2dd97aaa (Follow-up 535fd69d) — `toWrite` is a copy-aside of `occupantRepoPath`'s own content (already filtered
  // through `clearedTokens` at READ time, via `readSurvivingOnDiskTokens`), never a narrowing of a token
  // set this call itself decided to drop; `droppedTokens` is empty.
  const written = writePendingDivertFile(filename, toWriteMerged, new Set());
  if (!written.ok) {
    // @decision 59e758e5 (round 3) — never unlink: `toWrite` can carry a memory-only token `final`'s
    // own bytes never received (round-1's "already duplicated" claim was false here). Keep the tmp.
    // @decision 4900c365 (round 2) — re-establish an in-memory record that OWNS `final` at its OWN
    // current name (self-referenced in `orphanLatchFiles`): enforces in THIS process too, not only on a
    // later boot, and every reference-aware sweep in this module already honours this ownership shape.
    //
    // @decision 6451a749 (Round 2) — `orphanLatchFiles` comes from `toPersist`
    // ALONE, never `toWrite`: `toWrite` can carry a FOREIGN orphan reference (from `filename`'s own
    // record); `kept` lives at `finalBasename` and must never inherit one to wrongly sweep later.
    // @decision 8d80b736 (card da7bf48e) — track `written.strandedTmp`'s own basename (never the
    // absolute path, never unlink), AND union `oldAtFinalBasename`'s own `orphanLatchFiles` forward when
    // `atFinalBasenameSameIdentity` — or an untracked/overwritten stray durably resurrects a cleared token.
    const kept: MergeQuarantineEntry = {
      ...toWrite,
      orphanLatchFiles: [...new Set([
        ...(toPersist.orphanLatchFiles ?? []),
        ...(atFinalBasenameSameIdentity ? (oldAtFinalBasename!.orphanLatchFiles ?? []) : []),
        finalBasename,
        ...(written.strandedTmp ? [path.basename(written.strandedTmp)] : []),
      ])],
    };
    // @decision 37452ddd — `oldAtFinalBasename` can ALSO be an 883e29bc twin armed
    // in `activeQuarantines`; re-point via `replaceEntryEverywhere` before overwriting this slot, or the
    // active side is left pointing at an object this double-fault branch is about to discard.
    // @decision cd5a3cf9 — gated on `atFinalBasenameSameIdentity`, never the bare
    // index: a mismatched-identity slot is left completely untouched, not re-pointed or overwritten.
    if (atFinalBasenameSameIdentity) {
      replaceEntryEverywhere(activeQuarantines, oldAtFinalBasename!, kept);
      pendingUnresolvedQuarantines[atFinalBasenameIdx] = { entry: kept, sourceFile: finalBasename };
    } else {
      pendingUnresolvedQuarantines.push({ entry: kept, sourceFile: finalBasename });
    }
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] could not durably write a fresh pending-divert copy for degraded occupant ${occupantRepoPath} before clearing ${describeClearer} — ${finalBasename} is kept on disk, as its OWN self-owned pending record, instead; ${occupantRepoPath} stays enforced in THIS PROCESS too (not only after a later boot).`);
    // @decision 182c01cc — even on this double-fault fallback, the occupant genuinely survives (in
    // memory, at its OWN old name) — name it, so a caller's "still blocked" report isn't silently blind
    // to this branch just because the durable write failed.
    //
    // @decision 182c01cc (round 4, CR3 MAJOR) — `relocated:false`: nothing new was minted, the occupant
    // stays at `finalBasename` — a caller must bucket this as KEPT, never relocated.
    return { ok: false, persisted: { repoPath: toPersist.repoPath, sourceFile: finalBasename }, relocated: false };
  }
  // @decision 63e49ee2 (round 5) — `final`'s own content is now durably copied aside (the write above
  // just succeeded) — a read-failure mark on `final`'s OWN basename (distinct from `filename`, already
  // cleared inside writePendingDivertFile) no longer needs to block deleting `final` itself.
  keptUnreadableLatchFiles.delete(finalBasename);
  // Commit the DURABLE (never the stale boot-time) content to memory too, so a later in-process query —
  // or a later protect call that finds this same ref via `atFilenameIdx` — never sees the contaminated
  // object again. Re-point any EXISTING pending reference to `final`'s own basename (e.g. its boot-time
  // degraded-divert push) onto the new, durable filename — never leave it dangling at the name about to
  // be deleted.
  //
  // @decision 37452ddd — EITHER index's own entry can be an 883e29bc twin, and the
  // two indices' entries can be TWO DIFFERENT objects (one armed, one pending-only) — re-point BOTH via
  // `replaceEntryEverywhere` before either slot is overwritten/discarded, or the active side goes stale.
  // @decision cd5a3cf9 — every branch below is gated on `atFilenameSameIdentity`/
  // `atFinalBasenameSameIdentity`, never the bare index — a mismatched-identity slot is left completely
  // untouched (no union, no re-point, no splice) and falls through to the independent-mint `else` below.
  if (atFilenameSameIdentity) {
    replaceEntryEverywhere(activeQuarantines, oldAtFilename!, written.entry);
    if (atFinalBasenameSameIdentity) {
      // @decision f00e9de8 — log (never union) whatever in-memory-only tokens this re-point drops.
      logProtectRepointDroppedTokens(oldAtFinalBasename!, written.entry);
      replaceEntryEverywhere(activeQuarantines, oldAtFinalBasename!, written.entry);
    }
    pendingUnresolvedQuarantines[atFilenameIdx] = { entry: written.entry, sourceFile: written.filename };
    if (atFinalBasenameSameIdentity) pendingUnresolvedQuarantines.splice(atFinalBasenameIdx, 1);
  } else if (atFinalBasenameSameIdentity) {
    // @decision 37452ddd — re-point for the REPLACEMENT only, never as a union
    // source — `c9114934` still forbids unioning `atFinalBasenameIdx`'s own tokens into `toWrite`.
    // @decision f00e9de8 — log (never union) whatever in-memory-only tokens this re-point drops.
    logProtectRepointDroppedTokens(oldAtFinalBasename!, written.entry);
    replaceEntryEverywhere(activeQuarantines, oldAtFinalBasename!, written.entry);
    pendingUnresolvedQuarantines[atFinalBasenameIdx] = { entry: written.entry, sourceFile: written.filename };
  } else {
    // @decision 1922be3a (round 4) — ALWAYS mint an independent, durably-tracked pending record here;
    // never fold into a live entry's own `orphanLatchFiles` (round 2's now-removed
    // `liveEntrySupersettingTokens` branch resurrected a cleared token — see the decision record).
    pendingUnresolvedQuarantines.push({ entry: written.entry, sourceFile: written.filename });
  }
  // @decision 4be98ac8 — the merged write above succeeded: fold each relocated record into it, drop its
  // pending slot, and sweep its physical file via the ownership-aware sweep — but only when that file's
  // surviving on-disk tokens are all in the entry just durably written (else keep it, fail closed).
  // "Kept" means TRACKED: a file left on disk (unsafe/uncovered read, or a sweep that did not unlink) keeps
  // its pending slot and entry exactly as they were, so something in memory still references it, and a
  // reboot still recovers it by its safety-tmp name. Only a swept or already-gone file loses its slot.
  for (const reloc of relocatedHits) {
    const onDisk = readPendingDivertFileAt(path.join(MERGE_QUARANTINE_DIR, reloc.sourceFile));
    let settled = onDisk.state === "enoent";
    if (!settled && onDisk.state === "entry" && onDisk.entry.tokens.every((t) => written.entry.tokens.includes(t))) {
      // Re-point first so the ownership check below never sees the old object as a rival owner.
      replaceEntryEverywhere(activeQuarantines, reloc.entry, written.entry);
      const slot = pendingUnresolvedQuarantines.findIndex((p) => p === reloc);
      if (slot >= 0) pendingUnresolvedQuarantines.splice(slot, 1);
      settled = !sweepOwnLatchFileUnlessOwnedElsewhere(reloc.sourceFile).kept;
      if (!settled) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] relocated safety-tmp record ${reloc.sourceFile} was folded into ${written.filename} but its file could not be swept — keeping it tracked as an orphan of ${written.filename}.`);
        written.entry.orphanLatchFiles = [...new Set([...(written.entry.orphanLatchFiles ?? []), reloc.sourceFile])];
      }
      continue;
    }
    if (settled) {
      replaceEntryEverywhere(activeQuarantines, reloc.entry, written.entry);
      const slot = pendingUnresolvedQuarantines.findIndex((p) => p === reloc);
      if (slot >= 0) pendingUnresolvedQuarantines.splice(slot, 1);
    } else {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] relocated safety-tmp record ${reloc.sourceFile} not swept (unsafe, unreadable, or tokens not covered by ${written.filename}) — left on disk and in its own pending slot.`);
    }
  }
  // @decision 182c01cc — every branch above durably persists the occupant at `written.filename`; name it
  // once here rather than duplicating this at each branch. `toPersist.repoPath` (never toWrite's, which
  // can carry a union) is always this function's own occupant identity.
  //
  // @decision 182c01cc (round 4, CR3 MAJOR) — `relocated:true`: the write above just succeeded, so
  // `written.filename` genuinely names a new/re-pointed latch, distinct from `final`'s own basename.
  return { ok: true, persisted: { repoPath: toPersist.repoPath, sourceFile: written.filename }, relocated: true };
}

/**
 * Unlink a pending file whose entry {@link mergeTokenIntoPendingEntries} just absorbed into `merged`
 * (already durably written). Never a bare unlink: the content precondition (readable record, same
 * identity, every on-disk token in `merged.tokens`) runs first and anything unprovable keeps the file;
 * ownership is then decided by {@link sweepOwnLatchFileUnlessOwnedElsewhere} with NO `candidateTokens`, so
 * an active entry's own armed-key file is never settled by coverage. A real failed unlink is warned.
 *
 * @decision 5fa6069e — absorbed-file cleanup stays on this ownership-gated path; do not widen to a bare unlink.
 */
function sweepAbsorbedPendingFile(filename: string, merged: MergeQuarantineEntry, freshToken: string): void {
  const full = path.join(MERGE_QUARANTINE_DIR, filename);
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(full, "utf8")); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // already gone: nothing stale left
    // A non-ENOENT read failure (EACCES/EBUSY) or corrupt JSON proves nothing about the content: keep it.
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] kept ${merged.repoPath}'s absorbed pending latch ${filename}: its content could not be read to prove it is covered.`);
    return;
  }
  if (!isReadableLatchRecord(parsed) || typeof parsed.repoPath !== "string") return;
  if (directPathIdentity(parsed.repoPath) !== directPathIdentity(merged.repoPath)) return; // a foreign occupant's record
  // Only the merged record can hold the FRESH raise's token: a file carrying it IS (a copy of) the merged
  // record, never a stale absorbed one.
  if ((Array.isArray(parsed.tokens) && parsed.tokens.includes(freshToken)) || parsed.token === freshToken) return;
  if (!markedFinalFullyCoveredByClear(full, merged.tokens)) return;
  const result = sweepOwnLatchFileUnlessOwnedElsewhere(filename);
  if (result.unlinkFailed) {
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] could not unlink ${merged.repoPath}'s absorbed pending latch ${filename} — a reboot may re-read it as a second, overlapping record.`);
  }
}

/**
 * Merge a FRESH `token` into the pending entry/entries at `indices` — all already matched, by the caller,
 * against the SAME still-unresolvable `repoPath` — WITHOUT arming anything. Unlike {@link
 * consumeMatchedPendingsIntoArmedEntry}, this never touches `activeQuarantines` and never derives a write
 * target from a canonical key: the caller's own `repoPath` cannot currently be verified, so there is no
 * key safe to arm or write under.
 *
 * @decision d4b25feb — never route a still-unresolvable repoPath's own second raise through
 * `consumeMatchedPendingsIntoArmedEntry` (it arms at a canonical key) — merge in place, here, instead.
 *
 * Built by hand, never via {@link unionQuarantineEntries} (its binary older/newer arbitration and
 * `explicitResolvedKeyRule` plumbing don't fit this function's own N-ary matched set) — `armedKeys`
 * itself is carried forward via the SAME shared {@link unionArmedKeys} helper {@link divertRaiseEntry}
 * uses, never hand-rolled a second time.
 * Keeps (and durably rewrites) the EARLIEST-`enteredAt` matched entry's own `sourceFile` — mirrors
 * `enterMergeQuarantine`'s own "existing" branch's "longest-outstanding raise wins the identity" rule —
 * folding every OTHER matched entry's own `sourceFile` into `orphanLatchFiles`. More than one match IS a
 * real shape (64283e06: a boot-diverted twin plus an independent same-identity pending). Once the merged
 * record is durably written, each absorbed file is unlinked via {@link sweepAbsorbedPendingFile} unless a
 * surviving entry owns it (e.g. the twin's own armed-key latch, which stays as a stale subset that fails
 * closed and re-unions at the next boot) or its content cannot be proven covered.
 *
 * @decision 64283e06 — a matched entry can be an 883e29bc boot-diverted TWIN (same reference ALSO armed
 * in `activeQuarantines`) — never rewrite only the pending side; route each through {@link
 * replaceEntryEverywhere} onto `merged`, or the active side goes stale.
 *
 * @decision 3d27c045 — `merged` must ALSO carry that twin's own `armedKeys` forward (via {@link
 * unionArmedKeys}), not just get re-pointed to by `replaceEntryEverywhere` — see the decision record for
 * the post-reboot re-block this fixes.
 *
 * @decision 59e758e5 — on a write failure, falls back to {@link attemptDivertSafetyTmpFallback} like
 * {@link divertRaiseEntry}'s own double-fault branch. Do not drop this fallback: without it, `merged`'s
 * token is enforced in-process only and is silently LOST on the next reboot.
 */
function mergeTokenIntoPendingEntries(indices: number[], token: string): string {
  const matched = indices.map((i) => pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine);
  for (const i of [...indices].sort((a, b) => b - a)) pendingUnresolvedQuarantines.splice(i, 1); // descending so earlier indices stay valid
  const base = matched.reduce((a, b) => (a.entry.enteredAt <= b.entry.enteredAt ? a : b));
  const others = matched.filter((p) => p !== base);
  // @decision 702b4241 (round 7) — same filter as divertRaiseEntry's own identical union (and
  // reconcileMarkedBasenameBeforeWrite's reingest branch, round 4): a matched pending entry here can be a
  // boot-time UNREADABLE placeholder, whose bare synthetic token must never ride into a durable union.
  const tokens = [...new Set([...matched.flatMap((p) => p.entry.tokens).filter((t) => !unreadablePlaceholderTokens.has(t)), token])];
  const orphanLatchFiles = [...new Set([
    ...(base.entry.orphanLatchFiles ?? []),
    ...others.flatMap((p) => p.entry.orphanLatchFiles ?? []),
    ...others.map((p) => p.sourceFile).filter((f) => f !== base.sourceFile),
  ])];
  // @decision 82032b5c — carry `contributorRepoPaths` forward from every matched entry (all matched
  // entries share ONE identity here, by construction — see this function's own doc — so there is never
  // a new contributor to originate, only ones already recorded elsewhere to preserve).
  const contributorRepoPaths = [...new Set(matched.flatMap((p) => p.entry.contributorRepoPaths ?? []))];
  // @decision 3b1944b6 (Round 4) — same cross-matched union as contributorRepoPaths above, for its own
  // sticky history field.
  const reducedContributorRepoPaths = [...new Set(matched.flatMap((p) => p.entry.reducedContributorRepoPaths ?? []))];
  // @decision db0a9db0 — same cross-matched OR as contributorRepoPaths above: the bare `...base.entry`
  // spread below only carries BASE's own value — a non-base matched entry's own flag would be silently
  // dropped without this, the exact drop class 82032b5c's own field already guards against.
  const provenanceUnknown = matched.some((p) => p.entry.provenanceUnknown) ? true : undefined;
  // @decision db0a9db0 (round 2) — same cross-matched OR for the precision-guard field.
  const provenanceTracked = matched.some((p) => p.entry.provenanceTracked) ? true : undefined;
  // @decision 00fd29d7 — union EVERY informative resolvedKey/resolvedKeys across all
  // matched entries, never spread only `base.entry`'s own (the SAME fail-open d524d1c4 fixed in
  // divertRaiseEntry) — see the shared helper's own doc.
  const { resolvedKey, resolvedKeys } = unionInformativeResolvedKeys(matched.map((p) => p.entry), `mergeTokenIntoPendingEntries(${base.entry.repoPath})`);
  // @decision 3d27c045 — union EVERY matched entry's own `armedKeys` too, never spread only `base.entry`'s
  // own (the SAME fail-open d524d1c4/00fd29d7 fixed for resolvedKey/resolvedKeys) — see the shared
  // helper's own doc.
  const armedKeys = unionArmedKeys(matched.map((p) => p.entry));
  // @decision 6de79dc0 (CR round 2, CRITICAL-1) — same reason as divertRaiseEntry's own identical fix:
  // union across EVERY matched entry, never `base.entry` alone.
  const genuineContributorKeys = unionGenuineContributorKeysAbsorbing(matched.map((p) => p.entry));
  const merged: MergeQuarantineEntry = {
    ...base.entry, tokens, orphanLatchFiles: orphanLatchFiles.length > 0 ? orphanLatchFiles : undefined,
    contributorRepoPaths: contributorRepoPaths.length > 0 ? contributorRepoPaths : undefined,
    reducedContributorRepoPaths: reducedContributorRepoPaths.length > 0 ? reducedContributorRepoPaths : undefined,
    genuineContributorKeys,
    provenanceUnknown, provenanceTracked,
    resolvedKey, resolvedKeys, armedKeys,
  };
  for (const m of matched) replaceEntryEverywhere(activeQuarantines, m.entry, merged);
  // @decision 0dc514dc — a DIFFERENT surviving pending entry can structurally depend on this EXACT
  // sourceFile (882d6cff's shared-corrupt-latch shape); content can't discriminate (a placeholder's
  // tokens never appear on disk), so this reuses the clear path's own structural check instead.
  if (survivingSharedClaimRepoPaths(base.sourceFile).length > 0) {
    divertRaiseEntry(merged);
    return token;
  }
  // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to, never
  // `base.sourceFile` unconditionally: a marked basename redirects to a fresh record instead.
  // @decision 2dd97aaa (Follow-up 535fd69d) — `merged` unions `matched` plus the new `token`; it never drops a token, so
  // `droppedTokens` is empty.
  const written = writePendingDivertFile(base.sourceFile, merged, new Set());
  if (written.ok) {
    if (written.entry !== merged) replaceEntryEverywhere(activeQuarantines, merged, written.entry);
    pendingUnresolvedQuarantines.push({ entry: written.entry, sourceFile: written.filename });
    // @decision 5fa6069e — `written` now durably carries EVERY matched entry's tokens, so an absorbed
    // `others` file is a stale, overlapping second record a reboot would re-read as its own object. Unlink
    // it, but only when ownership AND content allow; a kept file fails closed and converges at reboot.
    // win32 filenames are case-insensitive: a case-variant of the merged record's own file is that file.
    const sameFile = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    for (const o of others) {
      if (sameFile(o.sourceFile, written.filename) || sameFile(o.sourceFile, base.sourceFile)) continue;
      sweepAbsorbedPendingFile(o.sourceFile, written.entry, token);
    }
  } else {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] canonical repo ${merged.repoPath} is quarantined IN THIS PROCESS ONLY right now (merged into its own still-unresolvable pending latch) — the durable pending-divert latch ALSO failed to re-write; investigate immediately.`);
    // @decision 59e758e5 — same double-fault fallback as {@link divertRaiseEntry}'s own: without it,
    // `merged`'s token is enforced in-process only and is silently LOST on the next reboot.
    const safetyTmpBasename = attemptDivertSafetyTmpFallback(merged);
    if (safetyTmpBasename) {
      const secured: MergeQuarantineEntry = {
        ...merged,
        orphanLatchFiles: [...new Set([...(merged.orphanLatchFiles ?? []), safetyTmpBasename, base.sourceFile])],
      };
      replaceEntryEverywhere(activeQuarantines, merged, secured);
      pendingUnresolvedQuarantines.push({ entry: secured, sourceFile: safetyTmpBasename });
      // base.sourceFile's own bytes are now stale (never rewritten, since this write failed) and fully
      // superseded by the safety-tmp; sweep it so it never survives as an untracked orphan a later boot
      // could independently re-arm from.
      sweepOwnLatchFileUnlessOwnedElsewhere(base.sourceFile);
      // @decision 59e758e5 (B1) — the fallback above just secured `merged` at the safety-tmp. The
      // stranded tmp can hold MORE than that (writePendingDivertFile's keptUnreadable branch may union
      // `final`'s on-disk content in) — safe to unlink anyway, since untouched `final` still carries it.
      if (written.strandedTmp) unlinkStrandedTmpBestEffort(written.strandedTmp);
    } else {
      // Triple fault (card 59e758e5, B1) — keep BOTH the pre-existing record AND the stranded tmp: the
      // tmp is the ONLY copy holding the new token, so unlinking it here would durably lose it. A later
      // boot's own tmp-recovery pass arms it as a fail-closed duplicate instead — the accepted shape
      // this call had before 0a9fc7fc.
      // @decision 8d80b736 — ALSO track the stranded tmp in `orphanLatchFiles`, or an in-process clear
      // only narrows/sweeps `base.sourceFile`, leaving the untracked tmp to resurrect the just-cleared
      // token at the next boot. See the decision record.
      // @decision 8d80b736 (Round 2) — re-point `merged` to `kept` everywhere, mirroring the double-fault
      // `secured` branch's own call, or a dual-tracked twin splits into two same-identity objects.
      const kept: MergeQuarantineEntry = written.strandedTmp
        ? { ...merged, orphanLatchFiles: [...new Set([...(merged.orphanLatchFiles ?? []), path.basename(written.strandedTmp)])] }
        : merged;
      replaceEntryEverywhere(activeQuarantines, merged, kept);
      pendingUnresolvedQuarantines.push({ entry: kept, sourceFile: base.sourceFile });
    }
  }
  return token;
}

/**
 * Decides whether a RAISE's own write to `final` (`key`'s physical file, with the degraded-occupant guard
 * skipped per `e1cb7d33`) may proceed as-is or must be DIVERTED away from `final` entirely — NEVER
 * decides to carry forward on-disk tokens itself; that union is {@link reconcileMarkedBasenameBeforeWrite}'s
 * own job, run uniformly for every writer (raise or not) right at `writeMergeQuarantineLatch`'s own
 * chokepoint, so there is exactly one place that logic lives. `protectOk` is the return of whichever
 * protect call ({@link protectDegradedOccupantBeforeDelete} / {@link protectUnincorporatedOccupantBeforeDelete})
 * the caller already ran against `final` for `ownRepoPath` — this function never re-runs that call, only
 * reacts to its result and, when needed, re-reads `final` directly. `ownTokens` are the tokens the write
 * already carries forward (the existing-branch caller's own pre-token-overlap entry, or a brand-new
 * raise's own single fresh token) — used ONLY for the same "already incorporated" exemption
 * {@link unincorporatedOccupantRepoPathAt} itself already grants, so this never re-flags as foreign
 * content `entry`'s own protect call already correctly cleared via token overlap.
 *
 * @decision e0192ffb — re-derives that exemption rather than widening it; a different identity already
 * covered by token overlap is not foreign content to protect.
 *
 * `protectOk === false` (or `final`'s basename is marked {@link keptUnreadableLatchFiles}, which can be
 * STALE for OUR OWN identity — see below): this function re-reads `final` itself, directly, to decide
 * rather than trusting either boolean blindly. `ENOENT`/`EISDIR` ⇒ unchanged (proceed) — `final` is
 * either genuinely absent or a DIRECTORY, which can never hold valid latch content in this module (see
 * {@link reconcileMarkedBasenameBeforeWrite}'s own doc for why that carve-out is safe), so there is
 * nothing real to lose. Any OTHER read error (EACCES/EPERM/EMFILE/...) means a REAL file exists that
 * cannot be read right now — divert, never overwrite blind. A SUCCESSFUL read: same identity, or a
 * different identity already covered by token overlap (the existing-branch's own exemption, re-derived)
 * ⇒ proceed (the chokepoint still runs its own union for the same-identity case); a different,
 * still-unresolvable identity ⇒ durably protect it before this raise's own write proceeds, diverting
 * only if THAT protect call also fails; corrupt or a different-but-resolvable identity ⇒ proceed
 * (nothing to protect — today's existing, deliberately-unprotected case).
 *
 * @decision 8db913e2 — see the decision record.
 */
function resolveRaiseOverwrite(final: string, ownRepoPath: string, ownTokens: string[], protectOk: boolean, liftedKeys: ReadonlySet<string> = new Set()): boolean {
  if (protectOk && !keptUnreadableLatchFiles.has(path.basename(final))) return false; // proceed (not divert)
  let raw: string;
  try {
    raw = fs.readFileSync(final, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") return false; // nothing real there — proceed
    return true; // a real file exists but is still unreadable — divert, never overwrite blind
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; } // corrupt — nothing usable, proceed
  if (!isReadableLatchRecord(parsed)) return false; // e.g. the bare literal `null` — nothing usable, proceed
  if (typeof parsed.repoPath !== "string") return false;
  if (directPathIdentity(parsed.repoPath) === directPathIdentity(ownRepoPath)) return false; // same identity — proceed; the chokepoint unions on-disk tokens forward
  if (isRepoPathCurrentlyResolvable(parsed.repoPath)) {
    // @decision sha:a854f455 (0dc514dc, Round 2) — "resolvable ⇒ safe" is false on a double fault (this raise's own
    // protect-copy just failed to write); gated on `!protectOk` so a transient-duplicate copy never
    // reaches it. Reuses `parsed` — never a second read.
    if (protectOk) return false;
    const { surviving } = readSurvivingOnDiskTokens(parsed, parsed.repoPath);
    if (survivingTokenHolderRepoPaths(surviving, directPathIdentity(ownRepoPath)).length === 0) return false;
    return true; // still held elsewhere — divert, never overwrite blind
  }
  // @decision 25f6a7dc — route through the SHARED reader, never a re-derived inline parser: see
  // `unincorporatedOccupantRepoPathAt`'s own matching fix for why skipping its empty-array fallback here
  // wrongly treats an already-incorporated legacy token as foreign. See the decision record.
  const { raw: onDiskTokens } = readSurvivingOnDiskTokens(parsed, parsed.repoPath);
  // Already incorporated via token overlap — see this function's own doc comment above.
  if (onDiskTokens.length > 0 && onDiskTokens.some((t) => ownTokens.includes(t))) return false;
  // A different, still-unresolvable identity physically occupies `final` right now (confirmed by THIS
  // fresh read) — protect it durably before letting this raise's own write proceed; divert ONLY if that
  // protective copy itself fails.
  return !protectOccupantContentBeforeDelete(final, parsed.repoPath, ownRepoPath, liftedKeys).ok;
}

/**
 * Fallback for a DOUBLE FAULT shared by {@link divertRaiseEntry} and {@link mergeTokenIntoPendingEntries}
 * (card 59e758e5): the caller's own pending-divert write ALSO failed (e.g. ENOSPC), so `entry` is
 * enforced in THIS PROCESS ONLY and would otherwise be silently lost on the next reboot. {@link
 * writeSafetyTmpResidueAtHash}'s own output IS already recovered at boot
 * (`reenterMergeQuarantinesAtBoot`'s dedicated safety-tmp recovery pass, which recomputes
 * `canonicalRepoLockKey(entry.repoPath)` itself rather than trusting the hash embedded in the filename —
 * so the hash passed here need not be "correct" for ANY given degraded/collided shape, only distinct from
 * an unrelated final) — so a best-effort safety-tmp write here closes the reboot-survival gap the pending
 * write's own failure opened, without inventing any new boot-recovery machinery.
 *
 * Returns the tmp's own basename on success — the CALLER must re-point its own pending record's
 * `sourceFile` at it, and fold it into that entry's own `orphanLatchFiles` via `replaceEntryEverywhere`,
 * mirroring Phase 0's established pattern (`ef651188`, round 2, ~L4163) — this function only writes the
 * bytes (with `selfReference: true`, which bakes the self-reference into THOSE bytes alone), it never
 * touches the in-memory `pendingUnresolvedQuarantines`/`activeQuarantines` structures itself. Returns
 * `false` on failure (logs loudly either way).
 *
 * @decision dd34da46 (Item 3) — never throws. See the decision record's Round 2 note
 * for the BLOCKER this signature closes: a round-1 version wrote the tmp but never re-pointed the
 * pending record at it, leaving the write durably orphaned and the token lost on the next reboot anyway.
 */
function attemptDivertSafetyTmpFallback(entry: MergeQuarantineEntry): string | false {
  const safetyTmp = writeSafetyTmpResidueAtHash(quarantineHashFor(entry.repoPath), entry, true);
  if (safetyTmp) {
    const basename = path.basename(safetyTmp);
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] canonical repo ${entry.repoPath} is quarantined IN THIS PROCESS ONLY right now (diverted raise, its own pending-divert latch ALSO failed to write) — a SAFETY-TMP residue (${basename}) was written instead and WILL be recovered at the next boot (reenterMergeQuarantinesAtBoot's own safety-tmp recovery pass); investigate the pending-divert write failure anyway.`);
    return basename;
  }
  // eslint-disable-next-line no-console
  console.error(`[merge-quarantine] canonical repo ${entry.repoPath} is quarantined IN THIS PROCESS ONLY right now (diverted raise, its own pending-divert latch ALSO failed to write) — the SAFETY-TMP fallback ALSO failed to write (see the error just above) — this quarantine will NOT survive a restart; investigate (disk full? permissions on ${MERGE_QUARANTINE_DIR}?) immediately.`);
  return false;
}

/**
 * Reads a pending-divert FILENAME's own CURRENT on-disk content, right now, and reconstructs a
 * {@link MergeQuarantineEntry} from it using the SAME explicit field whitelist this module already trusts
 * at every copy-aside/union site (`82032b5c`/`db0a9db0`) — never more of the parsed JSON than that.
 * Shared by both the primary-filename check and the existing-collision-file scan in
 * {@link reconcilePendingDivertTarget} below, so the two never drift on what counts as "readable,
 * trustworthy content" at this deterministic path shape.
 *
 * Returns `"enoent"` (nothing real there) or `"unsafe"` (a directory, a genuinely unreadable file right
 * now, corrupt JSON, a non-object/`null` parse, or no `repoPath` string — none of these can be proven
 * safe to trust) — the caller decides what either means for ITS OWN write; this function never does.
 *
 * @decision 6451a749
 */
function readPendingDivertFileAt(filePath: string): { state: "enoent" } | { state: "unsafe" } | { state: "entry"; entry: MergeQuarantineEntry } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "enoent" };
    return { state: "unsafe" }; // EISDIR, or any other unreadable-file code
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unsafe" }; // corrupt
  }
  if (!isReadableLatchRecord(parsed) || typeof parsed.repoPath !== "string") return { state: "unsafe" };
  const { surviving } = readSurvivingOnDiskTokens(parsed, parsed.repoPath);
  const entry: MergeQuarantineEntry = {
    repoPath: parsed.repoPath,
    branch: typeof parsed.branch === "string" ? parsed.branch : "",
    reason: typeof parsed.reason === "string" ? parsed.reason : "",
    opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
    enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
    tokens: surviving,
    // @decision 82032b5c / db0a9db0 — same explicit field carry-forward every other reader of a parsed
    // latch record in this module already does; never trust more of `parsed` than this whitelist.
    orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
      ? parsed.orphanLatchFiles : undefined,
    contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.contributorRepoPaths : undefined,
    // @decision 3b1944b6 (Round 4) — same carry-forward, same reason, for its own sticky history field.
    reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
      ? parsed.reducedContributorRepoPaths : undefined,
    provenanceUnknown: parsed.provenanceUnknown === true ? true : undefined,
    provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
    // @decision 4b06875f (Round 2) — this reader used to drop `resolvedKey`
    // entirely, so a union against it always saw it as absent regardless of the file's real content.
    resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
    resolvedKeys: parseResolvedKeysField(parsed),
    // @decision 3be11be4 (Round 3) — same carry-forward, same reason, for `identityAtRaise`.
    identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
    // @decision 6de79dc0 — same carry-forward, same reason, for `genuineContributorKeys`.
    genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
      ? parsed.genuineContributorKeys : undefined,
    // @decision c02784b5 — a union against this on-disk copy spreads its fields, so a dropped flag here
    // wipes it from the written record even when the incoming entry carries it.
    placeholder: isPlaceholderEntryShape(parsed) ? true : undefined,
  };
  return { state: "entry", entry };
}

/**
 * Unions an on-disk pending-divert occupant's own parsed record into a fresh `entry` targeting the SAME
 * identity — via {@link unionQuarantineEntries} itself (never a hand-rolled re-implementation), so tokens
 * AND `orphanLatchFiles`/`contributorRepoPaths`/`provenanceUnknown`/`provenanceTracked` all carry forward
 * together, exactly as {@link protectOccupantContentBeforeDelete}'s own PRE-EXISTING in-memory-match union
 * already did before this card — never silently narrowed to a token-only union.
 *
 * `unionQuarantineEntries` always stamps `armedKeys` as an array (never `undefined`) — normalized back to
 * `undefined` when empty here, mirroring {@link divertRaiseEntry}'s own "never a cosmetic `armedKeys: []`
 * on a record with nothing to carry there" rule; a pending-only record is never armed anywhere.
 *
 * @decision 6451a749
 *
 * @decision 6b327712 — `options.retainConflictingKeysInResolvedKeys` defaults OFF (every pre-existing
 * caller stays byte-identical) and is threaded straight through to {@link unionQuarantineEntries}'s own
 * option of the same name — see that function's own doc for what it changes and why.
 */
function unionIntoOnDiskPendingEntry(onDisk: MergeQuarantineEntry, entry: MergeQuarantineEntry, options?: { retainConflictingKeysInResolvedKeys?: boolean }): MergeQuarantineEntry {
  const merged = unionQuarantineEntries(onDisk, entry, { explicitResolvedKeyRule: true, retainConflictingKeysInResolvedKeys: options?.retainConflictingKeysInResolvedKeys });
  return merged.armedKeys && merged.armedKeys.length > 0 ? merged : { ...merged, armedKeys: undefined };
}

/**
 * Scans {@link MERGE_QUARANTINE_DIR} for an EXISTING `-collision-` file already minted for `repoPath`'s
 * own identity — the deterministic `pending-<24hex>` prefix {@link pendingDivertFilenameFor} derives,
 * shared by every collision file {@link pendingDivertCollisionFilenameFor} ever mints for that SAME
 * identity — and returns the first one that is both readable and genuinely the same identity. Without
 * this, a repeated collision against the same foreign primary occupant would mint an unbounded number of
 * fresh collision files for one identity instead of converging on one growing record. Never matches a
 * crash-left tmp residue ({@link PENDING_DIVERT_COLLISION_TMP_RE}'s own shape — a torn write, never a
 * live record) and never touches one that is unreadable or genuinely foreign — those are left
 * byte-untouched, exactly like the primary-slot rule.
 *
 * @decision 6451a749
 */
function findExistingSameIdentityCollisionFile(repoPath: string): { filename: string; entry: MergeQuarantineEntry } | undefined {
  const prefix = pendingDivertFilenameFor(repoPath).slice(0, -".json".length); // "pending-<24hex>"
  const collisionRe = new RegExp(`^${prefix}-collision-[0-9a-f]{8}\\.json$`);
  let names: string[];
  try {
    names = fs.readdirSync(MERGE_QUARANTINE_DIR);
  } catch {
    return undefined;
  }
  for (const name of names.filter((n) => collisionRe.test(n)).sort()) {
    const read = readPendingDivertFileAt(path.join(MERGE_QUARANTINE_DIR, name));
    if (read.state === "entry" && directPathIdentity(read.entry.repoPath) === directPathIdentity(repoPath)) {
      return { filename: name, entry: read.entry };
    }
  }
  return undefined;
}

/**
 * Reconciles ANY writer's own write target against whatever CURRENTLY occupies
 * {@link pendingDivertFilenameFor}'s own deterministic path for `entry`'s own identity, right before that
 * write happens — a blind overwrite here could destroy another live record's own latch with zero
 * in-memory signal. Shared by {@link mintPendingDivert} (a fresh mint) AND
 * {@link protectOccupantContentBeforeDelete} (copying a degraded/foreign occupant's content aside before
 * an unconditional unlink) — ONE occupant-aware chokepoint, never a second, independently-maintained copy.
 *
 * ENOENT -> nothing real there, write `entry` unchanged at the primary filename. The SAME identity already
 * occupies the PRIMARY filename -> union `entry` into it via {@link unionIntoOnDiskPendingEntry} (tokens
 * AND orphanLatchFiles/contributorRepoPaths/provenanceUnknown/provenanceTracked — never tokens alone),
 * still at the primary filename. A DIFFERENT identity, or an unreadable/corrupt/EISDIR/no-repoPath file at
 * the primary -> never overwrite it AND never move it (relocating it could break whatever else still
 * references its own path) -- look for an EXISTING `-collision-` file already minted for THIS SAME
 * identity ({@link findExistingSameIdentityCollisionFile}) and union into it if one qualifies, so repeated
 * collisions against the same primary occupant converge on one record instead of proliferating; mint a
 * brand-new {@link pendingDivertCollisionFilenameFor} filename only when none does.
 *
 * @decision 8a79dd31 — the primary-vs-collision divert rule itself.
 * @decision 6451a749 — generalized to a second caller that used to trust only an
 * in-memory lookup, and widened to union into an existing collision file rather than minting fresh ones.
 */
function reconcilePendingDivertTarget(entry: MergeQuarantineEntry): { filename: string; toWrite: MergeQuarantineEntry } {
  const primary = pendingDivertFilenameFor(entry.repoPath);
  const primaryRead = readPendingDivertFileAt(path.join(MERGE_QUARANTINE_DIR, primary));
  if (primaryRead.state === "enoent") return { filename: primary, toWrite: entry };
  if (primaryRead.state === "entry" && directPathIdentity(primaryRead.entry.repoPath) === directPathIdentity(entry.repoPath)) {
    return { filename: primary, toWrite: unionIntoOnDiskPendingEntry(primaryRead.entry, entry) };
  }
  // Primary is occupied by something we must never touch (a different identity, or unreadable/corrupt/
  // EISDIR/no-repoPath content) -- find-or-mint a collision record instead.
  const existing = findExistingSameIdentityCollisionFile(entry.repoPath);
  if (existing) {
    return { filename: existing.filename, toWrite: unionIntoOnDiskPendingEntry(existing.entry, entry) };
  }
  return { filename: pendingDivertCollisionFilenameFor(entry.repoPath), toWrite: entry };
}

/**
 * Mint a fresh pending-divert record for `entry` at its own deterministic filename — shared by
 * {@link divertRaiseEntry}'s own `indices.length === 0` branch and `enterMergeQuarantine`'s own direct
 * unresolvable brand-new-divert branch. ONE chokepoint, never two independently-maintained copies.
 *
 * @decision 8a79dd31 — this consolidation also gives `enterMergeQuarantine`'s own call site the
 * double-fault safety-tmp fallback below, which its own prior inline copy never had.
 *
 * @decision 8a79dd31 — reconciles against the primary filename's current occupant, via
 * {@link reconcilePendingDivertTarget}, before ever writing — see that function's own doc.
 *
 * @decision dd34da46 (Item 3) — on a double fault (the chosen write ALSO fails), falls
 * back to a safety-tmp residue via {@link attemptDivertSafetyTmpFallback} rather than losing the entry
 * outright across a reboot.
 */
function mintPendingDivert(entry: MergeQuarantineEntry): void {
  const { filename, toWrite } = reconcilePendingDivertTarget(entry);
  // Keep the caller's own in-memory placement (if any — e.g. enterMergeQuarantine's `existing` branch
  // already placed `entry` into `activeQuarantines` before calling this) in sync with the reconciled
  // object that is about to become the durable bytes.
  if (toWrite !== entry) replaceEntryEverywhere(activeQuarantines, entry, toWrite);
  // @decision 702b4241 (round 4) — use whatever `writePendingDivertFile` ACTUALLY wrote to, never
  // `filename` unconditionally: `filename` can itself be marked `keptUnreadableLatchFiles` (see the
  // decision record's "Round 4" section for why this reaches a `pending-` name too).
  // @decision 2dd97aaa (Follow-up 535fd69d) — `toWrite` is `reconcilePendingDivertTarget`'s own mint/union result; it never
  // drops a token, so `droppedTokens` is empty.
  const written = writePendingDivertFile(filename, toWrite, new Set());
  if (written.ok) {
    if (written.entry !== toWrite) replaceEntryEverywhere(activeQuarantines, toWrite, written.entry);
    pendingUnresolvedQuarantines.push({ entry: written.entry, sourceFile: written.filename });
    return;
  }
  // eslint-disable-next-line no-console
  console.error(`[merge-quarantine] canonical repo ${toWrite.repoPath} is quarantined IN THIS PROCESS ONLY right now (diverted to a fresh pending-divert record) — the durable pending-divert latch failed to write; investigate (disk full? permissions on ${MERGE_QUARANTINE_DIR}?) immediately.`);
  // @decision dd34da46 (Item 3) — the double fault: a safety-tmp residue is a
  // recoverable fallback, but ONLY once this process's own pending record is re-pointed at it — never
  // left pointing at `filename`, the file that was never actually written.
  const safetyTmpBasename = attemptDivertSafetyTmpFallback(toWrite);
  if (safetyTmpBasename) {
    const secured: MergeQuarantineEntry = { ...toWrite, orphanLatchFiles: [...new Set([...(toWrite.orphanLatchFiles ?? []), safetyTmpBasename])] };
    replaceEntryEverywhere(activeQuarantines, toWrite, secured);
    pendingUnresolvedQuarantines.push({ entry: secured, sourceFile: safetyTmpBasename });
    // @decision 59e758e5 (B1) — the fallback above just secured `toWrite` at the safety-tmp. The
    // stranded tmp can hold MORE than that (writePendingDivertFile's keptUnreadable branch may union
    // `final`'s on-disk content in) — safe to unlink anyway, since untouched `final` still carries it.
    if (written.strandedTmp) unlinkStrandedTmpBestEffort(written.strandedTmp);
  } else {
    // Triple fault (card 59e758e5, B1) — keep the stranded tmp: it is the ONLY durable copy of
    // `toWrite` anywhere, so unlinking it here would durably lose the raise entirely. A later boot's
    // own tmp-recovery pass arms it as a fail-closed duplicate instead — the accepted shape this call
    // had before 0a9fc7fc.
    // @decision 8d80b736 — ALSO track the stranded tmp in `orphanLatchFiles`, or an in-process clear
    // only narrows/sweeps `filename` (never actually written), leaving the untracked tmp to resurrect
    // the just-cleared token at the next boot. See the decision record.
    // @decision 8d80b736 (Round 2) — re-point `toWrite` to `kept` everywhere, mirroring the double-fault
    // `secured` branch's own call, or a dual-tracked twin splits into two same-identity objects.
    const kept: MergeQuarantineEntry = written.strandedTmp
      ? { ...toWrite, orphanLatchFiles: [...new Set([...(toWrite.orphanLatchFiles ?? []), path.basename(written.strandedTmp)])] }
      : toWrite;
    replaceEntryEverywhere(activeQuarantines, toWrite, kept);
    pendingUnresolvedQuarantines.push({ entry: kept, sourceFile: filename });
  }
}

/**
 * Divert a VERIFIED raise's own write away from `final` — the raise still durably persists (`e1cb7d33`),
 * just not at its own canonical key's physical file right now. Unions `entry` into EVERY pending record
 * already sharing its own identity by {@link directPathIdentity} (never just the first match), durably
 * rewriting the earliest-`enteredAt` one's own `sourceFile` in place and folding every OTHER matched
 * record's own `sourceFile` into `orphanLatchFiles`; mints a brand-new `pending-<24hex>.json` record
 * (mirroring `enterMergeQuarantine`'s own `!verified` brand-new-divert branch) only when no such record
 * exists yet. Never touches `final` itself — whatever is physically there stays exactly as it was.
 *
 * Built by hand, never via {@link unionQuarantineEntries} — that helper always stamps `armedKeys` as an
 * array (never `undefined`), which would leave a cosmetic-but-needless `armedKeys: []` on a record with
 * nothing to carry there; `armedKeys` itself is still unioned, via the shared {@link unionArmedKeys}
 * helper {@link mergeTokenIntoPendingEntries} also uses, which already normalizes an empty union back to
 * `undefined`.
 *
 * @decision sha:e5cb5b80 (round 2, nitpick 4) — mirrors `188b145f`'s own "collect every identity-matching
 * index, never just the first" rule.
 */
function divertRaiseEntry(entry: MergeQuarantineEntry): void {
  const identity = directPathIdentity(entry.repoPath);
  const indices = collectPendingIndices((p) => directPathIdentity(p.entry.repoPath) === identity);
  if (indices.length === 0) {
    mintPendingDivert(entry);
    return;
  }
  const matched = indices.map((i) => pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine);
  for (const i of [...indices].sort((a, b) => b - a)) pendingUnresolvedQuarantines.splice(i, 1); // descending so earlier indices stay valid
  const base = matched.reduce((a, b) => (a.entry.enteredAt <= b.entry.enteredAt ? a : b));
  const others = matched.filter((p) => p !== base);
  const all = [base.entry, ...others.map((p) => p.entry), entry];
  // @decision 702b4241 (round 7) — filter OUT every {@link unreadablePlaceholderTokens} member, same rule
  // as reconcileMarkedBasenameBeforeWrite's own reingest branch (round 4): a matched entry here can be a
  // boot-time UNREADABLE placeholder, and its bare synthetic token was never returned to a real caller.
  const tokens = [...new Set(all.flatMap((e) => e.tokens).filter((t) => !unreadablePlaceholderTokens.has(t)))];
  const orphanLatchFiles = [...new Set([
    ...all.flatMap((e) => e.orphanLatchFiles ?? []),
    ...others.map((p) => p.sourceFile).filter((f) => f !== base.sourceFile),
  ])];
  const contributorRepoPaths = [...new Set(all.flatMap((e) => e.contributorRepoPaths ?? []))];
  // @decision 3b1944b6 (Round 4) — same cross-entry union as contributorRepoPaths above, for its own
  // sticky history field.
  const reducedContributorRepoPaths = [...new Set(all.flatMap((e) => e.reducedContributorRepoPaths ?? []))];
  const provenanceUnknown = all.some((e) => e.provenanceUnknown) ? true : undefined;
  const provenanceTracked = all.some((e) => e.provenanceTracked) ? true : undefined;
  // @decision d524d1c4 — union EVERY informative resolvedKey/resolvedKeys across all of `all`, never
  // spread only `base.entry`'s own (a real post-reboot fail-open). Not `explicitResolvedKeyRule`, not
  // `excludeLiftedResolvedKey(s)` — see the decision record's own "Follow-up d524d1c4" for why neither applies here.
  const { resolvedKey, resolvedKeys } = unionInformativeResolvedKeys(all, `divertRaiseEntry(${base.entry.repoPath})`);
  // @decision 6de79dc0 (CR round 2, CRITICAL-1) — union across ALL of `all`, never `base.entry` alone (the
  // bare `...base.entry` spread below would otherwise silently take only the OLDEST matched twin's own
  // value) — via the shared absence-absorbing helper (CRITICAL-2's own rule).
  const genuineContributorKeys = unionGenuineContributorKeysAbsorbing(all);
  const merged: MergeQuarantineEntry = {
    ...base.entry, tokens,
    orphanLatchFiles: orphanLatchFiles.length > 0 ? orphanLatchFiles : undefined,
    armedKeys: unionArmedKeys(all),
    contributorRepoPaths: contributorRepoPaths.length > 0 ? contributorRepoPaths : undefined,
    reducedContributorRepoPaths: reducedContributorRepoPaths.length > 0 ? reducedContributorRepoPaths : undefined,
    genuineContributorKeys,
    provenanceUnknown, provenanceTracked,
    resolvedKey, resolvedKeys,
  };
  for (const m of matched) replaceEntryEverywhere(activeQuarantines, m.entry, merged);
  replaceEntryEverywhere(activeQuarantines, entry, merged);
  // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to, never
  // `base.sourceFile` unconditionally: `base.sourceFile` can BE the boot-time UNREADABLE placeholder's
  // own self-referenced final — the exact overwrite this round closes. See the decision record.
  // @decision 2dd97aaa (Follow-up 535fd69d) — `merged` unions `all` (every matched twin plus the raise's own `entry`); it
  // never drops a token, so `droppedTokens` is empty.
  const written = writePendingDivertFile(base.sourceFile, merged, new Set());
  if (written.ok) {
    if (written.entry !== merged) replaceEntryEverywhere(activeQuarantines, merged, written.entry);
    pendingUnresolvedQuarantines.push({ entry: written.entry, sourceFile: written.filename });
    return;
  }
  // eslint-disable-next-line no-console
  console.error(`[merge-quarantine] canonical repo ${entry.repoPath} is quarantined IN THIS PROCESS ONLY right now (diverted raise, merged into an existing pending record) — the durable pending-divert latch ALSO failed to re-write; investigate immediately.`);
  // @decision dd34da46 (Item 3) — same re-pointed fallback as the fresh-divert branch
  // above, using `merged` (never the raw `entry`); `replaceEntryEverywhere` also reaches an ALREADY-ARMED
  // twin (the existing-branch divert's own `baseEntry`), not just the pending side.
  const safetyTmpBasename = attemptDivertSafetyTmpFallback(merged);
  if (safetyTmpBasename) {
    const secured: MergeQuarantineEntry = {
      ...merged,
      orphanLatchFiles: [...new Set([...(merged.orphanLatchFiles ?? []), safetyTmpBasename, base.sourceFile])],
    };
    replaceEntryEverywhere(activeQuarantines, merged, secured);
    pendingUnresolvedQuarantines.push({ entry: secured, sourceFile: safetyTmpBasename });
    // @decision dd34da46 (Round 2) — `base.sourceFile`'s own bytes are now STALE
    // (never rewritten, since this write failed) and fully superseded by the safety-tmp; sweep it so it
    // never survives as an untracked orphan a later boot could independently re-arm from (the P3g repro).
    sweepOwnLatchFileUnlessOwnedElsewhere(base.sourceFile);
    // @decision 59e758e5 (B1) — the fallback above just secured `merged` at the safety-tmp. The
    // stranded tmp can hold MORE than that (writePendingDivertFile's keptUnreadable branch may union
    // `final`'s on-disk content in) — safe to unlink anyway, since untouched `final` still carries it.
    if (written.strandedTmp) unlinkStrandedTmpBestEffort(written.strandedTmp);
  } else {
    // Triple fault (card 59e758e5, B1) — keep BOTH the pre-existing record AND the stranded tmp: the
    // tmp is the ONLY copy holding the full merged union, so unlinking it here would durably lose
    // whatever token(s) it alone carries. A later boot's own tmp-recovery pass arms it as a fail-closed
    // duplicate instead — the accepted shape this call had before 0a9fc7fc.
    // @decision 8d80b736 — ALSO track the stranded tmp in `orphanLatchFiles`, or an in-process clear
    // only narrows/sweeps `base.sourceFile`, leaving the untracked tmp to resurrect the just-cleared
    // token at the next boot. See the decision record.
    // @decision 8d80b736 (Round 2) — re-point `merged` to `kept` everywhere, mirroring the double-fault
    // `secured` branch's own call, or a dual-tracked twin splits into two same-identity objects.
    const kept: MergeQuarantineEntry = written.strandedTmp
      ? { ...merged, orphanLatchFiles: [...new Set([...(merged.orphanLatchFiles ?? []), path.basename(written.strandedTmp)])] }
      : merged;
    replaceEntryEverywhere(activeQuarantines, merged, kept);
    pendingUnresolvedQuarantines.push({ entry: kept, sourceFile: base.sourceFile });
  }
}

/**
 * Raise (or ADD ANOTHER outstanding raise to) the quarantine for `repoPath` — the canonical repo, ALWAYS
 * (see this module's own header doc for why a batch caller must resolve its canonical repoPath first,
 * never pass its own scratch worktree path). Round 7 (M1): if the repo is ALREADY quarantined, this APPENDS
 * a fresh token to the existing entry's `tokens` SET rather than overwriting it — the original
 * branch/reason/opId/enteredAt are kept (they describe the LONGEST-outstanding, still-unresolved raise),
 * so a second, unrelated raise never erases the first raise's own identity.
 *
 * @decision 54054c01 — ALSO checks `pendingUnresolvedQuarantines` for a match before minting a brand-new
 * entry: a fresh raise on a repo with an old pending (key-unverifiable) latch must merge into it, never
 * mint an unrelated second entry that leaves the pending one's identity/tokens orphaned.
 *
 * @decision abccee85 (round 6) — that pending match is by {@link directPathIdentity}, never a freshly
 * recomputed `canonicalRepoLockKey` — see the decision record for the cross-identity merge bug this closes.
 *
 * Returns the fresh token — the caller MUST hold onto it and present it back to
 * {@link clearMergeQuarantineByToken} for its own in-process auto-clear; never guess or reconstruct one.
 *
 * @decision e1cb7d33 — every write here opts OUT of the degraded-occupant guard (mirrors `bootWriteLatch`):
 * a RAISE must persist, never silently fail open on reboot. See the decision record for the residual.
 *
 * @decision d4b25feb — `key` is only THIS repoPath's own identity when `verified`; a degraded, walked-up
 * `key` may belong to an unrelated entry — never append a raise into, or arm one at, an unverified `key`.
 */
export function enterMergeQuarantine(repoPath: string, branch: string, reason: string, opId?: string): string {
  const token = randomUUID();
  if (opId) raiseTokenOpIds.set(token, opId);
  const key = canonicalRepoLockKey(repoPath);
  const verified = isRepoPathCurrentlyResolvable(repoPath);
  const existing = verified ? activeQuarantines.get(key) : undefined;
  if (existing) {
    // @decision 82032b5c — record a genuinely DIFFERENT raiser's identity folded in here, so clear-by-id
    // can fail closed later instead of guessing (canonicalSiblingsFor alone never sees this absorb).
    const contributorRepoPaths = directPathIdentity(repoPath) !== directPathIdentity(existing.repoPath)
      ? [...new Set([...(existing.contributorRepoPaths ?? []), repoPath])]
      : existing.contributorRepoPaths;
    // `existing` may be armed under a SECOND key too (its own resolvedKey) — update every one of those
    // slots to this rebuilt object, not just `key` (round 2 finding 2).
    //
    // @decision 6be6c9ff — derive via {@link liveArmedKeys}, never `existing.armedKeys` alone — the SAME
    // re-pointed multi-key-twin gap this card closes on the clear side; see the decision record.
    const armedKeysForEntry = liveArmedKeys(key, existing);
    const finalForKey = quarantinePathForKey(key);
    // @decision 78fccd3f — `liftedKeys` is `ownedKeysIncluding`, NEVER the raw
    // `armedKeysForEntry` — the write loop below already re-gates each secondary key itself. See record.
    const liftedKeys: ReadonlySet<string> = new Set(ownedKeysIncluding(key, existing));
    // @decision e0192ffb — protect a foreign, unincorporated occupant's sole physical copy at `key`'s own
    // final before this branch's two writes (both skip the degraded-occupant guard for `key` itself); must
    // run before `siblingIndices` is collected below. See the decision record.
    //
    // @decision 8db913e2 — thread that protect call's own return into a divert decision; the actual
    // token carry-forward is {@link reconcileMarkedBasenameBeforeWrite}'s own job, called here (via
    // {@link foldInOnDiskTokensIfMarked}) so THIS process's own in-memory entry reflects it too, never
    // only `writeMergeQuarantineLatch`'s own chokepoint.
    const protectOk = protectUnincorporatedOccupantBeforeDelete(finalForKey, existing, undefined, liftedKeys).ok;
    const mustDivert = resolveRaiseOverwrite(finalForKey, existing.repoPath, existing.tokens, protectOk, liftedKeys);
    // @decision 6be6c9ff — stamp the live-derived `armedKeysForEntry` onto the rebuilt object itself (not
    // just used transiently for the write loop below), so a LATER reader of this same object (e.g.
    // `writeMergeQuarantineLatch`'s own resolvedKeys-retention formula) also sees the complete set.
    //
    // @decision 6de79dc0 — `key` is THIS raise's own tautologically-fresh claim (computed from `repoPath`
    // right above); if `existing` does not ALREADY, independently own `key` (`identityAtRaise !== key`),
    // record `key` as genuinely owned by this fold, never by `existing` — see the field's own doc.
    //
    // @decision 6de79dc0 (CR round 3, MINOR) — routed through the SAME shared helper every other site
    // uses, never a hand-rolled conditional (round 2's own version here narrowed `undefined` to `[key]`).
    const genuineContributorKeys = existing.identityAtRaise === key
      ? existing.genuineContributorKeys
      : unionGenuineContributorKeysAbsorbing([existing, { genuineContributorKeys: [key] }]);
    const baseEntry: MergeQuarantineEntry = { ...existing, tokens: [...existing.tokens, token], contributorRepoPaths, armedKeys: armedKeysForEntry, genuineContributorKeys };
    if (mustDivert) {
      replaceEntryEverywhere(activeQuarantines, existing, baseEntry);
      // @decision 8db913e2 — `final` could not be safely protected; divert this raise's own write
      // rather than overwriting it. The raise still persists (e1cb7d33).
      divertRaiseEntry(baseEntry);
      return token;
    }
    // @decision 2dd97aaa (Follow-up 58957b1e) — `baseEntry` only ever APPENDS the fresh token; a raise
    // never drops anything, so every drop set is empty.
    const folded = foldInOnDiskTokensIfMarked(finalForKey, baseEntry, NO_DROPS, activeQuarantines);
    if (folded === "unreadable") {
      // @decision 8db913e2 (round 3) — a transient failure discovered HERE (after resolveRaiseOverwrite's
      // own earlier read said "proceed") is the CR2 B2 shape — divert now rather than let the later write
      // overwrite blind; the raise still persists (e1cb7d33).
      replaceEntryEverywhere(activeQuarantines, existing, baseEntry);
      divertRaiseEntry(baseEntry);
      return token;
    }
    let entry = folded;
    // @decision 82032b5c (round 2 CR, CRITICAL) — route through replaceEntryEverywhere, never a bare
    // per-key `.set()`: `existing` can ALSO be a PENDING 883e29bc boot-diverted twin's own reference,
    // left stale (and later durably re-written FROM) by a bare `.set()` — see the decision record.
    replaceEntryEverywhere(activeQuarantines, existing, entry);
    // @decision 8a1bc2ef (round 2, Code Review) — only absorb into `entry` when IT is genuinely
    // key-verified, never when `existing` merely occupies `key` via PASS 1's degraded dual-arm fallback —
    // see the decision record for the nested-repo repro this guard closes.
    //
    // @decision 8a1bc2ef — absorb any SIBLING pending entry sharing this exact canonical key (card
    // 7673d096) before persisting — this branch otherwise never looks at pendingUnresolvedQuarantines at
    // all, see the decision record for the stranding-behind-the-already-armed-key repro this closes.
    const siblingIndices = isKeyVerifiedFor(entry.repoPath, key) ? collectCrossTierSiblingIndices(key, []) : [];
    if (siblingIndices.length > 0) {
      const { writeSucceeded } = consumeMatchedPendingsIntoArmedEntry(siblingIndices, key, entry, true);
      if (!writeSucceeded) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] canonical repo ${repoPath} is quarantined IN THIS PROCESS ONLY right now (absorbed ${siblingIndices.length} sibling pending latch(es)) — the durable latch failed to write; a later boot can still recover it from the sibling(s)' own still-present source file(s).`);
      }
      return token;
    }
    // @decision 92c645cc — safe to sweep: `entry.tokens` is `[...existing.tokens, token]`, a visible
    // superset of whatever `existing` (this process's own authoritative record for this key) already
    // held, so no older tmp for this key can carry a token this write doesn't already carry forward.
    //
    // @decision 82032b5c — write to EVERY key in `armedKeysForEntry`, never `targetKey=undefined` (which
    // recomputed a FRESH, possibly-degraded `canonicalRepoLockKey(entry.repoPath)` instead of the key(s)
    // actually in `armedKeys`).
    //
    // @decision 82032b5c (round 2 CR, MAJOR) — skip the guard (e1cb7d33: a raise must persist) ONLY for
    // `key` itself, the raise's own freshly-VERIFIED key. A secondary armed key's CURRENT physical file
    // may belong to a wholly different, unresolvable identity — see the decision record.
    //
    // @decision 82032b5c (round 3 CR, MINOR A) — ALSO gate each secondary key on `entryStillOwnsKey`
    // first — the SAME predicate the clear loop uses — skipping a stale, no-longer-owned member outright
    // as belt-and-suspenders on top of the disk-based degraded-occupant guard below.
    let primaryWriteSucceeded = true;
    for (const k of armedKeysForEntry) {
      const isPrimaryKey = k === key;
      if (!isPrimaryKey && !entryStillOwnsKey(k, entry)) continue;
      // @decision 8db913e2 (round 3) — `reconciledAlready: isPrimaryKey`: `entry` was already reconciled
      // against `finalForKey` (== this key's own final) above — only the PRIMARY key's write reuses that
      // SAME read; a secondary key's final is a DIFFERENT physical file and still gets its own chokepoint read.
      // @decision 2dd97aaa (Follow-up 58957b1e) — `entry` only appends the fresh token (never drops) — every drop set is empty.
      // @decision 4e987303 — thread the ADOPTED entry forward: a secondary key's own reconcile (when
      // `!isPrimaryKey`, `reconciledAlready` is false and that key's basename may itself be marked) must
      // feed every LATER key's write, never a stale captured-before-the-loop `entry`.
      const result = writeLatchAndAdopt(activeQuarantines, entry, NO_DROPS, true, k, isPrimaryKey, isPrimaryKey);
      if (result !== false) entry = result;
      if (isPrimaryKey) {
        primaryWriteSucceeded = result !== false;
      } else if (result === false) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] could not durably write ${repoPath}'s own SECONDARY armed key ${k} — the degraded-occupant guard refused it (a DIFFERENT, currently-unresolvable identity may physically own that key's file right now) or the write otherwise failed; the raise itself still persists via its own primary key ${key}.`);
      }
    }
    if (!primaryWriteSucceeded) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] canonical repo ${repoPath} is quarantined IN THIS PROCESS ONLY right now — the durable latch failed to write (see the error just above), so a daemon restart BEFORE that is fixed would silently LIFT this quarantine instead of re-arming it. Investigate (disk full? permissions on ${MERGE_QUARANTINE_DIR}?) immediately.`);
    }
    return token;
  }
  // @decision 1922be3a (round 2, CRITICAL) — protect BEFORE collecting the pending indices below, never
  // after — the protect call can splice `pendingUnresolvedQuarantines`, corrupting indices collected
  // first. See the decision record.
  //
  // @decision 8db913e2 — thread that protect call's own return into a divert decision, at the SAME
  // point in the sequence, for the same splice-safety reason. See the decision record.
  if (verified) {
    // @decision 4b06875f (Round 2) — nothing else is armed yet at this key (`verified`
    // means no `existing` was found) — the only key THIS raise's own write touches is its own.
    const liftedKeys: ReadonlySet<string> = new Set([key]);
    const protectOk = protectDegradedOccupantBeforeDelete(quarantinePathForKey(key), repoPath, undefined, liftedKeys).ok;
    const mustDivert = resolveRaiseOverwrite(quarantinePathForKey(key), repoPath, [token], protectOk, liftedKeys);
    if (mustDivert) {
      // @decision 3be11be4 (Round 4, MINOR-1) — a genuinely new VERIFIED raise — stamp `identityAtRaise`
      // same as any other; `divertRaiseEntry`'s own spread carries it through graduation unchanged.
      // @decision 6de79dc0 — stamp `genuineContributorKeys: []` too, mirroring `identityAtRaise`'s own
      // "always stamp it, even unused" rule, so this entry is never later mistaken for a pre-fix legacy one.
      divertRaiseEntry({ repoPath, branch, reason, opId, enteredAt: Date.now(), tokens: [token], identityAtRaise: ancestorAwarePathIdentity(repoPath), genuineContributorKeys: [] });
      return token;
    }
  }
  const identityForPendingMatch = directPathIdentity(repoPath);
  // @decision 188b145f (round 2) — collect EVERY identity-matching pending index, never just the first,
  // same reason and same fix shape as `activeMergeQuarantineFor`'s own lazy-graduation cascade: a second
  // (or later) same-identity pending entry here was left permanently stranded otherwise.
  const pendingIndices = collectPendingIndices((p) => directPathIdentity(p.entry.repoPath) === identityForPendingMatch);
  // @decision 8a1bc2ef — ALSO absorb a sibling pending entry sharing this exact canonical key, even when
  // `repoPath` itself has no pending entry of its own — see the decision record for why the "brand new
  // entry" branch below would otherwise strand it exactly like the pending-merge branch used to.
  //
  // @decision 8a1bc2ef (round 2, Code Review) — only when `repoPath` ITSELF currently resolves — `key` is
  // computed from `repoPath` above, so an unresolvable `repoPath` makes `key` a DEGRADED (walked-up)
  // value never actually verified to be `repoPath`'s own; see the decision record for the repro.
  const siblingIndices = verified ? collectCrossTierSiblingIndices(key, pendingIndices) : [];
  const allPendingIndices = siblingIndices.length > 0 ? [...pendingIndices, ...siblingIndices] : pendingIndices;
  if (allPendingIndices.length > 0) {
    if (!verified) {
      // @decision d4b25feb — repoPath is STILL unresolvable: merge the fresh token into its own matched
      // pending entry/entries in place, never arm at the degraded `key` (siblingIndices is always empty
      // here, so this is always a self-identity match — see mergeTokenIntoPendingEntries' own doc).
      return mergeTokenIntoPendingEntries(allPendingIndices, token);
    }
    // @decision 3be11be4 (Round 3) — stamp `identityAtRaise` on every genuinely NEW raise, including one
    // that happens to be unresolvable or sibling-absorbed right now — never leave it unset for a raise
    // under the current code, which would otherwise be indistinguishable from a true LEGACY entry.
    // @decision 6de79dc0 — same reason, stamp `genuineContributorKeys: []` too.
    const fresh: MergeQuarantineEntry = { repoPath, branch, reason, opId, enteredAt: Date.now(), tokens: [token], identityAtRaise: ancestorAwarePathIdentity(repoPath), genuineContributorKeys: [] };
    // @decision 188b145f (round 3, Delta Code Review f61b7f6e) — route through the SAME shared helper
    // `activeMergeQuarantineFor` uses, never a second inline copy: this branch used to splice/fold ONLY
    // on a SUCCESSFUL write, stranding every matched pending entry and its sourceFile on a FAILED one.
    const { matched: consumed, writeSucceeded } = consumeMatchedPendingsIntoArmedEntry(allPendingIndices, key, fresh, true);
    if (!writeSucceeded) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] canonical repo ${repoPath} is quarantined IN THIS PROCESS ONLY right now (merged with ${consumed.length} pending latch(es)) — the durable latch failed to write, so the pending latch(es)' own source file(s) (${consumed.map((p) => p.sourceFile).join(", ")}) are now tracked as owned by this entry's own orphanLatchFiles rather than deleted; a later boot can still recover from it.`);
    }
    return token;
  }
  if (!verified) {
    // @decision d4b25feb — a genuinely BRAND NEW raise while repoPath is unresolvable: divert to
    // pendingUnresolvedQuarantines under its own, disjoint filename — never arm `activeQuarantines` at the
    // degraded, walked-up `key` (883e29bc's own fix, generalized here from boot to runtime).
    //
    // @decision 8a79dd31 — routes through the SAME chokepoint divertRaiseEntry's own `indices.length === 0`
    // branch uses, never a parallel inline copy — see mintPendingDivert's own doc comment.
    // @decision 3be11be4 (Round 3) — same reason as the sibling-absorb branch above: stamp
    // `identityAtRaise` on every genuinely new raise, verified or not.
    // @decision 6de79dc0 — same reason, stamp `genuineContributorKeys: []` too.
    const fresh: MergeQuarantineEntry = { repoPath, branch, reason, opId, enteredAt: Date.now(), tokens: [token], identityAtRaise: ancestorAwarePathIdentity(repoPath), genuineContributorKeys: [] };
    mintPendingDivert(fresh);
    return token;
  }
  // @decision 500e307a — stamp provenanceTracked on the in-memory entry at the instant it is CREATED,
  // not only on writeMergeQuarantineLatch's own serialized bytes — this is the brand-new, genuinely
  // fresh raise, so there is nothing legacy to launder: unconditionally true is correct here.
  //
  // @decision sha:e5cb5b80 — fold any on-disk tokens forward (same reason as the other two raise sites
  // above) before this entry is armed into `activeQuarantines`.
  //
  // @decision 3be11be4 (Round 3) — stamp `identityAtRaise` (via the SAME alias-resolving primitive every
  // stored key already uses) once, HERE, at the instant of raise — never recomputed later. See the
  // decision record for why a live re-walk at clear time reopens the alias-chain-changes-after-raise bug.
  // @decision 6de79dc0 — stamp `genuineContributorKeys: []` here too, same reason as `identityAtRaise`.
  const fresh: MergeQuarantineEntry = {
    repoPath, branch, reason, opId, enteredAt: Date.now(), tokens: [token],
    resolvedKey: key, armedKeys: [key], provenanceTracked: true, identityAtRaise: ancestorAwarePathIdentity(repoPath),
    genuineContributorKeys: [],
  };
  // @decision 2dd97aaa (Follow-up 58957b1e) — a brand-new raise mints `fresh` with nothing to drop.
  const folded = foldInOnDiskTokensIfMarked(quarantinePathForKey(key), fresh, NO_DROPS, activeQuarantines);
  if (folded === "unreadable") {
    // @decision 8db913e2 (round 3) — same CR2 B2 TOCTOU as the existing-branch above: resolveRaiseOverwrite
    // said "proceed" earlier; this later, independent read disagrees — divert rather than overwrite blind.
    divertRaiseEntry(fresh);
    return token;
  }
  const entry = folded;
  activeQuarantines.set(key, entry);
  const persisted = writeLatchAndAdopt(activeQuarantines, entry, NO_DROPS, false, undefined, true, true);
  if (persisted === false) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] canonical repo ${repoPath} is quarantined IN THIS PROCESS ONLY right now — the durable latch failed to write (see the error just above), so a daemon restart BEFORE that is fixed would silently LIFT this quarantine instead of re-arming it. Investigate (disk full? permissions on ${MERGE_QUARANTINE_DIR}?) immediately.`);
  }
  return token;
}

/**
 * `true` iff some entry OBJECT other than `updated` itself — active OR pending, of ANY identity,
 * including `updated`'s own — still physically depends on `filename` as its own current backing. A
 * stronger, OBJECT-reference-aware restatement of {@link physicalOwnerRepoPaths}'s own two loops (which
 * this subsumes: both of its match conditions are strict subsets of the ones here, each additionally
 * gated on `!== updated`). `physicalOwnerRepoPaths` answers "whose IDENTITY owns this filename," which
 * cannot distinguish "this is `updated`'s OWN file" from "this is a DIFFERENT, independent record that
 * merely SHARES `updated`'s identity" — `d4b25feb` round 2 established that one identity can legitimately
 * hold TWO disjoint-token records at once (one active-only, one pending-only). Layer (a) of
 * {@link orphanRewriteOwnershipConfirmed}'s fix.
 *
 * @decision 29fe2372 — see the decision record for the repro this closes.
 */
function anotherLiveEntryOwnsFile(filename: string, updated: MergeQuarantineEntry): boolean {
  for (const [k, e] of activeQuarantines) {
    if (e === updated) continue;
    const isFreshWriteTarget = isRepoPathCurrentlyResolvable(e.repoPath) && path.basename(quarantinePathFor(e.repoPath)) === filename;
    if (`${quarantineHashForKey(k)}.json` === filename || isFreshWriteTarget) return true;
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (p.entry === updated) continue;
    if (p.sourceFile === filename) return true;
  }
  return false;
}

/**
 * `true` iff every REAL token physically present in `orphanFile`'s own on-disk content right now is
 * already accounted for by `updated`'s own write — either still outstanding on `updated.tokens`, or
 * among the tokens THIS SAME partial clear just dropped (`droppedTokens` — the FULL overlap set this
 * one call is lifting from `updated`, never just one of several, or a file whose on-disk content still
 * names an overlap token this call hasn't yet accounted for would be left stale forever, one token at a
 * time, no matter how many times this is called — see `eedf16f5`) — so overwriting `orphanFile` with
 * `updated` can never durably destroy a token that belonged to anyone else. Layer (b) of
 * {@link orphanRewriteOwnershipConfirmed}'s fix, mirroring {@link markedFinalFullyCoveredByClear}'s own
 * content-containment pattern (`dd34da46`/`95ea8d3f`, which takes the same plural `candidateTokens: string[]`
 * shape) rather than inventing a parallel one. A read failure or corrupt/unparseable JSON can never be
 * proven safe (the caller already skips a genuinely MISSING file via its own `existsSync` check before
 * this is ever reached, so ENOENT/EISDIR need no special-casing here, unlike
 * `markedFinalFullyCoveredByClear`'s own).
 *
 * @decision 29fe2372 — see the decision record.
 *
 * @decision 495fd320 — a bare scalar (number/string/boolean, never `null`) now ALSO counts as "cannot
 * prove this" rather than vacuously `true`, a strictly safer tightening. See the decision record.
 *
 * @decision eedf16f5 — widened from a single `clearedToken` to the full overlap set this call drops, in
 * one call instead of one per token. Supersedes `64119847`'s "Do not widen this signature" bullet. See
 * the decision record.
 */
function orphanFileTokensAccountedForByUpdate(orphanFile: string, updated: MergeQuarantineEntry, droppedTokens: ReadonlySet<string>): boolean {
  let raw: string;
  try { raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, orphanFile), "utf8"); } catch { return false; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  if (!isReadableLatchRecord(parsed)) return false; // e.g. the bare literal `null`
  // @decision 8bc779f0 (round 3) — `orphanFile` can genuinely belong to a DIFFERENT identity than
  // `updated` (that's the whole point of an orphan reference) — scope the clearedTokens half to ITS own
  // repoPath, never `updated`'s. `undefined` (not a validated string) fails CLOSED (never accounted-for).
  const recordIdentity = typeof parsed.repoPath === "string" ? parsed.repoPath : undefined;
  // @decision d5d705f5 (M2 follow-up) — never let this memo cell outlive this one synchronous frame;
  // share it between this read and the `.every()` below, never recompute separately for each.
  const identityMemo: IdentityGateMemo = {};
  const { raw: onDiskTokens } = readSurvivingOnDiskTokens(parsed, recordIdentity, identityMemo);
  // @decision eedf16f5 — `droppedTokens` (never named `clearedTokens`, the SEPARATE module-level global
  // tombstone set below) is the FULL overlap set THIS call drops — shadowing that global here would
  // silently disable its own fallback on the next line. See the decision record.
  const accountedFor = new Set([...updated.tokens, ...droppedTokens]);
  return onDiskTokens.every((t) => accountedFor.has(t) || tokenTombstonedForIdentity(t, recordIdentity, identityMemo));
}

/**
 * `true` iff `orphanFile` is CONFIRMED to be `updated`'s own physical content right now — never a guess
 * from a reference list, a bare identity match, or a content-identity match alone. A basename still
 * `keptUnreadableLatchFiles`-marked is refused outright (writing it here would bypass
 * `writeMergeQuarantineLatch`'s own marked-basename reconcile chokepoint, contradicting `8db913e2` Round 2
 * and `63e49ee2`). Otherwise confirmed by THREE layers, ALL required:
 * 1. the pre-existing structural check ({@link physicalOwnerRepoPaths}/{@link survivingSharedClaimRepoPaths})
 *    must never credit this file to a DIFFERENT identity;
 * 2. {@link anotherLiveEntryOwnsFile} must find no OTHER live entry object, active or pending, of ANY
 *    identity (including `updated`'s own), that still depends on this file as its own current backing —
 *    SAME IDENTITY IS NOT SAME ENTITY (`d4b25feb`), and layer 1 alone cannot tell them apart;
 * 3. {@link orphanFileTokensAccountedForByUpdate} — the file's own on-disk CONTENT must hold no token
 *    this write doesn't already account for, against the FULL set this one call is dropping (never just
 *    one of several — `eedf16f5`) ({@link quarantineFileRepoPathIdentity} resolving to the same
 *    identity is necessary but not sufficient — same identity is not same content, `63e49ee2` round 5).
 * Fail-closed on every branch: a file whose ownership cannot be positively confirmed as `updated`'s own,
 * by ALL three layers, is left untouched rather than risk destroying another entity's only durable copy.
 *
 * @decision 6c04633d (B1, Code Review `e8c78d98`) — this closes a BLIND-WRITE reachability of the
 * `9cabd143` bug class (an orphan reference can name a file that is now ANOTHER live entry's own latch).
 * See the decision record.
 *
 * @decision 29fe2372 — layers 2/3 close a FURTHER fail-open: a DIFFERENT, independent, same-identity
 * record's own file, silently destroyed by a partial clear of an unrelated record sharing only its
 * identity. See the decision record.
 */
function orphanRewriteOwnershipConfirmed(orphanFile: string, updated: MergeQuarantineEntry, droppedTokens: ReadonlySet<string>): boolean {
  if (keptUnreadableLatchFiles.has(orphanFile)) return false;
  const updatedIdentity = directPathIdentity(updated.repoPath);
  const structuralOwners = [...physicalOwnerRepoPaths(orphanFile), ...survivingSharedClaimRepoPaths(orphanFile)];
  if (structuralOwners.some((o) => directPathIdentity(o) !== updatedIdentity)) return false;
  if (anotherLiveEntryOwnsFile(orphanFile, updated)) return false;
  const contentIdentity = quarantineFileRepoPathIdentity(path.join(MERGE_QUARANTINE_DIR, orphanFile));
  if (contentIdentity !== updatedIdentity) return false;
  return orphanFileTokensAccountedForByUpdate(orphanFile, updated, droppedTokens);
}

/**
 * A PARTIAL by-token clear (not the last token) must keep every file `updated.orphanLatchFiles` still
 * names in sync with the reduced token set — otherwise that file's own STALE (pre-clear) bytes re-arm the
 * just-released token at the next boot. Generalizes the `ae79d492` dual-tracked-twin pattern (which only
 * ever rewrote ONE reference-tracked pending twin) to every folded orphan file this entry carries, but
 * (unlike that reference-equality-safe twin match) ONLY once {@link orphanRewriteOwnershipConfirmed}
 * positively confirms the file is genuinely this same entity's own — never a blind write by filename
 * alone. A skipped, left-stale file is an accepted, fail-CLOSED residual (a stale record keeps its own
 * repo quarantined; it can never un-quarantine anyone else as a side effect).
 *
 * @decision 6c04633d (a) — a partial by-token clear of a record with folded `orphanLatchFiles` used to
 * leave those files' own stale (un-reduced) bytes untouched; they re-armed the released token on reboot.
 * See the decision record.
 *
 * @decision 29fe2372 — `clearedToken` (the token THIS SAME partial clear just dropped from `updated`) is
 * threaded through to {@link orphanRewriteOwnershipConfirmed}'s own layer (b) — see the decision record.
 *
 * @decision eedf16f5 — `droppedTokens` is the FULL set this call drops, passed ONCE, never once per token.
 *
 * @decision e1572b69 — returns the (possibly stranded-tmp-tracking-replaced) entry; EVERY call site must
 * use the return value for anything it does with its own `updated`/`live.entry`/etc. afterward, never the
 * local it passed in — see the decision record.
 */
function rewriteOrphanLatchFilesAfterPartialClear(updated: MergeQuarantineEntry, skip: Set<string>, droppedTokens: ReadonlySet<string>): MergeQuarantineEntry {
  // @decision e1572b69 — iterate a SNAPSHOT, never the live `orphanLatchFiles` field, DEFENSIVELY:
  // today's own tracking below always builds a fresh array/object, so nothing re-visits it this call —
  // but a future in-place push onto the live array would. See the decision record.
  for (const orphanFile of [...(updated.orphanLatchFiles ?? [])]) {
    if (skip.has(orphanFile)) continue;
    if (!fs.existsSync(path.join(MERGE_QUARANTINE_DIR, orphanFile))) continue;
    if (!orphanRewriteOwnershipConfirmed(orphanFile, updated, droppedTokens)) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] keeping ${orphanFile} UNTOUCHED (left stale) after a partial clear of ${updated.repoPath} — its own ownership could not be positively confirmed as this same entity's (a different entity's live latch, an unreadable/unparsable read, a marked-kept basename, or a real on-disk token this write doesn't already account for); fail-closed rather than risk destroying a different entity's only durable copy.`);
      continue;
    }
    // @decision 2dd97aaa (Follow-up 535fd69d) — thread the caller's own `droppedTokens` through: this write narrows the
    // folded orphan file, and omitting it can resurrect the just-dropped tokens from a stale copy.
    const writtenOrphan = writePendingDivertFile(orphanFile, updated, droppedTokens);
    if (!writtenOrphan.ok) {
      // @decision 59e758e5 (round 3) — never unlink: a redirect (keptUnreadable) can leave `orphanFile`
      // not holding this narrowing; keep the tmp.
      //
      // @decision e1572b69 — ALSO track this write's own newly-stranded tmp (below) into
      // `orphanLatchFiles`, so a later clear/sweep finds and reconciles it. See the decision record.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced token set for ${updated.repoPath} into its own folded orphan latch file ${orphanFile} after a partial clear — that file's own PRE-EXISTING (un-reduced) bytes are left UNTOUCHED, so a restart before this is fixed re-arms the just-cleared token from it (fail-closed; never a false lift).`);
      if (writtenOrphan.strandedTmp) {
        const strandedTmpBasename = path.basename(writtenOrphan.strandedTmp);
        const withStrandedTmp: MergeQuarantineEntry = { ...updated, orphanLatchFiles: [...new Set([...(updated.orphanLatchFiles ?? []), strandedTmpBasename])] };
        replaceEntryEverywhere(activeQuarantines, updated, withStrandedTmp);
        updated = withStrandedTmp;
      }
    }
  }
  return updated;
}

/**
 * Shared formatter for the "still blocked after a partial clear" log both {@link clearTokenFromPendingIndices}'s
 * own reduce branch and {@link clearActiveEntryTokenAtKey}'s own reduce branch emit — ONE place, so their
 * text can never drift apart. Takes the entry's own POST-WRITE state (never a pre-write local), and
 * `writeFailed` to qualify the line when one or more of the durable write(s) this clear attempted did
 * NOT actually land (the reduction is in-memory only there; that durable record still holds the token).
 *
 * @decision 55939b88 (round 2) — one formatter, called once per reduce, after every write this clear
 * attempts (never inside a write branch itself). See the decision record.
 */
function logPartialClearStillBlocked(token: string, entry: MergeQuarantineEntry, writeFailed: boolean): void {
  // eslint-disable-next-line no-console
  console.warn(`[merge-quarantine] partial clear of token ${token} left ${entry.repoPath} (branch ${entry.branch}) still blocked by ${entry.tokens.length} outstanding token(s): ${entry.tokens.join(", ")}${entry.contributorRepoPaths?.length ? ` — also folds in other raiser(s): ${entry.contributorRepoPaths.join(", ")}` : ""}${writeFailed ? " (one or more durable records still hold the cleared token)" : ""}.`);
}

/**
 * Shared per-index clear body for {@link clearMergeQuarantineByToken}'s own universal by-token sweep —
 * removes `token` from each of `indices`' own pending entries (SET semantics: a full lift when it was
 * the last token, a durable rewrite otherwise). The ONLY caller computes `indices` by TOKEN alone across
 * every identity (`6c04633d`) — this body itself is identity-agnostic; it never assumes `indices` shares
 * one repoPath.
 *
 * @decision d4b25feb (round 2, CRITICAL) — the LAST token lifts ONLY the matched pending entry/entries
 * directly — never via {@link clearMergeQuarantineByRecordedPath}, which clears EVERY entry sharing an
 * identity and would destroy a wholly separate, still-armed ACTIVE entry for the same repoPath.
 *
 * @decision 1922be3a (round 3) — generalized from a single `findIndex` to every matching index, applying
 * this same per-entry logic to each, in descending order. See the decision record.
 */
// @decision d2592cd5 (fix round, card 3d4467cf, 2nd fix round) — `writeFailedIdentitiesThisCall` is ONE
// set `clearMergeQuarantineByToken` shares across every phase of a single public call; see that
// function's own doc for why a per-invocation-local set cannot see a cross-phase write failure.
//
// @decision d2592cd5 (3rd fix round, card 3d4467cf) — `deferredTombstoneJobs` is likewise shared: this
// function only PUSHES jobs now, never decides-and-writes at its own end — a later phase's own failure,
// for the same identity, could otherwise never un-write an earlier phase's already-durable tombstone.
function clearTokenFromPendingIndices(indices: number[], token: string, writeFailedIdentitiesThisCall: Set<string>, deferredTombstoneJobs: DeferredTombstoneJob[]): void {
  // @decision 9c681680 — plan keyed by WRAPPER OBJECT, never by index: a protect call reached from this
  // same loop's own "remove" branch can splice an UNRELATED entry out of this array mid-loop, shifting a
  // not-yet-processed index onto a DIFFERENT wrapper (mirrors 07e3ad30's own fix for the identical hazard).
  //
  // @decision c93e9e7a — one plan per entry (reduce-or-remove plus owned keys),
  // computed ONCE before any delete, never re-derived against an already-mutated map or a second time
  // (round 2 CR item 3) — the mutating loop below reuses this exact plan. See the decision record.
  const planByEntry = new Map<PendingUnresolvedQuarantine, { action: "reduce" } | { action: "remove"; ownedArmedKeys: string[] }>();
  const L = new Set<string>();
  for (const idx of indices) {
    const pending = pendingUnresolvedQuarantines[idx] as PendingUnresolvedQuarantine;
    if (pending.entry.tokens.filter((t) => t !== token).length !== 0) { planByEntry.set(pending, { action: "reduce" }); continue; }
    const ownedArmedKeys = (pending.entry.armedKeys ?? []).filter((k) => entryStillOwnsKey(k, pending.entry));
    planByEntry.set(pending, { action: "remove", ownedArmedKeys });
    for (const k of ownedArmedKeys) L.add(k);
  }

  // @decision 9c681680 — snapshot the WRAPPER OBJECTS now, before any mutation; descending order is kept
  // only for log-ordering parity, never relied on for correctness — every write below resolves its own
  // current index (or avoids needing one) fresh, right before use.
  const targets = [...indices].sort((a, b) => b - a).map((idx) => pendingUnresolvedQuarantines[idx] as PendingUnresolvedQuarantine);

  // @decision d2592cd5 (fix round, 2nd/3rd fix rounds, card 3d4467cf) — every target's decision is
  // deferred past this whole batch (P1, both orders) AND, since the 3rd round, past the whole public
  // call — pushed into the shared `deferredTombstoneJobs` parameter, never decided here.

  for (const pending of targets) {
    const identity = directPathIdentity(pending.entry.repoPath);
    let live: PendingUnresolvedQuarantine = pending;
    let plan = planByEntry.get(pending)!;
    // @decision 3315b08a — a protect call an earlier target's own "remove" branch reaches can ASSIGN a
    // fresh wrapper into THIS exact slot (never a splice, so indexOf-fresh alone never catches it) — when
    // `pending` is no longer live, re-resolve by identity and re-derive the whole plan fresh, never trust.
    if (!pendingUnresolvedQuarantines.includes(pending)) {
      const liveMatches = pendingUnresolvedQuarantines.filter((p) => directPathIdentity(p.entry.repoPath) === identity);
      if (liveMatches.length !== 1) {
        // Not a silent skip — see 07e3ad30's own "Do not" for why this is surfaced loudly rather than
        // swallowed. A genuinely ambiguous (0 or >1) re-resolution IS still not expected to fire in
        // production; a future regression that does make it fire should be visible, not papered over.
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] expected to find ${pending.entry.repoPath}'s own pending entry (${pending.sourceFile}) in pendingUnresolvedQuarantines during a token clear, but it was REPLACED (not spliced) by an earlier target's own protect call, and ${liveMatches.length} live same-identity candidate(s) could be unambiguously re-resolved (need exactly 1) — ${token} may be left stuck on whatever is currently live for this identity; investigate if seen.`);
        continue;
      }
      live = liveMatches[0]!;
      // @decision 0faffa95 — a re-resolved `live` can be an ACTIVE TWIN protect's both-indices branch
      // just re-pointed, but its own armedKeys never join `live.entry` (c9114934/cd5a3cf9 gate the union
      // to `atFilenameIdx` alone) — never derive an armedKeys-based plan here; defer to phase 2 instead.
      let liveIsActiveTwin = false;
      for (const v of activeQuarantines.values()) {
        if (v === live.entry) { liveIsActiveTwin = true; break; }
      }
      if (liveIsActiveTwin) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] ${pending.entry.repoPath}'s own pending entry (${pending.sourceFile}) was REPLACED (not spliced) mid-clear by a protect call against a co-located occupant, and the live wrapper now at ${live.sourceFile} is ALSO an active twin (armed in activeQuarantines) — protectOccupantContentBeforeDelete's own both-indices branch re-points an armed twin's key onto the replacement without unioning the twin's own armedKeys, so deriving a remove/reduce plan here would leave that key's own durable latch unrewritten; deferring entirely to the active-entry clear pass (clearActiveEntryTokenAtKey), which walks activeQuarantines directly and also durably rewrites any pending slot sharing this same reference.`);
        continue;
      }
      const remainingLive = live.entry.tokens.filter((t) => t !== token);
      plan = remainingLive.length === 0
        ? { action: "remove", ownedArmedKeys: (live.entry.armedKeys ?? []).filter((k) => entryStillOwnsKey(k, live.entry)) }
        : { action: "reduce" };
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] ${pending.entry.repoPath}'s own pending entry (${pending.sourceFile}) was REPLACED (not spliced) mid-clear by a protect call against a co-located occupant — re-resolved it fresh by identity (now at ${live.sourceFile}) and re-derived a '${plan.action}' plan from its CURRENT tokens, rather than trusting the stale pre-pass plan.`);
    }
    if (plan.action === "remove") {
      // @decision 9c681680 — resolve `live`'s own CURRENT index fresh, right now, never a precomputed
      // one — mirrors 07e3ad30's own rule for clearMergeQuarantineByKey's sibling pending loop.
      const idx = pendingUnresolvedQuarantines.indexOf(live);
      if (idx !== -1) {
        pendingUnresolvedQuarantines.splice(idx, 1);
      } else {
        // Not a silent skip — see 07e3ad30's own "Do not" for why this is surfaced loudly rather than
        // swallowed. `live` was just re-resolved (or confirmed live) immediately above this branch, so
        // this -1 is now genuinely unexpected either way — a future regression that does make it fire
        // should be visible, not papered over.
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] expected to remove ${live.entry.repoPath}'s own pending entry (${live.sourceFile}) from pendingUnresolvedQuarantines during a token clear, but it was already absent from the live array by the time this ran — this was not expected; investigate if seen.`);
      }
      const orphanFilesToSweep = new Set(live.entry.orphanLatchFiles ?? []);
      // @decision c93e9e7a — `plan.ownedArmedKeys` was computed in the pre-pass
      // above, against the then-still-unmutated map — never recomputed here against a map an earlier
      // index's own removal in THIS SAME descending loop may have already mutated. A repeated
      // `deleteMergeQuarantineLatchByKey` on a key an earlier twin already deleted is intentional and
      // idempotent (its own `fs.unlinkSync` tolerates ENOENT; nothing else re-runs destructively).
      // @decision d2592cd5 (round 4, card 3d4467cf) — tracks whether ANY owned key's own delete failed to
      // durably unlink its final: that final still physically holds `token`, so this "remove" target's
      // own deferred decision below must withhold, same as the reduce branch's own `writeFailed` local.
      let removeWriteFailed = false;
      for (const k of plan.ownedArmedKeys) {
        activeQuarantines.delete(k);
        // @decision d163aef5 (round 4) — same ownership + token-overlap protection as clearMergeQuarantineByKey.
        // @decision 656fdf39 (CR d1e02886 round 3) — `false`: a token-scoped clear is never identity-wide.
        const { relocated, writeFailed: deleteWriteFailed } = deleteMergeQuarantineLatchByKey(k, undefined, live.entry, identity, L, false);
        if (deleteWriteFailed) removeWriteFailed = true;
        // @decision 182c01cc (round 2, item 4) — clearMergeQuarantineByToken has no human route to report
        // a relocation through; LOG it (disclosure-safe: repoPath + pending id, never content) rather than
        // silently discarding it, same as clearActiveEntryTokenAtKey's own full-lift call below.
        if (relocated.length > 0) {
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] partial token clear at key ${k} also relocated ${relocated.length} foreign co-occupant(s) to their own new latch (no human route reaches this path — logging only): ${relocated.map((r) => `'${r.repoPath}' -> id '${pendingLatchIdFor(r.sourceFile)}'`).join(", ")}`);
        }
      }
      // @decision sha:e5cb5b80 (round 4) — tombstone `token` HERE, after the splice/delete above already
      // removed every in-memory trace of this pending entry — see `tombstoneIfNotSurviving`'s own doc.
      // @decision 0d3b64c6 (round 2, S1) — `live.entry.repoPath` (RAW), never the already-normalized
      // `identity` local — see tombstoneIfNotSurviving's own doc for why a pre-normalized value drops
      // the literal namespace's own attribution.
      tombstoneIfNotSurviving([token], live.entry.repoPath);
      // @decision d2592cd5 — a `kept` with NO referencer (failed unlink) still holds `token`: a write
      // failure, like the sibling loop's `anyKeptUnattributed`; a kept WITH referencers is another
      // owner's record, covered by the decide-time scan.
      // @decision 05a3b6ad — pass the entry's own tokens (this "remove" branch lifts the whole set): without them a covered
      // fresh-write-target file is kept and its cleared claimant re-arms at the next boot.
      const ownSourceSweep = sweepOwnLatchFileUnlessOwnedElsewhere(live.sourceFile, live.entry.tokens);
      if (ownSourceSweep.kept && ownSourceSweep.referencingRepoPaths.length === 0) removeWriteFailed = true;
      // @decision f2cc5f18 — `live.entry.tokens` captured via the `live` binding
      // resolved above, BEFORE the splice above — this branch only fires when it's the full set being lifted.
      //
      // @decision 0a783fb2 — this path has NO human-facing return (clearMergeQuarantineByToken
      // is `void`), so fold only to LOG, same disclosure-safe convention as the warning just above.
      // @decision 0a783fb2 (Code Review 47289f8d) — exclude this entry's OWN identity,
      // same reason as every other orphan-sweep call site.
      const excludeOwnIdentity = new Set([identity]);
      // @decision 9f387d7e — ONE call over the whole set, never a per-file loop: unions a shared foreign
      // identity's orphan refs before arming — see `sweepOrphanLatchFilesUnioned`'s own doc.
      const orphanSweepResult = sweepOrphanLatchFilesUnioned(orphanFilesToSweep, live.entry.tokens, excludeOwnIdentity);
      // @decision 59f4ebe8 — an orphan whose unlink failed still physically holds `token`.
      if (orphanSweepResult.unlinkFailed) removeWriteFailed = true;
      const orphanNamed = [...orphanSweepResult.referencingRepoPaths.map((r) => r.repoPath), ...orphanSweepResult.contentKept.map((c) => c.repoPath)];
      // @decision 0a783fb2 (Code Review 47289f8d, NIT) — an unattributed keep (kept
      // but nothing nameable) must ALSO log, not just a named one, or it silently vanishes here.
      if (orphanNamed.length > 0 || orphanSweepResult.anyUnattributed) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] a token-clear's own full lift also kept ${orphanNamed.length} orphan file reference(s) alive${orphanSweepResult.anyUnattributed ? " (plus at least one more, unattributed)" : ""} (no human route reaches this path — logging only)${orphanNamed.length > 0 ? `: ${orphanNamed.map((rp) => `'${rp}'`).join(", ")}` : ""}.`);
      }
      // @decision 7aa9c406 — arm any foreign tmp residue collapsing onto a key this removal freed (the
      // by-id branch's twin); log-only like the orphan sweep above — this route has no human return.
      const tmpSweep = sweepTmpResidueForClearedPendingEntries([live], live.entry.tokens, excludeOwnIdentity);
      // @decision 59f4ebe8 — a tmp whose unlink failed still holds `token`; `nonFailureOk` below excludes tracked basenames.
      if (tmpSweep.unlinkFailed) removeWriteFailed = true;
      if (tmpSweep.referencingRepoPaths.length > 0 || tmpSweep.contentKeptEntries.length > 0 || tmpSweep.anyUnattributed) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] a token-clear's own full lift also kept ${tmpSweep.keptEntries.length + tmpSweep.contentKeptEntries.length} foreign tmp residue(s) alive${tmpSweep.anyUnattributed ? " (plus at least one more, unattributed)" : ""} (no human route reaches this path — logging only).`);
      }
      // @decision d2592cd5 (3rd fix round, card 3d4467cf) — DEFERRED past the whole public call now, not
      // just this batch — `nonFailureOk` is computed NOW; see `DeferredTombstoneJob`'s own doc.
      //
      // @decision d2592cd5 (round 4, card 3d4467cf) — `removeWriteFailed` folds in too: the "no separate
      // write/sweep-failure tracking is needed at this site" claim this comment used to make (superseded
      // by this round) missed a FAILED delete of this entry's own basename; see `decideDeferredTombstones`.
      if (removeWriteFailed) writeFailedIdentitiesThisCall.add(identity);
      deferredTombstoneJobs.push({ identity, tokens: [token], repoPath: live.entry.repoPath, nonFailureOk: !identityHasAnyPhysicalRecordHoldingToken(identity, [token], trackedBasenamesForIdentity(identity)) });
      continue;
    }
    const remaining = live.entry.tokens.filter((t) => t !== token);
    let updated: MergeQuarantineEntry = { ...live.entry, tokens: remaining };
    // @decision d4b25feb (round 3) — re-point EVERY in-memory reference to this entry (883e29bc's own
    // divert can make it the SAME object armed in activeQuarantines) before durably rewriting each owned key.
    //
    // @decision 64283e06 — ROUTED, DEFENSIVE (fd189d91's own posture): unreachable today ONLY because the
    // caller's own identity-scan already catches any active twin first — do not remove this routing on
    // that basis, or a future change to that scan silently reopens the bug class this call closes.
    replaceEntryEverywhere(activeQuarantines, live.entry, updated);
    // @decision 9c681680 — mutate `live` IN PLACE (never a stale-idx array reassignment) — mirrors
    // clearMergeQuarantineByKey's own reduce branch (64119847/b47cf261): no index lookup needed at all.
    live.entry = updated;
    // @decision sha:e5cb5b80 (round 4) — tombstone `token` HERE, before the write loop below, same reason
    // as `clearActiveEntryTokenAtKey`'s own identical placement.
    // @decision 0d3b64c6 (round 2, S1) — `live.entry.repoPath` (RAW), never `identity` — see the doc
    // comment on `clearTokenFromPendingIndices`'s own first tombstone call above.
    tombstoneIfNotSurviving([token], live.entry.repoPath);
    const writtenBasenames = new Set<string>([live.sourceFile]);
    // @decision 55939b88 (round 2) — tracks whether ANY write attempt below (armed-key or pending-divert)
    // failed, so the end-of-branch log can qualify itself as in-memory-only. See the decision record.
    let writeFailed = false;
    // @decision 2dd97aaa (Follow-up 58957b1e) — `updated` drops `token`; pass it as `droppedTokens`
    // (DEFENSIVE — `64283e06`'s own posture: unreachable today, see that record).
    // @decision 4e987303 — thread the ADOPTED entry forward each iteration (never a stale captured local);
    // keep `live.entry` synced too since later code reads it.
    for (const k of live.entry.armedKeys ?? []) {
      if (activeQuarantines.get(k) !== updated) continue; // no longer genuinely owned — do not write there
      writtenBasenames.add(`${quarantineHashForKey(k)}.json`);
      const result = writeLatchAndAdopt(activeQuarantines, updated, { ...NO_DROPS, tokens: new Set([token]) }, false, k, false, false);
      if (result === false) {
        writeFailed = true;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] could not durably persist the reduced token set for ${live.entry.repoPath}'s own armed copy at key ${k} after a partial clear — the PRE-EXISTING durable state there is left UNTOUCHED, so a restart before this is fixed may re-union the just-cleared token back in.`);
      } else {
        updated = result;
        live.entry = updated;
      }
    }
    // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to, never
    // `live.sourceFile` unconditionally: a marked basename redirects to a fresh record instead.
    // @decision 2dd97aaa (Follow-up 535fd69d) — `updated` drops `token`; pass it as `droppedTokens` — `tombstoneIfNotSurviving`
    // above does not protect this write when `token` is still "surviving" on another in-memory record.
    // @decision 028837ad (Round 3, BLOCKING 1) — `rebaseOntoRealDiskRecord:true`: `live.entry` can be
    // this card's own arm-derived, deliberately narrow model (1dd00dca/25d0d45b) — see the decision record.
    const written = writePendingDivertFile(live.sourceFile, updated, new Set([token]), true);
    if (written.ok) {
      if (written.entry !== updated) replaceEntryEverywhere(activeQuarantines, updated, written.entry);
      // @decision 9c681680 — same in-place mutation as above, no index lookup needed.
      live.entry = written.entry;
      live.sourceFile = written.filename;
      delete live.sharedCorruptLatch; // @decision 882d6cff — rewritten as a READABLE record: fail toward silence
      // @decision e1572b69 — capture the return: rewriteOrphanLatchFilesAfterPartialClear can itself
      // replace `written.entry` with a stranded-tmp-tracking object; `live.entry` must never go stale.
      live.entry = rewriteOrphanLatchFilesAfterPartialClear(written.entry, writtenBasenames, new Set([token]));
    } else {
      writeFailed = true;
      // @decision 59e758e5 (round 3) — never unlink: not proven secured elsewhere. Keep the tmp — now
      // tracked (5332762e) below, so a later clear narrows/sweeps it; boot's own recovery pass is a backstop only.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced token set for ${live.entry.repoPath}'s own pending-divert latch after a partial clear — the PRE-EXISTING durable state is left UNTOUCHED, so a restart before this is fixed re-arms with the just-cleared token still counted as outstanding (delays the eventual full lift; never a false lift).`);
      // @decision e1572b69 — capture the return BEFORE the strandedTmp block below, which compares
      // `updated` by reference via `replaceEntryEverywhere`: a stale local here would make that block a
      // silent no-op whenever this call's own internal tracking already replaced the object.
      updated = rewriteOrphanLatchFilesAfterPartialClear(updated, writtenBasenames, new Set([token]));
      live.entry = updated;
      // @decision 5332762e — track the stranded tmp's basename in orphanLatchFiles, AFTER (never
      // before) the rewriteOrphanLatchFilesAfterPartialClear call just above — tracking first would make
      // it re-narrow the tmp THIS SAME call just minted. See the decision record.
      if (written.strandedTmp) {
        const withStrandedTmp: MergeQuarantineEntry = { ...updated, orphanLatchFiles: [...new Set([...(updated.orphanLatchFiles ?? []), path.basename(written.strandedTmp)])] };
        replaceEntryEverywhere(activeQuarantines, updated, withStrandedTmp);
        updated = withStrandedTmp;
        live.entry = withStrandedTmp;
      }
    }
    // @decision 55939b88 — log once here (never in a write branch above) via the shared formatter, using
    // `live.entry`'s final post-write state, not the pre-write `remaining` local. See the decision record.
    logPartialClearStillBlocked(token, live.entry, writeFailed);
    // @decision d2592cd5 (fix round, 2nd/3rd fix rounds, card 3d4467cf) — the write-failure signal is
    // folded into the CALL-SCOPED set first, for every OTHER deferred job (this call's, and every later
    // phase's) to AND against at the public dispatcher's own end — `nonFailureOk` here never includes it.
    if (writeFailed) writeFailedIdentitiesThisCall.add(identity);
    deferredTombstoneJobs.push({ identity, tokens: [token], repoPath: live.entry.repoPath, nonFailureOk: !identityHasAnyPhysicalRecordHoldingToken(identity, [token], trackedBasenamesForIdentity(identity)) });
  }
  // @decision d2592cd5 (3rd fix round, card 3d4467cf) — nothing decided/written here any more; every job
  // above is already pushed into the caller's shared `deferredTombstoneJobs` array (this function's own
  // parameter IS that array) — the public dispatcher decides+writes every job once, after all phases run.
}

/** TEST-ONLY: calls the private {@link clearTokenFromPendingIndices} directly, bypassing
 *  `clearMergeQuarantineByToken`'s own `collectPendingIndices` filtering — lets a test pass a hand-built
 *  (and, for the 0-live-candidate fail-closed branch, deliberately DUPLICATED) `indices` list that no
 *  real caller can ever produce (`collectPendingIndices` enumerates each index at most once). See
 *  `setActiveQuarantineTestOnly`'s own doc for the identical "state no real code path can produce"
 *  rationale, and card `0faffa95`'s own decision record for why a genuine 0-live-candidate state is
 *  provably unreachable via `protectOccupantContentBeforeDelete`'s own copy-aside mutations alone. Never imported
 *  by `index.ts` — the `TestOnly` suffix is load-bearing: `no-src-testonly-import-guard.mjs` matches
 *  `/TestOnly$/` specifically to catch a future import of this exact kind of seam into production code. */
export function clearTokenFromPendingIndicesTestOnly(indices: number[], token: string): void {
  // @decision d2592cd5 (2nd/3rd fix rounds, card 3d4467cf) — fresh, call-local state (no cross-phase
  // sibling to share with); decide+write every job right here, as the dispatcher would for one phase.
  const writeFailedIdentitiesThisCall = new Set<string>();
  const deferredTombstoneJobs: DeferredTombstoneJob[] = [];
  clearTokenFromPendingIndices(indices, token, writeFailedIdentitiesThisCall, deferredTombstoneJobs);
  decideDeferredTombstones(deferredTombstoneJobs, writeFailedIdentitiesThisCall);
}

/** TEST-ONLY: the CURRENT `pendingUnresolvedQuarantines` index whose entry shares `repoPath`'s own
 *  identity, or -1 if none — lets a test using {@link clearTokenFromPendingIndicesTestOnly} find its own
 *  target's real index without assuming a fixed position a boot-time scan's own leftover on-disk
 *  entries could otherwise shift. See `setActiveQuarantineTestOnly`'s own doc for the identical "state
 *  no real code path can produce" rationale (never imported by `index.ts`, same `TestOnly` guard). */
export function findPendingIndexByIdentityTestOnly(repoPath: string): number {
  const identity = directPathIdentity(repoPath);
  return pendingUnresolvedQuarantines.findIndex((p) => directPathIdentity(p.entry.repoPath) === identity);
}

/**
 * COMPARE-AND-CLEAR (round 6, Code Review #5; SET semantics round 7, M1): removes ONLY `token` from the
 * currently active entry's outstanding-token SET — the repo is lifted ONLY once that set becomes EMPTY. A
 * mismatch (this token isn't in the set — a DIFFERENT op's quarantine is now the only one active, or the
 * entry is already gone) is a SILENT no-op — this is the one and only in-process auto-clear path
 * (`onTreeDeathSettled(true)` closures in `git/worktrees.ts`/`git/batch-merge.ts`), and without SET
 * semantics a LATER raiser's own confirmed-dead settlement could lift the whole quarantine while an
 * EARLIER raiser's own orphan was still genuinely unconfirmed (round 7 M1 — reproduced at the primitive
 * level: `ta=enter(A); tb=enter(B); clearByToken(tb)` used to wrongly lift it even though `ta` was untouched).
 *
 * Never used for the human REST route — that clear is unconditional (see {@link clearMergeQuarantine})
 * because a human resolving this by hand does not necessarily hold (or need) every outstanding token.
 */
/**
 * Shared compare-and-clear body for every match {@link clearMergeQuarantineByToken}'s own identity scan
 * finds — the caller has ALREADY matched a specific `key`/`entry` pair known to hold `token`. Takes `key`
 * explicitly and never re-derives a write target from `entry.repoPath` (which may not currently resolve at
 * all when reached via the identity scan) — same rule as every other degraded-identity-aware write site
 * in this module.
 */
// @decision d2592cd5 (2nd/3rd fix rounds, card 3d4467cf) — `writeFailedIdentitiesThisCall` and
// `deferredTombstoneJobs` are shared across every phase (P2, and the delegate-visibility gap below).
function clearActiveEntryTokenAtKey(key: string, entry: MergeQuarantineEntry, token: string, writeFailedIdentitiesThisCall: Set<string>, deferredTombstoneJobs: DeferredTombstoneJob[]): void {
  const remaining = entry.tokens.filter((t) => t !== token);
  if (remaining.length === 0) {
    // @decision 883e29bc — clear via the key/entry ALREADY matched (c0be9bf9's rule), never by
    // re-deriving from a repoPath again — `entry.repoPath` can be a DIFFERENT, longer-outstanding
    // raiser's own identity (enterMergeQuarantine's `existing` branch).
    //
    // @decision d6efbc9b — the delegated call's own touchedFinalBasenames-gated
    // tombstone can leave a RELEASED token un-tombstoned; tombstone it unconditionally here too.
    // @decision 656fdf39 (CR d19f0490 round 4, nit 2) — `false` explicit: a token-scoped clear is never identity-wide.
    //
    // @decision d2592cd5 (3rd fix round, card 3d4467cf) — thread the shared set/array into the delegate
    // too: its own internal durable-tombstone call used to decide+write immediately, invisible to a
    // failure from any OTHER phase and able to fire BEFORE this function's own backstop below even runs.
    const result = clearMergeQuarantineByKey(key, entry.repoPath, undefined, false, { writeFailed: writeFailedIdentitiesThisCall, sink: deferredTombstoneJobs });
    // @decision 182c01cc (round 2, item 4) — same disclosure-safe logging as clearTokenFromPendingIndices
    // above; clearMergeQuarantineByToken has no human route to report a relocation through otherwise.
    const { kept, relocated } = splitCoOccupants(result?.stillBlockedCoOccupants, result?.referencingRepoPaths);
    if (relocated.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] a token-clear's own full lift at key ${key} also relocated ${relocated.length} foreign co-occupant(s) to their own new latch (no human route reaches this path — logging only): ${relocated.map((r) => `'${r.repoPath}' -> id '${r.route.id}'`).join(", ")}`);
    }
    // @decision 25d0d45b (Round 3, NIT 5) — `kept` (never relocated) names a co-occupant this clear's own
    // tmp/orphan sweep just ARMED — previously destructured and silently discarded here.
    if (kept.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] a token-clear's own full lift at key ${key} also left ${kept.length} foreign co-occupant(s) genuinely blocked, now armed/enforced in this process (no human route reaches this path — logging only): ${kept.map((r) => `'${r.repoPath}' -> id '${r.route.id ?? "none"}'`).join(", ")}`);
    }
    // @decision 0a783fb2 — same no-human-route logging for a content-parsed orphan
    // keep this delegated call can now surface; previously discarded along with everything else here.
    if (result?.contentKeptRepoPaths?.length) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] a token-clear's own full lift at key ${key} also kept ${result.contentKeptRepoPaths.length} orphan file reference(s) alive, content-parsed as belonging to (no human route reaches this path — logging only): ${result.contentKeptRepoPaths.map((rp) => `'${rp}'`).join(", ")}`);
    }
    tombstoneIfNotSurviving([token], entry.repoPath);
    // @decision d2592cd5 (Follow-up, card 3d4467cf) — durable echo for `token` ALONE, gated by a fresh
    // post-delegation disk re-verification; see the decision record's "card 3d4467cf" section for why
    // this is independent of the call above (supersedes "the two full-lift branches").
    //
    // @decision d2592cd5 (fix round, card 3d4467cf) — AND in `result.anyWriteFailed` too: a tied pending
    // twin's own failed reduce-write is invisible to the disk scan below (its basename reads "tracked").
    // Never AND in `latchKept`/`referencingRepoPaths`/`contentKeptRepoPaths` — G1/G2 overrides those.
    //
    // @decision d2592cd5 (2nd fix round) — ALSO AND against the CALL-SCOPED `writeFailedIdentitiesThisCall`:
    // a NON-TWIN pending sibling sharing this identity, reduced earlier in this SAME call's own pre-pass,
    // can fail its write and still read "tracked" here (P2).
    //
    // @decision d2592cd5 (3rd fix round, card 3d4467cf) — DEFERRED, not written here: push a job instead
    // (`nonFailureOk` computed NOW, same scan as before) — the public dispatcher decides+writes it, once,
    // after every phase (including this one's own delegate call above) has settled.
    const identity = directPathIdentity(entry.repoPath);
    if (result.anyWriteFailed) writeFailedIdentitiesThisCall.add(identity);
    deferredTombstoneJobs.push({ identity, tokens: [token], repoPath: entry.repoPath, nonFailureOk: !identityHasAnyPhysicalRecordHoldingToken(identity, [token], trackedBasenamesForIdentity(identity)) });
    return;
  }
  // @decision 6be6c9ff — derive via {@link liveArmedKeys}, before `updated` so it can be stamped onto it
  // directly; never `entry.armedKeys` alone — see the decision record.
  const armedKeysForEntry = liveArmedKeys(key, entry);
  let updated: MergeQuarantineEntry = { ...entry, tokens: remaining, armedKeys: armedKeysForEntry };
  // Update EVERY key `entry` is armed under, not just `key` — reference equality breaks the moment an
  // entry is REBUILT elsewhere (a union, an orphan merge), since the rebuilt object stops being `===` the
  // one still sitting at another of its own keys (round 2 finding 2). ALSO re-points any PENDING entry
  // sharing this exact reference (883e29bc's own boot-diverted twin — d4b25feb round 3).
  //
  // @decision 82032b5c (round 3 CR, MINOR A) — route through replaceEntryEverywhere, never a bare per-key
  // `.set()` — a stale `armedKeys` member can, by now, genuinely belong to a DIFFERENT entry, and a bare
  // `.set()` silently clobbered that OTHER entry's in-memory slot with `updated`.
  replaceEntryEverywhere(activeQuarantines, entry, updated);
  // @decision sha:e5cb5b80 (round 4) — tombstone `token` HERE: the in-memory update above already reflects
  // its removal, so the scan correctly finds nothing surviving. Doing this BEFORE the write loop below
  // lets that write's own chokepoint union correctly exclude `token` too (closes CR2's own B1 shape).
  tombstoneIfNotSurviving([token], entry.repoPath);
  // @decision bde5d1fe (Code Review of eae23ebe) — a sweep may only run AFTER a durable write of the
  // state that supersedes it has succeeded, never before: sweeping THEN failing this write would leave
  // NOTHING durable for a repo whose only prior copy was this same tmp.
  // @decision 92c645cc — `updated.tokens` deliberately DROPS the cleared token, so this call does NOT
  // pass `writeMergeQuarantineLatch`'s own `sweepOtherTmpsOnSuccess` (not a superset write); the sweep
  // below is this call's OWN pre-existing, separate step, unaffected by that flag.
  //
  // @decision 82032b5c (round 2 CR, MAJOR) — write EVERY armed key, guarded by `entryStillOwnsKey`
  // (checks IDENTITY — same object OR same `directPathIdentity` — never bare `===` alone), now
  // meaningful since the in-memory update above is itself reference-scoped.
  // @decision ae79d492 (round 2, Code Review f80250c9, Minor 1) — track which armed-key finals the loop
  // below actually wrote, so the dual-tracked-twin loop after it never redundantly rewrites the SAME
  // physical file a moment later — see that loop's own doc.
  const writtenFinalBasenames = new Set<string>();
  // @decision 55939b88 (round 2) — tracks whether ANY write attempt below (armed-key or dual-tracked
  // pending twin) failed, so the end-of-branch log can qualify itself as in-memory-only. See the
  // decision record.
  let writeFailed = false;
  // @decision 59f4ebe8 — kept apart from `writeFailed` (which also qualifies the persistence log wording
  // below): a same-hash tmp whose unlink failed is not a failed persist, but still withholds the tombstone.
  let tmpSweepUnlinkFailed = false;
  // @decision 55939b88 (round 3) — a LOG-ONLY union (never changing what is written/stored) of every
  // write's own actual token/contributor set — a twin's own on-disk union can otherwise go unlogged. See
  // the decision record.
  const loggedTokens = new Set<string>();
  const loggedContributors = new Set<string>();
  // @decision 444cd8e2 — basenames of any dual-tracked twin write (below) that fails its own rename;
  // tracked into `updated.orphanLatchFiles` AFTER (never before) this branch's own
  // `rewriteOrphanLatchFilesAfterPartialClear` call, mirroring 5332762e's established ordering rule.
  const strandedTwinTmpBasenames = new Set<string>();
  // @decision 2dd97aaa (Follow-up 58957b1e) — `updated` drops `token`; pass it as `droppedTokens` — the
  // tombstone call above can fail to protect this write (an unrelated in-memory record still holding
  // `token` at this instant defeats `tombstoneIfNotSurviving`'s own "surviving anywhere" scan).
  // @decision 4e987303 — thread the ADOPTED entry forward each iteration, never a stale captured local.
  for (const k of armedKeysForEntry) {
    if (!entryStillOwnsKey(k, updated)) continue;
    const result = writeLatchAndAdopt(activeQuarantines, updated, { ...NO_DROPS, tokens: new Set([token]) }, false, k, false, false);
    if (result !== false) {
      updated = result;
      writtenFinalBasenames.add(`${quarantineHashForKey(k)}.json`);
      // @decision be79f4d5 (round 4) — reference-aware, same reason as the other two sites: a DIFFERENT,
      // surviving entry's own same-hash tmp must survive a partial clear here too.
      //
      // @decision 21ec39e5 — `updated.tokens` as `candidateTokens`: the reduced set this write just made
      // durable at key `k`; a same-hash tmp holding anything outside it is never blindly deleted.
      if (sweepTmpResidueForHashIfUnreferenced(quarantineHashForKey(k), updated.tokens, undefined, false, [], undefined, undefined, new Set([directPathIdentity(entry.repoPath)])).unlinkFailed) tmpSweepUnlinkFailed = true;
    } else {
      writeFailed = true;
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced token set for ${entry.repoPath} at key ${k} after a partial clear — the PRE-EXISTING durable state (this repo's own latch file, final or tmp) is left UNTOUCHED there, so a restart before this is fixed may re-arm with the just-cleared token still counted as outstanding at THAT key (delays the eventual full lift; never a false lift).`);
    }
  }
  // @decision 55939b88 (round 3) — seed the log-only union from `updated`'s own state AFTER the
  // armed-key loop (which already feeds its own write results back into `updated`), never before.
  for (const t of updated.tokens) loggedTokens.add(t);
  for (const c of updated.contributorRepoPaths ?? []) loggedContributors.add(c);
  // @decision ae79d492 — an 883e29bc dual-tracked twin's own sourceFile is a SEPARATE physical file from
  // the armed key's final the loop above just wrote; never skip rewriting it too, or a reboot re-reads
  // its stale, un-reduced copy and re-unions the just-cleared token back in. See the decision record.
  //
  // @decision ae79d492 (round 2) — skip when the twin's sourceFile IS a final the loop above just wrote
  // (would drop provenanceTracked, db0a9db0) or no longer exists (its own tmp, just swept) — never when
  // genuinely stale. See the decision record's round 2 section.
  for (const idx of collectPendingIndices((p) => p.entry === updated)) {
    const pending = pendingUnresolvedQuarantines[idx] as PendingUnresolvedQuarantine;
    if (writtenFinalBasenames.has(pending.sourceFile)) continue;
    if (!fs.existsSync(path.join(MERGE_QUARANTINE_DIR, pending.sourceFile))) continue;
    writtenFinalBasenames.add(pending.sourceFile);
    // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to for
    // THIS twin alone; never mutate the shared `updated` object other twins/the active key already used.
    // @decision 2dd97aaa (Follow-up 535fd69d) — `updated` drops `token`; pass it as `droppedTokens`, same reason as
    // `clearTokenFromPendingIndices`'s own identical write above.
    const written = writePendingDivertFile(pending.sourceFile, updated, new Set([token]));
    if (written.ok) {
      pendingUnresolvedQuarantines[idx] = { entry: written.entry, sourceFile: written.filename };
      // @decision 55939b88 (round 3) — fold THIS twin's own written tokens/contributors into the
      // log-only union (never into `updated` itself — see 702b4241 round 3's own rule above).
      for (const t of written.entry.tokens) loggedTokens.add(t);
      for (const c of written.entry.contributorRepoPaths ?? []) loggedContributors.add(c);
    } else {
      writeFailed = true;
      // @decision 59e758e5 (round 3) — never unlink: not proven secured elsewhere. Keep the tmp — now
      // tracked (444cd8e2) below, so a later clear narrows/sweeps it; boot's own recovery pass is a backstop only.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced token set for ${entry.repoPath}'s own dual-tracked pending twin at ${pending.sourceFile} after a partial clear — the PRE-EXISTING durable state there is left UNTOUCHED, so a restart before this is fixed may re-union the just-cleared token back in.`);
      // @decision 444cd8e2 — collect now; tracked AFTER the loop's own rewrite call below (ordering rule).
      if (written.strandedTmp) strandedTwinTmpBasenames.add(path.basename(written.strandedTmp));
    }
  }
  // @decision e1572b69 — capture the return: a stranded-tmp-tracking replacement must reach the log
  // spread below (and any future reader of `updated`), never a stale pre-replaceEntryEverywhere local.
  updated = rewriteOrphanLatchFilesAfterPartialClear(updated, writtenFinalBasenames, new Set([token]));
  // @decision 444cd8e2 — track any dual-tracked twin's own stranded tmp(s), AFTER (never before) the
  // rewrite call just above (5332762e's ordering rule) — tracking first would re-narrow a tmp just minted.
  if (strandedTwinTmpBasenames.size > 0) {
    const withStrandedTmp: MergeQuarantineEntry = { ...updated, orphanLatchFiles: [...new Set([...(updated.orphanLatchFiles ?? []), ...strandedTwinTmpBasenames])] };
    replaceEntryEverywhere(activeQuarantines, updated, withStrandedTmp);
    updated = withStrandedTmp;
  }
  // @decision 55939b88 (round 2/3) — same shared formatter as `clearTokenFromPendingIndices`'s own
  // reduce branch, but the LOG-ONLY `loggedTokens`/`loggedContributors` union (round 3), never `updated`
  // directly — `updated` itself stays exactly what was actually written/stored.
  logPartialClearStillBlocked(token, { ...updated, tokens: [...loggedTokens], contributorRepoPaths: loggedContributors.size > 0 ? [...loggedContributors] : undefined }, writeFailed);
  // @decision d2592cd5 — same success-gated durable echo as clearTokenFromPendingIndices's own reduce
  // branch; never on the generic in-memory tombstone call above, which also fires on a failed write.
  //
  // @decision d2592cd5 (Follow-up, three-original-sites round) — ALSO re-verify (AE scenario) that no
  // UNTRACKED on-disk sibling for this identity still carries `token` — see
  // `trackedBasenamesForIdentity`'s own doc for why it is derived fresh here, post-mutation.
  //
  // @decision d2592cd5 (2nd fix round) — fold THIS write failure into the CALL-SCOPED
  // `writeFailedIdentitiesThisCall` too — same reasoning as the backstop above.
  //
  // @decision d2592cd5 (3rd fix round, card 3d4467cf) — DEFERRED, not written here: push a job instead,
  // same reasoning as the full-lift backstop above — a pre-pass failure for this same identity must be
  // able to withhold THIS decision too, even though it is discovered only AFTER the pre-pass already ran.
  const identity = directPathIdentity(entry.repoPath);
  if (writeFailed || tmpSweepUnlinkFailed) writeFailedIdentitiesThisCall.add(identity);
  deferredTombstoneJobs.push({ identity, tokens: [token], repoPath: entry.repoPath, nonFailureOk: !identityHasAnyPhysicalRecordHoldingToken(identity, [token], trackedBasenamesForIdentity(identity)) });
}

/**
 * `repoPath` is NOT used for MATCHING: this clear is PROCESS-WIDE BY TOKEN ALONE — a token is a
 * process-unique `randomUUID`, so a token match IS an exact identity of its own holder, and the match
 * never needs (or consults) the caller's own repoPath/identity/key. It IS used for one other purpose —
 * see the Round 6 decision below.
 *
 * @decision 1922be3a (round 3, CRITICAL) — lifts `token` from EVERY matching record, active AND pending,
 * never stopping at the first match. See the decision record.
 *
 * @decision 6c04633d — generalized from "every record sharing the caller's own identity/key" to EVERY
 * record of ANY identity still holding `token` — see the decision record.
 *
 * @decision 6c04633d — every NON-TWIN pending match clears FIRST; a genuine `883e29bc` dual-tracked TWIN
 * (same object reference as an active entry) is EXCLUDED here — it stays `clearActiveEntryTokenAtKey`'s
 * own job, in its established `ae79d492` order. See the decision record.
 *
 * @decision 3b1944b6 (Round 6, CR4 finding 2) — `repoPath` IS now used, once: `repoPath` can still read
 * blocked via key-collapse onto a foreign quarantine after `token` settles ("shape A"), so this stamps
 * that foreign entry reduced BEFORE releasing `token` — on a write failure, KEEPS the token and logs,
 * rather than releasing it unmarked.
 *
 * @decision 3b1944b6 (Round 8, finding 1) — `preClearForeignKeyStamp`'s generic "has an own record
 * SOMEWHERE" gate is too coarse here: `token` can belong to a DIFFERENT holder than `repoPath`'s own
 * record (a contributor token, or none) — computed precisely instead, below. See "Round 8" (q2/q2b).
 */
export function clearMergeQuarantineByToken(repoPath: string, token: string): ClearByTokenResult {
  const identity = directPathIdentity(repoPath);
  const matched = tokenIsHeld(token);
  const tokenHolderIsOwnRecord = [...activeQuarantines.values()].some((e) => e.tokens.includes(token) && directPathIdentity(e.repoPath) === identity)
    || pendingUnresolvedQuarantines.some((p) => p.entry.tokens.includes(token) && directPathIdentity(p.entry.repoPath) === identity);
  const preClear = preClearForeignKeyStamp(repoPath, tokenHolderIsOwnRecord);
  if (!preClear.ok) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] refusing to release token for ${repoPath} via clearMergeQuarantineByToken — ${preClear.reason}`);
    return { lifted: false, matched, refusedBeforeClear: true, reason: preClear.reason };
  }
  // @decision 028837ad — captured at CALL START, BEFORE the pre-loop pass below: that pass's own
  // full-lift branch can itself arm a NEW foreign identity mid-pass, so capturing any later would wrongly
  // exclude it too. See the decision record for the full mechanism and the 3315b08a interaction.
  //
  // @decision 58a3f730 — filtered to a pending record that ALREADY held `token` at call start, never
  // mere pending presence: the relocate-foreign-occupant path can fold `token` into an already-pending
  // record mid-call, which a presence-only exclusion strands forever — never widen back to bare presence.
  const identitiesPendingBeforeCall = new Set(pendingUnresolvedQuarantines.filter((p) => p.entry.tokens.includes(token)).map((p) => directPathIdentity(p.entry.repoPath)));
  // @decision d2592cd5 (fix round, card 3d4467cf, 2nd fix round) — ONE call-scoped write-failed-identity
  // set, shared across every phase below: a failure discovered in one phase must withhold every OTHER
  // phase's own durable-tombstone decision for that identity in this SAME call (P1/P2).
  const writeFailedIdentitiesThisCall = new Set<string>();
  // @decision d2592cd5 (3rd fix round, card 3d4467cf) — ONE call-scoped deferred-job list, shared across
  // every phase/delegate: NO durable tombstone is written mid-call any more — see the end-of-call loop
  // below and `DeferredTombstoneJob`'s own doc for the two reproduced gaps this closes.
  const deferredTombstoneJobs: DeferredTombstoneJob[] = [];
  const activeMatches = new Set<MergeQuarantineEntry>();
  for (const [, entry] of activeQuarantines) {
    if (entry.tokens.includes(token)) activeMatches.add(entry);
  }
  const nonTwinPendingIndices = collectPendingIndices((p) => p.entry.tokens.includes(token) && !activeMatches.has(p.entry));
  clearTokenFromPendingIndices(nonTwinPendingIndices, token, writeFailedIdentitiesThisCall, deferredTombstoneJobs);
  const seen = new Set<MergeQuarantineEntry>();
  // @decision 1dd00dca — relies on Map visiting entries inserted mid-iteration (the orphan arm inside
  // clearActiveEntryTokenAtKey); never iterate a snapshot, or a resolvable foreign T strands on the dead
  // token.
  for (const [k, entry] of activeQuarantines) {
    if (seen.has(entry) || !entry.tokens.includes(token)) continue;
    // @decision 1922be3a (round 3) — mark `seen` only on an actual match, never on every key visited: an
    // entry armed under several keys can hit a NON-matching key first in Map iteration order — marking it
    // seen there would permanently hide the SAME entry's later, genuinely matching key.
    seen.add(entry);
    clearActiveEntryTokenAtKey(k, entry, token, writeFailedIdentitiesThisCall, deferredTombstoneJobs);
  }
  // @decision 028837ad — a FRESH, independent second pending pass: `nonTwinPendingIndices` above is a
  // snapshot taken before the active loop, blind to a foreign identity armed PENDING mid-call. Never
  // reorder the pass above instead — its own `activeMatches` identities go stale once the loop runs.
  const activeMatchesAfterLoop = new Set<MergeQuarantineEntry>();
  for (const [, entry] of activeQuarantines) {
    if (entry.tokens.includes(token)) activeMatchesAfterLoop.add(entry);
  }
  const postArmPendingIndices = collectPendingIndices((p) => p.entry.tokens.includes(token) && !activeMatchesAfterLoop.has(p.entry) && !identitiesPendingBeforeCall.has(directPathIdentity(p.entry.repoPath)));
  clearTokenFromPendingIndices(postArmPendingIndices, token, writeFailedIdentitiesThisCall, deferredTombstoneJobs);
  // @decision d2592cd5 (3rd fix round, card 3d4467cf) — decide and write every deferred job exactly ONCE,
  // now that every phase of this public call (including every delegate) has fully settled — a crash
  // before this point only OVER-blocks (fail-closed; never worse than the pre-fix behavior).
  const anyTombstoneWithheld = decideDeferredTombstones(deferredTombstoneJobs, writeFailedIdentitiesThisCall);
  return disclosureAfterTokenClear(repoPath, token, matched, writeFailedIdentitiesThisCall.size === 0 && !anyTombstoneWithheld);
}

function tokenIsHeld(token: string): boolean {
  return [...activeQuarantines.values()].some((e) => e.tokens.includes(token)) || pendingUnresolvedQuarantines.some((p) => p.entry.tokens.includes(token));
}

/** What {@link clearMergeQuarantineByToken} reports. `matched` = some entry held `token` when the call started (false = a
 *  no-op: nothing to clear). `lifted` = `matched` AND no live entry (active or pending) holds `token` now; it is the IN-MEMORY
 *  outcome only. `durable:false` = a durable write failed during the call, OR a durable tombstone was withheld (a kept
 *  file still physically holds the token), so a reboot may re-arm the token despite `lifted:true`. `stillBlockedBy` = `repoPath` is nonetheless still blocked, by the named entry (an independent claimant's
 *  stale arm, a surviving same-identity record); lifting a token never lifts a block another entry holds. */
export interface ClearByTokenResult {
  lifted: boolean;
  matched: boolean;
  durable?: false;
  /** The pre-clear foreign-key stamp refused: nothing was cleared. */
  refusedBeforeClear?: true;
  reason?: string;
  stillBlockedBy?: { repoPath: string; reason: string };
}

/** @decision 1be24e71 — computed AFTER the clear with the PURE {@link stillBlockedEntryFor}, never a mutating resolver
 *  (same rule as `1b49fb56`): a lazy graduation here would change the very state being reported. Skipped while no
 *  entry exists at all, so a healthy landing's auto-clear pays nothing. */
function disclosureAfterTokenClear(repoPath: string, token: string, matched: boolean, durable: boolean): ClearByTokenResult {
  const result: ClearByTokenResult = { lifted: matched && !tokenIsHeld(token), matched, ...(durable ? {} : { durable: false as const }) };
  if (activeQuarantines.size === 0 && pendingUnresolvedQuarantines.length === 0) return result;
  const after = stillBlockedEntryFor(repoPath);
  if (!after) return result;
  const reason = stillQuarantinedReason(after, repoPath);
  // eslint-disable-next-line no-console
  console.error(`[merge-quarantine] token cleared for ${repoPath} but it is still blocked — ${reason}`);
  return { ...result, stillBlockedBy: { repoPath: after.repoPath, reason } };
}

/**
 * repoPaths of every surviving entry that currently OWNS `filename` as its own CURRENT physical latch —
 * check (2) from {@link orphanLatchFileSweepDecision}'s own doc, factored out so a caller deleting
 * an entry's OWN file (see {@link sweepOwnLatchFileUnlessOwnedElsewhere}) can gate on ownership alone,
 * never on a mere `orphanLatchFiles` reference. An active entry owns `filename` if ANY key it is
 * currently armed under hashes to it, OR (round 2, item 3) if `filename` is its TRUE current write
 * target — `basename(quarantinePathFor(e.repoPath))`, recomputed fresh from `e.repoPath` rather than
 * trusting `armedKeys` alone, since a key can drift after an entry was last armed (see decision
 * abccee85) and `writeMergeQuarantineLatch` always targets the FRESH key, not a stale armed one. A
 * pending entry owns `filename` if its own `sourceFile` is it.
 *
 * @decision 9cabd143 — round 2, item 4: the PENDING half of this check protects a case
 * {@link sweepOrphanLatchFilesUnioned}'s own call sites (e.g. clearMergeQuarantineByKey's
 * orphan-reference sweep) genuinely reach — see test (AA) and the decision record.
 *
 * @decision 882d6cff (round 4) — the FRESH-recompute half is gated on `e.repoPath` being CURRENTLY
 * resolvable: for an entry that graduated then went unresolvable again, recomputing its key now
 * degrades back to a shared ancestor, falsely "protecting" an unrelated file. See the decision record.
 */
// @decision a50faa55 — an in-memory arm at a key is never proof its own content is physically at that
// key's file (d4b25feb arms it unconditionally, even on a refused write) — never credit it without
// confirming the file's own content, including when the occupant is itself a placeholder.
function physicalOwnerRepoPaths(filename: string): string[] {
  const owners = new Set<string>();
  for (const [k, e] of activeQuarantines) {
    const isFreshWriteTarget = isRepoPathCurrentlyResolvable(e.repoPath) && path.basename(quarantinePathFor(e.repoPath)) === filename;
    if (`${quarantineHashForKey(k)}.json` === filename || isFreshWriteTarget) {
      // Only a POSITIVELY-confirmed different occupant excludes this claim — "none" (genuinely e's own
      // content, or nothing readable there at all) and "unknown" (an unreadable file for a reason other
      // than missing) both leave the pre-existing credit unchanged, same conservative bias every other
      // caller of this helper already has.
      const occupant = differentUnresolvableOccupantRepoPathAt(path.join(MERGE_QUARANTINE_DIR, filename), e.repoPath);
      if (occupant.state !== "occupant") owners.add(e.repoPath);
    }
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (p.sourceFile === filename) owners.add(p.entry.repoPath);
  }
  return [...owners];
}

/**
 * repoPaths of every SURVIVING entry that STRUCTURALLY depends on `filename` — a GENUINE PLACEHOLDER
 * pending entry's own `sourceFile`, or a pending entry's own SELF-REFERENCING `orphanLatchFiles` (its own
 * `sourceFile` IS `filename`, which is ALSO folded into its own `orphanLatchFiles`) — independent of
 * `filename`'s own CONTENT. Deliberately narrower than, and never a substitute for,
 * {@link physicalOwnerRepoPaths} (which also covers an active entry's own armed-key/fresh-write-target
 * claim): this check exists specifically so a content-containment proof (e.g.
 * {@link markedFinalFullyCoveredByClear}) can safely bypass THAT aspirational-claim half, while NEVER
 * bypassing this one.
 *
 * @decision sha:5477a9fc (95ea8d3f, Round 2) — a corrupt/unparsable latch can be diverted ONCE PER CLAIMANT (card
 * 882d6cff); a prior round's own proven-coverage override skipped `physicalOwnerRepoPaths` entirely and
 * destroyed a sibling claimant's only backing as collateral. See the decision record.
 *
 * @decision sha:5477a9fc (95ea8d3f, Round 2, correction) — the `sourceFile` half is gated on `entry.placeholder`: an
 * EVICTED, non-placeholder entry's own `sourceFile` can be a purely DEFENSIVE INFERENCE (card d163aef5
 * round 3) with its REAL backing already verified safely elsewhere. See the decision record.
 *
 * @decision sha:5477a9fc (95ea8d3f, Round 3 — SUPERSEDES Round 2's "any orphanLatchFiles" wording) — an
 * `orphanLatchFiles` hit counts ONLY when that SAME entry's own `sourceFile` also equals `filename`
 * (self-reference) — never a DIFFERENT entry merely LISTING `filename` (`9cabd143`'s forbidden shape).
 */
function survivingSharedClaimRepoPaths(filename: string): string[] {
  const owners = new Set<string>();
  for (const p of pendingUnresolvedQuarantines) {
    if (p.sourceFile === filename && p.entry.placeholder) owners.add(p.entry.repoPath);
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (p.sourceFile === filename && p.entry.orphanLatchFiles?.includes(filename)) owners.add(p.entry.repoPath);
  }
  return [...owners];
}

/** Unlink a quarantine latch file — `true` for a genuine success or ENOENT (nothing
 *  left to remove either way), `false` for any other error (an EPERM/EBUSY-shaped failure). */
function unlinkLatchFileConfirmed(filename: string, why = "no remaining quarantine entry references it"): boolean {
  try {
    fs.unlinkSync(path.join(MERGE_QUARANTINE_DIR, filename));
    // eslint-disable-next-line no-console
    console.log(`[merge-quarantine] deleted orphan latch ${filename} — ${why}.`);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * `safe: true` iff `orphanFile`'s on-disk content holds no token this clear doesn't already account for.
 * DELIBERATELY diverges from {@link markedFinalFullyCoveredByClear}'s polarity on a read/parse failure:
 * that helper guards a `keptUnreadableLatchFiles`-marked file that might be a real foreign occupant's
 * precious content, so "cannot prove" there must mean keep. An orphan file reaching this check was never
 * marked that way — it is either genuinely corrupt debris PASS 2 defensively fanned into every registered
 * repo "in case it's theirs" (no `repoPath` can ever be parsed back out of it, so there is nothing real to
 * lose by deleting it), or a real, readable, FOREIGN record this process never raised and does not own.
 * Only the second case is gated on `candidateTokens`; the first stays trivially safe to delete, exactly as
 * before this check existed — tests (J)/(Z1)/(Z1-route) in merge-quarantine-clear-by-path.mjs depend on
 * corrupt, fully-unreferenced debris still being swept, and would regress under the other helper's polarity.
 *
 * A record carrying every field PASS 1 requires to arm it as a REAL quarantine (`repoPath`/`branch`/
 * `reason`, all strings — the same strict check PASS 1/1b/safety-tmp recovery use) is never trivially
 * safe to delete just because it currently holds ZERO tokens: `protectOccupantContentBeforeDelete`'s own
 * `rawTokens.length === 0` branch persists this exact shape with a placeholder rather than discarding it,
 * and {@link reenterMergeQuarantinesAtBootImpl}'s own PASS 1 would arm it as a real, enforced quarantine
 * on the very next boot — deleting it here would be fail-OPEN on a genuine, legacy-shaped quarantine.
 *
 * `parsedRepoPath` (set whenever the content parses with a string `repoPath`, regardless of `safe`) lets
 * a caller that KEEPS the file report WHO it's keeping it for, instead of a silent/unattributed keep.
 *
 * @decision f2cc5f18 — see the decision record.
 */
/**
 * @decision 5d0820c7 — SUPERSEDES the narrow `ArmableOrphanRecord` shape 1dd00dca/028837ad established
 * here: {@link orphanSweepSafeToDelete} now hands forward a FULL {@link MergeQuarantineEntry}, built via
 * {@link latchEntryFromParsedRecord} (702b4241's own second caller), never a hand-mirrored interface.
 */

// @decision 21ec39e5 (round 2) — `readFailed` is the ONLY reliable read-failure signal; never infer it
// from `!parsedRepoPath` alone (a readable record lacking a string `repoPath` also hits that case).
function orphanSweepSafeToDelete(orphanFile: string, candidateTokens: string[]): { safe: boolean; parsedRepoPath?: string; readFailed?: true; armable?: MergeQuarantineEntry; unarmablePlaceholder?: MergeQuarantineEntry } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, orphanFile), "utf8");
  } catch (e) {
    // ENOENT: nothing to lose. Any other failure (EACCES/EBUSY/...): cannot prove — keep, and say so.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { safe: true };
    return { safe: false, readFailed: true };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { safe: true }; } // genuinely corrupt debris — nothing real to lose
  if (!isReadableLatchRecord(parsed)) return { safe: true }; // e.g. the bare literal `null` — same "nothing real" case
  const parsedRepoPath = typeof parsed.repoPath === "string" ? parsed.repoPath : undefined;
  // @decision 8bc779f0 (round 3) — scope the clearedTokens half to `parsedRepoPath` (this orphan's OWN
  // identity, can genuinely differ from the clearer's own) — `undefined` fails CLOSED (never accounted-for).
  // @decision d5d705f5 (M2 follow-up) — never let this memo cell outlive this one synchronous frame;
  // share it between this read and the `.every()` below, never recompute separately for each.
  const identityMemo: IdentityGateMemo = {};
  const { raw: onDiskTokens, surviving } = readSurvivingOnDiskTokens(parsed, parsedRepoPath, identityMemo);
  const armableByPass1 = parsedRepoPath !== undefined && typeof parsed.branch === "string" && typeof parsed.reason === "string";
  // Carried whenever the record is genuinely armable, regardless of `safe` — so the one consumer that
  // reads this on a `!safe` keep never needs a second read/parse of this same file. `tokens` is the
  // SURVIVING set; a tokenless-but-armable record mints a fresh token (mirrors `latchEntryFromParsedRecord`).
  //
  // Deliberately the RAW `surviving` set, never subtracted by the caller's own `candidateTokens`. Round 2
  // tried that subtraction and it durably SPLIT T's in-process state from what a reboot would re-derive:
  // tombstones are IDENTITY-scoped, so a token subtracted here still sits, un-accounted-for, in O's own
  // on-disk bytes (never touched), and the next boot's fresh process (no tombstones carried over) re-arms
  // T with EVERY on-disk token — resurrecting exactly what the in-process clear just lifted.
  // @decision 1dd00dca (Round 3) — this arm must mirror what the next boot's own PASS 1 would arm from
  // the SAME bytes; never subtract a token here that boot would still see on disk.
  // @decision 5d0820c7 — carry every field PASS 1 would construct from these SAME bytes, via
  // `latchEntryFromParsedRecord` (never a third hand-mirrored field list — Lesson 277).
  let armable: MergeQuarantineEntry | undefined = armableByPass1
    ? {
        ...latchEntryFromParsedRecord(parsed as Record<string, unknown> & { repoPath: string; branch: string; reason: string }),
        tokens: surviving.length > 0 ? surviving : [randomUUID()],
        placeholder: isPlaceholderEntryShape(parsed) ? true : undefined,
      }
    : undefined;
  // @decision 5d0820c7 (round 2 fix) — `orphanFile` can be a `.json.tmp-<pid>-<hex>` tmp residue too
  // (this function is also called from the tmp sweep); derive its hash PASS 1b's own way (~:9257), never
  // the orphan-only `.slice(0, -".json".length)` form, which is garbage for a tmp filename.
  const provenanceHash = orphanFile.includes(".json.tmp-") ? orphanFile.slice(0, orphanFile.indexOf(".json.tmp-")) : orphanFile.slice(0, -".json".length);
  if (armable && detectUnknownProvenance(armable, provenanceHash)) {
    armable = { ...armable, provenanceUnknown: true };
  }
  if (armableByPass1 && onDiskTokens.length === 0) return { safe: false, parsedRepoPath, armable }; // genuine, legacy-shaped, PASS 1 would re-arm it — never delete
  const accountedFor = new Set(candidateTokens);
  const safe = onDiskTokens.every((t) => accountedFor.has(t) || tokenTombstonedForIdentity(t, parsedRepoPath, identityMemo));
  // @decision 63569b55 — the in-memory placeholder SALVAGES the file's own tokens (boot mints a fresh one);
  // a fresh token could never cover the kept file, so clearing would reboot-split. No token ⇒ no placeholder.
  const unarmablePlaceholder: MergeQuarantineEntry | undefined = !armableByPass1 && !safe && parsedRepoPath !== undefined && path.isAbsolute(parsedRepoPath) && surviving.length > 0
    ? {
        repoPath: parsedRepoPath, branch: PLACEHOLDER_BRANCH_CORRUPT,
        reason: `a kept, UNARMABLE quarantine tmp residue (${orphanFile}) whose content names this repo — fail-closed in this process too, mirroring what the next boot arms from the same bytes (0f58a09a)`,
        enteredAt: Date.now(), tokens: [...surviving], placeholder: true,
      }
    : undefined;
  return { safe, parsedRepoPath, armable, ...(unarmablePlaceholder ? { unarmablePlaceholder } : {}) };
}

/**
 * Arm `basename`'s already-proven-foreign, already-proven-uncovered content in memory, for THIS PROCESS
 * ONLY, when (and only when) `repoPath`'s own identity is not already enforced anywhere this process can
 * see right now. "Already enforced" is answered by {@link stillBlockedEntryFor} — a PURE mirror of the
 * SAME lookup order {@link assertRepoNotQuarantined}'s own {@link resolveQuarantineFor} uses — so this
 * never arms a second, competing representation for an identity (or for a canonical key) enforcement
 * already treats as blocked; it only closes the ONE gap card 1dd00dca names: an identity
 * `resolveQuarantineFor` would otherwise answer `undefined` for, purely because nothing durable happened
 * to persist it this boot.
 *
 * NEVER touches disk — `basename` is left exactly as the caller already decided to keep it; the next
 * boot's own PASS 1 reads the identical bytes and arms `repoPath` exactly as it does today, so there is
 * nothing here for PASS 1 to double-arm or double-count. Deliberately narrow: no degraded-collision
 * union/eviction dance (that machinery, in `reenterMergeQuarantinesAtBootImpl`'s own closures, is
 * boot-scoped and six-plus Code Review rounds deep — replicating it here is out of scope). When
 * `stillBlockedEntryFor` finds ANYTHING — `repoPath`'s own representation, or a different identity
 * already occupying its canonical key — this is a no-op: today's keep-and-wait-for-the-next-boot
 * behavior, unchanged.
 *
 * The gate is {@link stillBlockedEntryFor} (a PURE peek), never the mutating {@link resolveQuarantineFor}/
 * {@link activeMergeQuarantineFor} — both can mutate state (lazy pending graduation, cross-tier sibling
 * absorption) as a side effect of being merely queried; calling one FROM INSIDE a clear's own sweep,
 * mid-decision, is exactly the mutation hazard decisions `4b6c8d24` and `2a169469` both warn against.
 * @decision 1dd00dca (Round 2, Code Review) — never swap this gate back to a mutating lookup.
 *
 * Call this SYNCHRONOUSLY, inline, from within the SAME keep-decision that just proved `basename` safe to
 * keep (never deferred to a later pass/loop) — Node's single-threaded, run-to-completion model is what
 * makes this race-free: nothing can observe or mutate `activeQuarantines`/`pendingUnresolvedQuarantines`
 * between this function's own `stillBlockedEntryFor` check and its own arm, because no `await`/timer/I/O
 * callback ever runs in between.
 *
 * @decision 1dd00dca — never replicate the boot-only degraded-collision union/eviction dance for the
 * PRIMARY key here; an already-enforced identity or an occupied primary key fails safe to a no-op, never
 * a union. (5d0820c7's own decision record covers the SECONDARY-key step it separately adds, below.)
 *
 * @decision 25d0d45b — `basenames`/`kind` are additive for the `.tmp-residue` twin; see the decision
 * record for why the pre-existing orphan caller stays byte-identical.
 *
 * @decision 5d0820c7 — `record` is the FULL {@link MergeQuarantineEntry} (Step A); every OTHER
 * informative key it carries is ALSO armed via {@link armQuarantineKey} directly, never PASS 1's own
 * freshness/eviction decision tree (Step B, below) — see the decision record for the full rationale.
 */
function armForeignOrphanContentInMemoryIfUnenforced(record: MergeQuarantineEntry, files: ReadonlyArray<{ basename: string; record: MergeQuarantineEntry }>, kind: "orphan" | "tmp-residue" = "orphan"): "armed-active" | "armed-pending" | "already-enforced" {
  if (stillBlockedEntryFor(record.repoPath) !== undefined) return "already-enforced";
  const basenames = files.map((f) => f.basename);
  let armedEntry: MergeQuarantineEntry = {
    ...record, orphanLatchFiles: [...new Set([...(record.orphanLatchFiles ?? []), ...basenames])],
  };
  const label = kind === "tmp-residue" ? "tmp residue" : "orphan latch";
  const basenameText = basenames.join(", ");
  const currentKey = canonicalRepoLockKey(record.repoPath);
  const resolvableNow = isRepoPathCurrentlyResolvable(record.repoPath);
  const result: "armed-active" | "armed-pending" = resolvableNow ? "armed-active" : "armed-pending";
  if (resolvableNow) {
    // `stillBlockedEntryFor` returning `undefined` above already proves `currentKey` is UNOCCUPIED in
    // `activeQuarantines` right now — see `activeMergeQuarantineForPeek`'s own lookup order (the same
    // tier chain `activeMergeQuarantineFor` itself uses): an occupied key, by ANY identity, always
    // returns something truthy, never `undefined`. So this `.set` can never clobber an existing occupant.
    armedEntry = { ...armedEntry, resolvedKey: currentKey, armedKeys: [currentKey] };
    activeQuarantines.set(currentKey, armedEntry);
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] arming ${record.repoPath} in memory, THIS PROCESS ONLY, straight from a kept ${label} (${basenameText}) whose own content this sweep just proved foreign and uncovered — enforced immediately rather than waiting for the next boot's PASS 1; ${basenameText} itself is left untouched on disk.`);
  } else {
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] arming ${record.repoPath} as a PENDING quarantine, THIS PROCESS ONLY (its path does not currently resolve), straight from a kept ${label} (${basenameText}) whose own content this sweep just proved foreign and uncovered; ${basenameText} itself is left untouched on disk.`);
  }
  // @decision 5d0820c7 — STEP B: arm every OTHER informative key `record` carries too. Threads
  // `armedKeys` through each call so every key ends up at the SAME object — mirrors PASS 1's own
  // "Thread the return value through both arms" note in its secondary-key loop.
  //
  // @decision 5d0820c7 (round 3) — decline for ANY different-identity occupant, fresh OR stale, never
  // gated on the occupant's own freshness (round 2 gated this on `isKeyVerifiedFor` and still corrupted
  // on a stale occupant) — see the decision record's own Round 3 section for the named residual.
  const armSecondaryKeys = (startEntry: MergeQuarantineEntry, keySource: MergeQuarantineEntry): MergeQuarantineEntry => {
    let entry = startEntry;
    for (const key of secondaryKeysToAttempt(keySource, currentKey)) {
      if (resolvableNow) {
        const occupant = activeQuarantines.get(key);
        if (occupant && directPathIdentity(occupant.repoPath) !== directPathIdentity(record.repoPath)) {
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] ${record.repoPath}'s own kept ${label} (${basenameText}) names a secondary key already occupied by a different identity (${occupant.repoPath}) — declining the secondary arm at this key (round 3: regardless of whether that occupant is itself still fresh); ${occupant.repoPath}'s own entry is left completely untouched.`);
          continue;
        }
      }
      // @decision 1de37538 — mirror PASS 1's own stamp before unioning cross-identity, via the SAME
      // shared predicates fed by the LIVE provider (never a boot snapshot). See the decision record for
      // why this never fires on the `resolvableNow` branch (declined above) — only the unresolvable one.
      const priorAtKey = activeQuarantines.get(key);
      if (priorAtKey && directPathIdentity(priorAtKey.repoPath) !== directPathIdentity(entry.repoPath)) {
        const liveRegistered = liveRegisteredRepoPaths();
        if (secondaryArmClaimsADifferentRegisteredIdentitysKey(entry, key, false, liveRegistered)
          || priorHoldsKeyViaNonFreshClaimOnADifferentRegisteredIdentity(priorAtKey, key, liveRegistered)) {
          entry = { ...entry, provenanceUnknown: true };
        }
      }
      entry = armQuarantineKey(activeQuarantines, key, entry);
    }
    return entry;
  };
  if (resolvableNow) {
    armedEntry = armSecondaryKeys(armedEntry, record);
    return result;
  }
  // @decision 4c7e0ed0 — ONE pending entry per physical file seeded with its own tokens (a shared secondary
  // key still unions same-identity entries via armQuarantineKey, as boot does); never the identity-wide
  // union pushed under `basenames[0]`, or id-route and partial-clear behaviour diverge from a reboot.
  // @decision 5d0820c7 — each push is deferred until AFTER that file's own secondary-key loop, using the
  // FINAL (possibly-unioned) object — mirrors PASS 1's own degraded-entry secondary-key loop.
  for (const f of files) {
    // Keeps the arm's own self-reference (028837ad's reduce-write persists it) — this file's ONLY, never the
    // siblings' (they each get their own entry).
    const perFile = { ...f.record, orphanLatchFiles: [...new Set([...(f.record.orphanLatchFiles ?? []), f.basename])] };
    pendingUnresolvedQuarantines.push({ entry: armSecondaryKeys(perFile, f.record), sourceFile: f.basename });
  }
  return result;
}

/**
 * Delete `filename` (a basename under {@link MERGE_QUARANTINE_DIR}) from disk IFF it is not NEEDED by any
 * remaining entry — ACTIVE or PENDING. "Needed" is checked two ways: (1) some surviving entry's own
 * `orphanLatchFiles` still lists `filename` (the ordinary orphan-reference case), or (2) `filename` is
 * owned by a surviving entry — see {@link physicalOwnerRepoPaths}. Call this ONLY after the caller has
 * already removed whatever entry/entries it is in the process of clearing from
 * `activeQuarantines`/`pendingUnresolvedQuarantines`, so "remaining" genuinely excludes them — never
 * before. Use this for a TRUE orphan-reference file (one NOT being removed as part of clearing the entry
 * that names it); for an entry's OWN file, use {@link sweepOwnLatchFileUnlessOwnedElsewhere} instead —
 * see that function's own doc for why the two must never be conflated. `candidateTokens` must be every
 * token the CALLER's own clear is lifting right now, captured before any mutation — see {@link
 * orphanSweepSafeToDelete}.
 *
 * @decision 6237bef6 — shared by every orphan-latch sweep (active-entry clear AND every pending-entry
 * clear) so "still referenced" always means the same thing. See the decision record for the gap this
 * closes and why checking only one of active/pending is wrong.
 *
 * @decision 9cabd143 — never drop check (2): a filename's deterministic hash can be legitimately
 * reclaimed by its own rightful repo after being fanned out as someone else's orphan reference. See the
 * decision record for the fail-open repro this closes.
 *
 * @decision f2cc5f18 — before this, deletion here never read the file's own content
 * at all: an unreferenced orphan holding a real, FOREIGN token nothing in memory currently owns was
 * destroyed unconditionally. See the decision record.
 */
/**
 * @decision 0a783fb2 (Code Review 47289f8d, MAJOR) — `excludeIdentities` drops any
 * candidate referencer sharing an identity with the clear CURRENTLY IN PROGRESS — a same-identity record
 * is never a "co-occupant"; see the decision record's own section for the self-reference bug this closes.
 *
 * @decision 9f387d7e — never arm or classify a `"foreign"` outcome here; {@link sweepOrphanLatchFilesUnioned}
 * — the ONLY caller — is where that must happen, batched by identity.
 */
function orphanLatchFileSweepDecision(filename: string, candidateTokens: string[], excludeIdentities?: ReadonlySet<string>):
  | { outcome: "deleted" }
  | { outcome: "unlink-failed" }
  | { outcome: "referenced"; referencingRepoPaths: string[] }
  | { outcome: "own-content" }
  | { outcome: "unattributed" }
  | { outcome: "foreign"; repoPath: string; armable?: MergeQuarantineEntry } {
  // @decision 63e49ee2 (round 3) — a read-failure-kept file has no identity to attribute; keep it with
  // no referencing repoPath, never gated on `orphanLatchFiles`/`physicalOwnerRepoPaths` alone.
  if (keptUnreadableLatchFiles.has(filename)) return { outcome: "unattributed" };
  const referencingRepoPaths = new Set<string>();
  for (const e of activeQuarantines.values()) {
    if (excludeIdentities?.has(directPathIdentity(e.repoPath))) continue;
    if (e.orphanLatchFiles?.includes(filename)) referencingRepoPaths.add(e.repoPath);
  }
  for (const p of pendingUnresolvedQuarantines) {
    if (excludeIdentities?.has(directPathIdentity(p.entry.repoPath))) continue;
    if (p.entry.orphanLatchFiles?.includes(filename)) referencingRepoPaths.add(p.entry.repoPath);
  }
  for (const rp of physicalOwnerRepoPaths(filename)) {
    if (excludeIdentities?.has(directPathIdentity(rp))) continue;
    referencingRepoPaths.add(rp);
  }
  if (referencingRepoPaths.size > 0) return { outcome: "referenced", referencingRepoPaths: [...referencingRepoPaths] };
  const safety = orphanSweepSafeToDelete(filename, candidateTokens);
  if (!safety.safe) {
    // @decision 2dd97aaa — a `parsedRepoPath` sharing `excludeIdentities`' own identity is the clearer's
    // OWN stale content, never a true foreign claimant — never report it as a content-kept claimant here,
    // not just exclude it from the referencer scan above.
    const ownContent = !!safety.parsedRepoPath && !!excludeIdentities?.has(directPathIdentity(safety.parsedRepoPath));
    if (ownContent || !safety.parsedRepoPath) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] keeping orphan latch ${filename} UNTOUCHED (left stale) — no surviving entry references it, but its own on-disk content could not be positively proven to hold only token(s) this clear already accounts for; fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.`);
      return { outcome: ownContent ? "own-content" : "unattributed" };
    }
    // @decision 9f387d7e — NEITHER armed NOR classified here: see this function's own doc. The caller
    // (`sweepOrphanLatchFilesUnioned`) arms this identity — unioned with every sibling orphan ref of the
    // SAME identity in its own batch — and classifies/logs the final disposition only AFTER that arm runs.
    return { outcome: "foreign", repoPath: safety.parsedRepoPath, armable: safety.armable };
  }
  // @decision 59f4ebe8 — a failed unlink IS a write failure (3d4467cf): never report "deleted" for a file
  // that is still physically there; the caller folds "unlink-failed" into its own write-failure signal.
  if (!unlinkLatchFileConfirmed(filename)) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] orphan latch ${filename} could not be CONFIRMED removed (an EPERM/EBUSY-shaped unlink failure) — it may still physically hold tokens this clear meant to remove; treated as a write failure by every caller that tracks one.`);
    return { outcome: "unlink-failed" };
  }
  return { outcome: "deleted" };
}

/**
 * Run {@link orphanLatchFileSweepDecision} over a whole set of orphan-latch basenames, in order, THEN arm
 * each distinct FOREIGN identity exactly once (unioned across every orphan ref of that identity in THIS
 * call) before classifying/logging the final disposition — the orphan twin of
 * {@link sweepTmpResidueForHashIfUnreferenced}'s own 25d0d45b union (merge-quarantine.ts ~:5774-5867:
 * collect per identity into `armableByIdentity`, arm once per identity after the loop, classify after
 * the arm phase). Still race-free: everything below runs in ONE synchronous call — no `await`/timer/I/O
 * callback runs between any two files — and nothing here can throw: `orphanLatchFileSweepDecision`'s own
 * on-disk read is already try/caught inside {@link orphanSweepSafeToDelete} (ENOENT/EACCES/corrupt-JSON
 * all return normally), and every step after it (`unionQuarantineEntries`, `classifyKeptRepoPath`,
 * `armForeignOrphanContentInMemoryIfUnenforced`) is pure in-memory Map/object work.
 *
 * `deleted`/`own-content`/`unattributed` outcomes need no further work here — the decision call already
 * unlinked (deleted) or logged (own-content/unattributed) them; `own-content` and `unattributed` both
 * fold into `anyUnattributed`, mirroring {@link foldOrphanSweepResult}'s own pre-9f387d7e fold (an
 * ownContent keep was never named as a content-kept claimant, but still surfaced as SOMETHING kept).
 *
 * @decision 9f387d7e — every call site routes through this ONE helper; never re-copy its
 * `armableByIdentity`-bucket-then-arm-once shape into a new call site's own loop.
 */
function sweepOrphanLatchFilesUnioned(files: Iterable<string>, candidateTokens: string[], excludeIdentities?: ReadonlySet<string>): {
  referencingRepoPaths: Array<{ repoPath: string; sourceFile: string }>;
  contentKept: Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }>;
  anyUnattributed: boolean;
  unlinkFailed: boolean;
  unlinkFailedFiles: string[];
} {
  const referencingRepoPaths: Array<{ repoPath: string; sourceFile: string }> = [];
  const contentKept: Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }> = [];
  let anyUnattributed = false;
  let unlinkFailed = false;
  const unlinkFailedFiles: string[] = [];
  const armableByIdentity = new Map<string, { record: MergeQuarantineEntry; basenames: string[]; files: Array<{ basename: string; record: MergeQuarantineEntry }> }>();
  const deferredForeign: Array<{ repoPath: string; sourceFile: string }> = [];
  for (const f of files) {
    const decision = orphanLatchFileSweepDecision(f, candidateTokens, excludeIdentities);
    if (decision.outcome === "referenced") {
      for (const rp of decision.referencingRepoPaths) referencingRepoPaths.push({ repoPath: rp, sourceFile: f });
    } else if (decision.outcome === "own-content" || decision.outcome === "unattributed") {
      anyUnattributed = true;
    } else if (decision.outcome === "unlink-failed") {
      // @decision 59f4ebe8 — kept-but-nameless (like `unattributed`) AND a write failure.
      anyUnattributed = true;
      unlinkFailed = true;
      unlinkFailedFiles.push(f);
    } else if (decision.outcome === "foreign") {
      deferredForeign.push({ repoPath: decision.repoPath, sourceFile: f });
      if (decision.armable) {
        const identity = directPathIdentity(decision.repoPath);
        const bucket = armableByIdentity.get(identity);
        if (bucket) { bucket.basenames.push(f); bucket.files.push({ basename: f, record: decision.armable }); bucket.record = unionQuarantineEntries(bucket.record, decision.armable); }
        else armableByIdentity.set(identity, { record: decision.armable, basenames: [f], files: [{ basename: f, record: decision.armable }] });
      }
    }
    // "deleted": nothing more to do — already unlinked by the decision call above. ("unlink-failed" is
    // folded above: kept-but-nameless AND a write failure.)
  }
  // @decision 9f387d7e — arm each identity ONCE here, with the union collected above, never per-file
  // inline inside the loop above.
  for (const [, bucket] of armableByIdentity) {
    const armResult = armForeignOrphanContentInMemoryIfUnenforced(bucket.record, bucket.files, "orphan");
    if (armResult === "already-enforced") {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] ${bucket.record.repoPath}'s own kept orphan latch (${bucket.basenames.join(", ")}) was NOT armed in memory — that identity, or its own canonical key, is already enforced elsewhere in this process.`);
    }
  }
  // @decision 9f387d7e — classify AFTER the whole arm phase above, mirroring
  // `sweepTmpResidueForHashIfUnreferenced`'s own `deferredAttributedKept` loop: the final disposition
  // (armed-and-blocked vs content-kept) isn't knowable from this file's own armable-ness alone — a
  // sibling orphan of the SAME identity, armed earlier in this same batch, can already have enforced it.
  for (const { repoPath, sourceFile } of deferredForeign) {
    const classification = classifyKeptRepoPath(repoPath, sourceFile);
    if (classification.live) {
      referencingRepoPaths.push({ repoPath, sourceFile });
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] orphan latch ${sourceFile} stays on disk, unreferenced by itself — its own content for '${repoPath}' is ARMED and enforced in this process; reported as a genuine blocked co-occupant, not a content-only keep.`);
    } else {
      contentKept.push({ repoPath, sourceFile, ...(classification.blockedBy ? { blockedBy: classification.blockedBy } : {}) });
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] keeping orphan latch ${sourceFile} UNTOUCHED (left stale) — no surviving entry references it, but its own on-disk content could not be positively proven to hold only token(s) this clear already accounts for (its own parsed content names repoPath '${repoPath}'); fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.${classification.blockedBy ? ` Its own content stays on disk and arms at the next boot; it is refused right now by a DIFFERENT identity's own entry (${classification.blockedBy.repoPath}) — clearing THAT identity does not release this one.` : ""}`);
    }
  }
  return { referencingRepoPaths, contentKept, anyUnattributed, unlinkFailed, unlinkFailedFiles };
}

/**
 * Fold ONE {@link sweepOwnLatchFileUnlessOwnedElsewhere}-shaped result into a caller's own running kept
 * state — shared by every own-latch-sweep call site (every orphan-sweep call site now goes through
 * {@link sweepOrphanLatchFilesUnioned} instead, which does its own, equivalent folding internally).
 *
 * @decision 0a783fb2 — one helper for every orphan-sweep call site, so a TRUE
 * in-memory referencer, a CONTENT-parsed repoPath (no live entry — never folds into
 * `stillBlockedCoOccupants`), and a fully UNATTRIBUTED keep can never again drift between sites.
 *
 * `referencingRepoPaths` are true referencers — fold them into whatever `stillBlockedCoOccupants`-
 * feeding map the caller already builds. `contentKept` is mutated in place (repoPath -> `sourceFile`).
 * `unattributed` is `true` iff `kept:true` with neither to name — OR it into `anyKeptUnattributed`.
 * Structurally accepts an `{kept, referencingRepoPaths}` result with no `contentKeptRepoPath` key at all
 * (e.g. {@link sweepOwnLatchFileUnlessOwnedElsewhere}'s own return — optional-property assignability).
 */
function foldOrphanSweepResult(
  result: { kept: boolean; referencingRepoPaths: string[]; contentKeptRepoPath?: string; blockedBy?: ContentKeptBlockedBy },
  sourceFile: string,
  contentKept: Map<string, string>,
  blockedByOut?: Map<string, ContentKeptBlockedBy>,
): { referencingRepoPaths: string[]; unattributed: boolean } {
  if (!result.kept) return { referencingRepoPaths: [], unattributed: false };
  if (result.referencingRepoPaths.length > 0) return { referencingRepoPaths: result.referencingRepoPaths, unattributed: false };
  if (result.contentKeptRepoPath) {
    contentKept.set(result.contentKeptRepoPath, sourceFile);
    if (result.blockedBy) blockedByOut?.set(result.contentKeptRepoPath, result.blockedBy);
    return { referencingRepoPaths: [], unattributed: false };
  }
  return { referencingRepoPaths: [], unattributed: true };
}

/**
 * Before {@link sweepTmpResidueForHashIfUnreferenced} unconditionally sweeps every `.tmp-<pid>` residue
 * matching `key`'s own hash, read each one's OWN on-disk content directly and durably protect it if it
 * belongs to a DIFFERENT, currently-UNRESOLVABLE identity than `clearIdentity` — mirrors
 * {@link protectDegradedOccupantBeforeDelete}'s content-aware protection for `final`, applied to tmp
 * residue instead. `sweepTmpResidueForHashIfUnreferenced`'s own ownership check only ever consults
 * `orphanLatchFiles`, never a tmp file's own on-disk identity — so an unresolvable occupant ARMED at
 * `key` (e.g. via its own tautological primary arm) WITHOUT ever having its content promoted/written
 * there (its `.tmp-<pid>` residue is its ONLY durable backing — {@link reenterMergeQuarantinesAtBootImpl}
 * never promotes a tmp residue for a repoPath that doesn't currently resolve) is otherwise destroyed as
 * pure collateral the instant a clear addressed at a wholly different identity sharing this exact key
 * runs its own, unrelated sweep.
 *
 * A currently-RESOLVABLE different occupant's leftover is deliberately EXCLUDED (today's existing,
 * legitimate stale-leftover-is-safe-to-overwrite case — mirrors {@link differentUnresolvableOccupantRepoPathAt}'s
 * own `protectResolvableToo: false` default), as is content that already names `clearIdentity` itself
 * (the clearer's own data, never foreign). A tmp file some SURVIVING entry's own `orphanLatchFiles`
 * already self-references is ALSO skipped — it is already exactly as protected as
 * {@link sweepTmpResidueForHashIfUnreferenced}'s own ownership check will honour, and re-protecting it
 * anyway would re-point that entry's own pending reference onto a brand-new filename for no reason,
 * silently changing its externally-visible latch id (card d2582692's own regression, caught by
 * `merge-quarantine-latch-id-collision.mjs` going red: clearing an unrelated sibling at the same key
 * changed Y's own already-correct clear-by-id).
 *
 * @decision d2582692 — see the decision record for the real repro this closes (a human REST clear of a
 * resolvable repo R whose own key is squatted, in-memory, by an unrelated unresolvable degraded occupant
 * D — clearing R used to silently destroy D's only durable copy as collateral).
 *
 * @decision 4900c365 (round 2) — a per-file FAILED protect no longer needs its own exclude-set plumbing:
 * {@link protectOccupantContentBeforeDelete} itself now self-owns a failed file via `orphanLatchFiles`,
 * which {@link sweepTmpResidueForHashIfUnreferenced}'s own EXISTING ownership check already honours.
 *
 * @decision 63e49ee2 (round 3) — a non-ENOENT READ failure here marks the basename in {@link
 * keptUnreadableLatchFiles} — never the round-1 exclude-set/`Set<string>` return, and never round 2's
 * identity-matchable pending stub. See the decision record.
 */
// @decision 1fea8b15 (round 2) — `ownTokensByFile` is PER-FILE, never a flat list: round 1's own flat
// `ownTokens: string[]` let a same-identity tmp's own tokens wrongly cover a DIFFERENT, foreign tmp
// sharing the same hash. The caller must apply each entry ONLY to its own named `sourceFile`'s check.
function protectForeignTmpResidueBeforeSweep(key: string, clearIdentity: string, liftedKeys: ReadonlySet<string> = new Set()): { kept: Array<{ repoPath: string; sourceFile: string }>; relocated: Array<{ repoPath: string; sourceFile: string }>; ownTokensByFile: Array<{ sourceFile: string; tokens: string[] }> } {
  // @decision 182c01cc (round 2, finding 1) — this loop's own protect call ALSO relocates a foreign
  // occupant; collect and return it, or a clear whose ONLY foreign content sat in a `.tmp-<pid>` residue
  // silently returns a bare success.
  //
  // @decision 182c01cc (round 4, CR3 MAJOR) — split {kept, relocated} like deleteMergeQuarantineLatchByKey's
  // own return — a double-fault here (the write-protecting-this-tmp-residue itself failed) means the tmp
  // residue SURVIVES at its OWN name, which is KEPT, never relocated.
  const relocated: Array<{ repoPath: string; sourceFile: string }> = [];
  const kept: Array<{ repoPath: string; sourceFile: string }> = [];
  const ownTokensByFile: Array<{ sourceFile: string; tokens: string[] }> = [];
  const prefix = `${quarantineHashForKey(key)}.json.tmp-`;
  let files: string[];
  try { files = fs.readdirSync(MERGE_QUARANTINE_DIR); } catch { return { kept, relocated, ownTokensByFile }; }
  for (const f of files) {
    if (!f.startsWith(prefix) || !isTmpResidueFilename(f, true)) continue;
    // @decision 63e49ee2 (round 3) — also honour the identity-less ownership set, never only
    // `orphanLatchFiles` — see {@link keptUnreadableLatchFiles}.
    const alreadyOwned = [...activeQuarantines.values()].some((e) => e.orphanLatchFiles?.includes(f))
      || pendingUnresolvedQuarantines.some((p) => p.entry.orphanLatchFiles?.includes(f))
      || keptUnreadableLatchFiles.has(f);
    if (alreadyOwned) continue;
    const tmpPath = path.join(MERGE_QUARANTINE_DIR, f);
    let raw: string;
    try {
      raw = fs.readFileSync(tmpPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        keptUnreadableLatchFiles.add(f);
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] could not read tmp residue ${f} (for a reason other than being missing) while clearing ${clearIdentity} — treating its ownership as UNKNOWN; it is marked kept in THIS PROCESS too, rather than assuming it is safe to delete.`);
      }
      continue; // gone (ENOENT), or unreadable but now marked kept above
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { continue; } // corrupt — nothing to protect
    if (!isReadableLatchRecord(parsed)) continue; // e.g. the bare literal `null`
    if (typeof parsed.repoPath !== "string") continue;
    if (directPathIdentity(parsed.repoPath) === clearIdentity) {
      // genuinely the clearer's own data — never foreign, so never protected here; report its own
      // tokens back, tagged to THIS exact file, so an identity-wide clear's trailing sweep can treat
      // them as accounted for ONLY when checking this same file — never any other file at this hash.
      ownTokensByFile.push({ sourceFile: f, tokens: readSurvivingOnDiskTokens(parsed, parsed.repoPath).surviving });
      continue;
    }
    if (isRepoPathCurrentlyResolvable(parsed.repoPath)) continue; // a resolvable leftover is safe to overwrite today
    const r = protectOccupantContentBeforeDelete(tmpPath, parsed.repoPath, clearIdentity, liftedKeys);
    if (r.persisted) (r.relocated ? relocated : kept).push(r.persisted);
    // @decision 1fea8b15 — a successful relocate never self-references `f` anywhere; unlink it here
    // (92c645cc's own rule) or the trailing content-checked sweep keeps it forever as a needless duplicate.
    if (r.ok && r.relocated) { try { fs.unlinkSync(tmpPath); } catch { /* best-effort; a leftover duplicate is harmless */ } }
  }
  return { kept, relocated, ownTokensByFile };
}

/**
 * The shape every genuine `.json.tmp-<pid>[-hex]` residue filename takes, regardless of which hash it is
 * filed under — factored out so a cross-hash scan can recognise a residue candidate anywhere in
 * {@link MERGE_QUARANTINE_DIR}, not just one matching a specific call's own hash prefix.
 *
 * @decision f8e11853 — used ONLY by {@link sweepTmpResidueForHashIfUnreferenced}'s own cross-hash branch.
 */
const TMP_RESIDUE_FILENAME_RE = /\.json\.tmp-\d+(-[0-9a-f]+)?$/;

/**
 * THE one predicate for "is this filename a tmp residue Loom itself could have written" — boot's tmp
 * collection, the cross-hash scan and the same-hash scans all route through it, so a hand-placed name
 * such as `<hash>.json.tmp-foo` is ignored identically in-process and after a reboot (parity for the
 * ORDINARY shape).
 *
 * `includeSafetyTmp` is for the SAME-hash scans (and the physical-record re-verification) only. A
 * `.tmp-safety-<pid>-<hex>` residue (see {@link SAFETY_TMP_RE}) is armed BY CONTENT at boot, in a pass of
 * its own disjoint from the ordinary shape, so the same-hash scans keep treating it as a candidate. The
 * cross-hash loop deliberately EXCLUDES it (`includeSafetyTmp=false`; f8e11853's Do-not list) — do not
 * widen it.
 */
function isTmpResidueFilename(f: string, includeSafetyTmp = false): boolean {
  return TMP_RESIDUE_FILENAME_RE.test(f) || (includeSafetyTmp && SAFETY_TMP_RE.test(f));
}

/**
 * `repoPath`'s own freshly-recomputed {@link canonicalRepoLockKey}, or `undefined` when the walk itself
 * throws — e.g. a `repoPath` value `path.resolve` rejects outright (a NUL byte), or a transient I/O error
 * on an unreachable network path. Never throws.
 *
 * @decision f8e11853 — the ONLY gate letting a cross-hash tmp residue enter
 * {@link sweepTmpResidueForHashIfUnreferenced}'s own decision pipeline; an unclassifiable file is left
 * completely untouched — never guessed into a delete, an arm, or a content-kept disclosure.
 */
function canonicalKeyOrUndefined(repoPath: string): string | undefined {
  try { return canonicalRepoLockKey(repoPath); } catch { return undefined; }
}

/**
 * The repoPaths of every in-memory entry (active or pending) whose `orphanLatchFiles` names `f` — the
 * ownership signal the tmp-residue sweep keeps a file on. No I/O.
 *
 * @decision 882d6cff (Follow-up c755eac8) — the ONE copy: the sweep and the graduated-clear shared-latch
 * disclosure both call it, so they cannot drift on who owns a residue.
 */
function orphanLatchFileOwners(f: string): Set<string> {
  const owners = new Set<string>();
  for (const e of activeQuarantines.values()) if (e.orphanLatchFiles?.includes(f)) owners.add(e.repoPath);
  for (const p of pendingUnresolvedQuarantines) if (p.entry.orphanLatchFiles?.includes(f)) owners.add(p.entry.repoPath);
  return owners;
}

/**
 * The repoPaths of every SURVIVING pending entry whose own `sourceFile` IS `f`, skipping identities in
 * `exempt` (the identity this call is clearing/writing: its own stale pending entry must never keep the
 * residue the call exists to sweep). No I/O. The tmp-residue twin of the pending half of
 * {@link physicalOwnerRepoPaths}.
 *
 * @decision c4f0d786 — a sibling's pending `sourceFile` keeps a shared tmp residue; do not fold this into orphanLatchFileOwners.
 */
function pendingSourceFileOwners(f: string, exempt: ReadonlySet<string> | undefined, exemptEntries?: ReadonlySet<PendingUnresolvedQuarantine>): Set<string> {
  const owners = new Set<string>();
  for (const p of pendingUnresolvedQuarantines) {
    if (p.sourceFile !== f) continue;
    if (exemptEntries?.has(p)) continue;
    if (exempt?.has(directPathIdentity(p.entry.repoPath))) continue;
    owners.add(p.entry.repoPath);
  }
  return owners;
}

/**
 * The `.json.tmp-<pid>` twin of {@link orphanLatchFileSweepDecision}'s check (1) — deletes every tmp
 * residue file for `hash` EXCEPT one whose EXACT filename a surviving entry's own `orphanLatchFiles` still
 * lists, keeping (and reporting) that one instead. The ownership scan is NOT entry-scoped: it checks
 * `activeQuarantines` as a whole, so the ENTRY whose own key `hash` is — the one actually being
 * written/cleared/superseded at THIS call — gets NO special EXCLUSION from it either (round 4, Code
 * Review `18485645`, correcting an earlier false claim that it was always exempt). If that entry's OWN
 * `orphanLatchFiles` self-references a same-hash tmp (e.g. a stale source folded in by an EARLIER failed
 * graduation), this call sees it as "owned" by that still-armed entry and KEEPS it — a BENIGN keep: the
 * same file is swept once that entry is later FULLY cleared (`clearMergeQuarantineByKey` folds
 * `orphanLatchFiles` into its own sweep once nothing is left to re-arm it), never resurrected, never
 * mistakenly kept forever. Only a filename NEITHER a different surviving entry's cross-reference NOR this
 * same entry's own self-reference names is genuinely swept at THIS call.
 *
 * Used by every call site a same-hash tmp residue can be swept from — FIVE, not four (this doc comment
 * once missed one; card 25d0d45b): `clearMergeQuarantineLatchFile`'s raw "no entry matches this id"
 * fallback AND its own matched-pending branch (card c0be9bf9/9cabd143), `deleteMergeQuarantineLatchByKey`'s
 * own legitimate-clear sweep, `writeMergeQuarantineLatch`'s `sweepOtherTmpsOnSuccess` path, and
 * `clearMergeQuarantineByToken`'s own partial-clear branch (round 4) — PLUS, since card 7aa9c406, three
 * pending-tier clears reaching it through {@link sweepTmpResidueForClearedPendingEntries} (one call per
 * distinct own-latch hash): `clearMergeQuarantineByKey`'s pending loop, `tryClearMergeQuarantineByOwnIdentity`'s
 * pending branch and `clearTokenFromPendingIndices`' remove branch. Re-grep before trusting this list.
 *
 * @decision be79f4d5 (round 3) — call THIS at every site that sweeps a same-hash tmp, never an
 * unconditional-by-hash delete. RETRACTED: an earlier "leaves residue behind forever" rationale was
 * never true (a kept file sweeps once its owner clears).
 *
 * @decision 4900c365 (round 2) — this check, unmodified, is ALSO what keeps a FAILED {@link
 * protectOccupantContentBeforeDelete} copy alive — that function self-references a failed file into a
 * pending record's own `orphanLatchFiles`, so every call site finds it owned, not just the failing one.
 *
 * @decision 63e49ee2 (round 2) — a read-failure tmp residue is now protected by this function's own
 * EXISTING, unmodified ownership check (no `excludeFilenames` param needed). See the decision record.
 *
 * @decision 21ec39e5 (round 2) — `candidateTokens` is a REQUIRED param (an earlier optional-param shape
 * once silently widened an untouched call site). See the decision record for the full rationale.
 *
 * @decision 1fea8b15 (round 2) — the earlier `{mode:"unconditional-owner-protected"}` escape hatch is
 * REMOVED: every production call site had already migrated to content-checked coverage, so there was no
 * caller left to justify keeping an uncovered, no-content-check deletion path alive.
 *
 * @decision 25d0d45b — `excludeIdentities` gates the in-memory ARM this card adds, never the unlink/
 * ownership decisions `4900c365` already covers. See the decision record.
 */
// @decision 182c01cc (round 4) — `keptEntries` ALSO names each kept repoPath's own EXACT tmp filename
// (additive; see the decision record's "Round 4" section for why `referencingRepoPaths` alone can't
// build a real `{id}` route).
// @decision 656fdf39 (CR 66fad7ed round 2) — `clearedEntry`, when passed, lets a marked same-hash tmp
// residue re-ingest (iff it is still a bare placeholder — see reconcileClearedEntryIfPlaceholder's own
// doc) and discharge once its own content is proven fully covered — never an identity-only shortcut.
// @decision 656fdf39 (CR d1e02886 round 3/4) — `identityWideHumanClear`: the re-ingest below only ever
// fires when the caller is one of the three identity-wide human clear routes. REQUIRED (round 4) —
// mirrors `deleteMergeQuarantineLatchByKey`'s own required param; every caller decides explicitly.
// @decision 1fea8b15 (round 2) — `ownIdentityTokensByFile` is REQUIRED too (pass `[]` where not
// applicable): each entry's own tokens apply ONLY when checking that EXACT `sourceFile`, never any other.
// @decision 25d0d45b — `excludeIdentities` is OPTIONAL (mirrors `orphanLatchFileSweepDecision`'s
// own shape): every pre-existing call site that never risks resurrecting its own just-cleared identity
// (the entry stays active/pending through this call, so `stillBlockedEntryFor` already no-ops on it)
// passes nothing; only a call site whose own identity may have ALREADY been fully removed from
// `activeQuarantines`/`pendingUnresolvedQuarantines` by the time this runs needs to pass one.
// @decision f8e11853 — `freedKeys` is OPTIONAL, passed ONLY by a call site that genuinely frees a key
// before this runs; every other call site passes nothing and is byte-identical to before this card. See
// the decision record's own call-site census.
// @decision cdcd55c2 — now a SET so the id-addressed PENDING-tier clear (which frees its entries' keys)
// reuses the same cross-hash selection; the relevance predicate is the only thing that widened.
function sweepTmpResidueForHashIfUnreferenced(hash: string, candidateTokens: string[], clearedEntry: MergeQuarantineEntry | undefined, identityWideHumanClear: boolean, ownIdentityTokensByFile: ReadonlyArray<{ sourceFile: string; tokens: string[] }>, excludeIdentities?: ReadonlySet<string>, freedKeys?: ReadonlySet<string>, ownIdentityExempt?: ReadonlySet<string>, exemptPendingEntries?: ReadonlySet<PendingUnresolvedQuarantine>): { kept: boolean; referencingRepoPaths: string[]; keptEntries: Array<{ repoPath: string; sourceFile: string }>; contentKeptEntries: Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }>; anyUnattributed: boolean; unlinkFailed: boolean; unlinkFailedFiles: string[] } {
  const prefix = `${hash}.json.tmp-`;
  // @decision c4f0d786 — ONLY `ownIdentityExempt` exempts pending owners, never `excludeIdentities`: a pending-tier clear splices its removed entries out first, so a remaining pending entry naming the file needs it, even the same identity's other entry.
  const pendingOwnerExempt = new Set<string>(ownIdentityExempt ?? []);
  const ownersOfResidue = (f: string): Set<string> => new Set<string>([...orphanLatchFileOwners(f), ...pendingSourceFileOwners(f, pendingOwnerExempt, exemptPendingEntries)]);
  let files: string[];
  try { files = fs.readdirSync(MERGE_QUARANTINE_DIR); } catch { return { kept: false, referencingRepoPaths: [], keptEntries: [], contentKeptEntries: [], anyUnattributed: false, unlinkFailed: false, unlinkFailedFiles: [] }; }
  const referencingRepoPaths = new Set<string>();
  const keptEntries: Array<{ repoPath: string; sourceFile: string }> = [];
  const contentKeptEntries: Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }> = [];
  // @decision 63e49ee2 (round 3) — tracked separately from `referencingRepoPaths`: a read-failure-kept
  // file has no identity to attribute, but it must still suppress this file's own unlink below.
  let anyUnattributed = false;
  // @decision 59f4ebe8 — set when a non-ENOENT unlink of a file judged safe to delete FAILED (either loop):
  // the file still physically holds tokens the caller meant to clear, so it is a WRITE failure, not a keep.
  let unlinkFailed = false;
  const unlinkFailedFiles: string[] = [];
  // @decision 25d0d45b — collected across the WHOLE loop, armed ONCE per identity AFTER it ends (never
  // per-file inline) so several same-identity tmps at this hash union their tokens, mirroring boot's own
  // PASS 1b union. Still race-free — one synchronous call, no `await`/timer runs between any two files.
  // @decision 5d0820c7 — `record` is now the FULL MergeQuarantineEntry safety.armable already carries;
  // a SECOND same-identity file at this hash unions via the SAME `unionQuarantineEntries` every other
  // multi-record merge in this module uses (never a second, token-only hand-rolled union).
  const armableByIdentity = new Map<string, { record: MergeQuarantineEntry; basenames: string[]; files: Array<{ basename: string; record: MergeQuarantineEntry }> }>();
  // @decision 25d0d45b (Round 3) — EVERY non-own-content attributed file (armable or not) is deferred
  // here; its final disposition is decided from ENFORCEMENT TRUTH only after the whole arm phase below
  // runs, never from this file's own armable-ness (see the decision record's "Round 3" section).
  const deferredAttributedKept: Array<{ repoPath: string; sourceFile: string }> = [];
  for (const f of files) {
    if (!f.startsWith(prefix) || !isTmpResidueFilename(f, true)) continue;
    // @decision 1fea8b15 — captured here (never only inside the branch below) so the content-check
    // further down can use it too: a `reconciled` entry's own tokens were just read from THIS SAME file,
    // so they are real, verified coverage for it, never a guess — see that call site's own comment.
    let reconciledPlaceholderTokens: string[] | undefined;
    if (keptUnreadableLatchFiles.has(f)) {
      // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest THIS tmp's own content into `clearedEntry`
      // and let markedFinalFullyCoveredByClear decide, same posture as every other chokepoint this card
      // touches. Falls through to the ordinary checks below only when genuinely covered.
      const tmpPath = path.join(MERGE_QUARANTINE_DIR, f);
      // @decision 656fdf39 (CR d1e02886 round 3, BLOCKING 1) — gated on `identityWideHumanClear`: a
      // token-scoped clear reaches this same sweep via `deleteMergeQuarantineLatchByKey` and must never
      // re-ingest a placeholder, or a stale mark discharges on a tautological coverage proof.
      const reconciled = clearedEntry && identityWideHumanClear ? reconcileClearedEntryIfPlaceholder(clearedEntry, tmpPath) : undefined;
      const dischargeable = reconciled !== undefined && markedFinalFullyCoveredByClear(tmpPath, reconciled.tokens);
      if (!dischargeable) { anyUnattributed = true; continue; }
      reconciledPlaceholderTokens = reconciled!.tokens;
    }
    const owners = ownersOfResidue(f);
    if (owners.size > 0) {
      for (const o of owners) { referencingRepoPaths.add(o); keptEntries.push({ repoPath: o, sourceFile: f }); }
      continue;
    }
    // @decision 1fea8b15 (round 2) — `ownTokensForThisFile` matched STRICTLY by `sourceFile === f`: never
    // applied to any other file in this same loop, closing the cross-file leak a flat, merged list caused.
    const ownTokensForThisFile = ownIdentityTokensByFile.find((e) => e.sourceFile === f)?.tokens;
    // @decision 1fea8b15 — widen with `reconciledPlaceholderTokens`/`ownTokensForThisFile` when set: both
    // are real, per-file-verified coverage for THIS file alone, never a guess — see above.
    const safety = orphanSweepSafeToDelete(f, [...candidateTokens, ...(ownTokensForThisFile ?? []), ...(reconciledPlaceholderTokens ?? [])]);
    if (!safety.safe) {
      // @decision 21ec39e5 (round 2) — `readFailed` is the ONLY reliable "genuine read failure" signal;
      // a readable record that merely lacks a string `repoPath` is a real, attributable-by-name-only
      // keep, never mistaken for an unreadable file (round 1's own bug — see the decision record).
      if (safety.readFailed) {
        // Mark it so a LATER call on this same basename doesn't need to re-attempt the I/O, mirroring
        // protectForeignTmpResidueBeforeSweep's own identical mark.
        keptUnreadableLatchFiles.add(f);
        anyUnattributed = true;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] keeping tmp residue ${f} UNTOUCHED (left stale) — no surviving entry references it, its own content could not be read, and could not be positively proven to hold only token(s) this write/clear already accounts for; fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.`);
      } else if (safety.parsedRepoPath) {
        // @decision 25d0d45b — never offer the clearer's OWN content to the arm phase below (mirrors
        // `orphanLatchFileSweepDecision`'s own `ownContent` check) — see the decision record.
        const identity = directPathIdentity(safety.parsedRepoPath);
        const ownContent = !!excludeIdentities?.has(identity);
        if (ownContent) {
          contentKeptEntries.push({ repoPath: safety.parsedRepoPath, sourceFile: f });
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] keeping tmp residue ${f} UNTOUCHED (left stale) — no surviving entry references it, its own parsed content names repoPath '${safety.parsedRepoPath}' (this clear's own identity), and could not be positively proven to hold only token(s) this write/clear already accounts for; fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.`);
        } else {
          // @decision 25d0d45b (Round 3) — deferred REGARDLESS of armable-ness; see
          // `deferredAttributedKept`'s own doc above for why.
          deferredAttributedKept.push({ repoPath: safety.parsedRepoPath, sourceFile: f });
          const toArm = safety.armable ?? safety.unarmablePlaceholder;
          if (toArm) {
            const bucket = armableByIdentity.get(identity);
            if (bucket) { bucket.basenames.push(f); bucket.files.push({ basename: f, record: toArm }); bucket.record = unionQuarantineEntries(bucket.record, toArm); }
            else armableByIdentity.set(identity, { record: toArm, basenames: [f], files: [{ basename: f, record: toArm }] });
          }
          // NIT (6): the final disposition (armed-and-blocked vs content-kept) isn't known until the arm
          // phase below runs — logged there, per file, instead of asserting "fail-closed" prematurely here.
        }
      } else {
        anyUnattributed = true;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] keeping tmp residue ${f} UNTOUCHED (left stale) — no surviving entry references it, its own parsed content names no repoPath, and could not be positively proven to hold only token(s) this write/clear already accounts for; fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.`);
      }
      continue;
    }
    // @decision 1fea8b15 — mirror the unconditional branch above: a CONFIRMED delete clears any stale
    // mark (round 2: no currently-reachable test discriminates this — see the decision record).
    let unlinkConfirmed = true;
    try { fs.unlinkSync(path.join(MERGE_QUARANTINE_DIR, f)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") unlinkConfirmed = false; }
    if (keptUnreadableLatchFiles.has(f)) {
      if (unlinkConfirmed) keptUnreadableLatchFiles.delete(f); else anyUnattributed = true;
    }
    // @decision 59f4ebe8 — an unmarked file's failed unlink used to vanish here with no signal at all.
    if (!unlinkConfirmed) {
      unlinkFailed = true;
      unlinkFailedFiles.push(f);
      anyUnattributed = true;
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] tmp residue ${f} could not be CONFIRMED removed (an EPERM/EBUSY-shaped unlink failure) — it may still physically hold tokens this clear meant to remove; treated as a write failure by every caller that tracks one (a caller that does not keeps it only as this log line and a nameless keep).`);
    }
  }
  // When a clear frees any of `freedKeys`, also arm/classify any FOREIGN tmp residue filed under a DIFFERENT
  // hash whose own content canonicalises onto it — the in-process twin of what boot's own PASS 1b
  // already derives from a full directory read (content-driven, never a hash-prefix lookup; see
  // `1dd00dca`'s own record). A SEPARATE loop, never folded into the one above: that loop's own
  // `keptUnreadableLatchFiles` re-ingest branch assumes the file IS `clearedEntry`'s own content (true
  // only because it shares `clearedEntry`'s own hash) — a cross-hash candidate has no such guarantee
  // until its own content is read, so it must never reach that branch.
  //
  // @decision f8e11853 — every file here is gated on its own canonical key being one of `freedKeys` BEFORE
  // any disposition is decided; a file that cannot be classified is left completely untouched.
  if (freedKeys !== undefined && freedKeys.size > 0) {
    for (const f of files) {
      if (f.startsWith(prefix)) continue; // already handled by the loop above
      if (!isTmpResidueFilename(f)) continue; // not a tmp-residue-shaped filename at all
      // The relevance gate (does this file's own content even belong to `freedKeys`) runs FIRST, before
      // any ownership check: unlike the same-hash loop above (where every candidate is, by
      // construction, this call's own business), a cross-hash file "owned" by some unrelated entry can
      // be entirely unrelated to `freedKeys` — folding it in here would contaminate this clear's own
      // result with a different identity's own bookkeeping.
      //
      // @decision f8e11853 — ownership is checked only AFTER confirming relevance to `freedKeys`.
      //
      // A file this process previously marked unreadable is left exactly as-is — re-ingest only ever
      // applies to a file sharing the SAME hash as the entry being re-ingested into (the loop above).
      if (keptUnreadableLatchFiles.has(f)) continue;
      const safety = orphanSweepSafeToDelete(f, candidateTokens);
      if (safety.readFailed) {
        // @decision f8e11853 (round 2) — relevance to `freedKeys` is unprovable without a read; never
        // mark/flag a cross-hash read failure the way the same-hash loop above does — leave it untouched.
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] could not read cross-hash tmp residue ${f} while clearing a now-freed key — relevance to the freed key is unprovable without a read; left completely untouched, no mark, no disclosure.`);
        continue;
      }
      if (safety.parsedRepoPath === undefined) continue; // corrupt/unparsable/no repoPath — nothing to classify
      const residueKey = canonicalKeyOrUndefined(safety.parsedRepoPath);
      if (residueKey === undefined || !freedKeys.has(residueKey)) continue; // belongs to a DIFFERENT identity/key entirely — not this call's concern
      // Only NOW, for a file genuinely confirmed to belong to `freedKeys`, does ownership matter — the
      // SAME in-memory check the same-hash loop above runs, cheap, no I/O.
      const owners = ownersOfResidue(f);
      if (owners.size > 0) {
        for (const o of owners) { referencingRepoPaths.add(o); keptEntries.push({ repoPath: o, sourceFile: f }); }
        continue;
      }
      const identity = directPathIdentity(safety.parsedRepoPath);
      if (excludeIdentities?.has(identity)) {
        contentKeptEntries.push({ repoPath: safety.parsedRepoPath, sourceFile: f });
        continue;
      }
      if (!safety.safe) {
        deferredAttributedKept.push({ repoPath: safety.parsedRepoPath, sourceFile: f });
        const toArm = safety.armable ?? safety.unarmablePlaceholder;
        if (toArm) {
          const bucket = armableByIdentity.get(identity);
          if (bucket) { bucket.basenames.push(f); bucket.files.push({ basename: f, record: toArm }); bucket.record = unionQuarantineEntries(bucket.record, toArm); }
          else armableByIdentity.set(identity, { record: toArm, basenames: [f], files: [{ basename: f, record: toArm }] });
        }
        continue;
      }
      // Genuinely safe to delete (every on-disk token already accounted for/tombstoned) — the SAME
      // disposition the same-hash loop reaches for an analogous file; never special-cased by hash.
      let unlinkConfirmed = true;
      try { fs.unlinkSync(path.join(MERGE_QUARANTINE_DIR, f)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") unlinkConfirmed = false; }
      if (!unlinkConfirmed) {
        // @decision 59f4ebe8 — a write failure too (this file's tokens were all accounted for by the clear).
        unlinkFailed = true;
        unlinkFailedFiles.push(f);
        anyUnattributed = true;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] cross-hash tmp residue ${f} could not be CONFIRMED removed (an EPERM/EBUSY-shaped unlink failure) — treated as a write failure by every caller that tracks one.`);
      }
    }
  }
  // @decision 25d0d45b — arm each identity ONCE here, with the union collected above, never per-file
  // inline inside the loop (see `armableByIdentity`'s own doc for why). `kind:"tmp-residue"` only
  // changes the helper's own log wording; the gate/entry-shape are identical to the `.json` orphan case.
  for (const [, bucket] of armableByIdentity) {
    const armResult = armForeignOrphanContentInMemoryIfUnenforced(bucket.record, bucket.files, "tmp-residue");
    if (armResult === "already-enforced") {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] ${bucket.record.repoPath}'s own kept tmp residue (${bucket.basenames.join(", ")}) was NOT armed in memory — that identity, or its own canonical key, is already enforced elsewhere in this process.`);
    }
  }
  // @decision 25d0d45b (Round 4) — disposition via `classifyKeptRepoPath`: live ONLY when the blocking
  // entry is `c.repoPath`'s OWN content, never a collapsed-key sibling's (see the decision record).
  for (const c of deferredAttributedKept) {
    const classification = classifyKeptRepoPath(c.repoPath, c.sourceFile);
    if (classification.live) {
      referencingRepoPaths.add(c.repoPath);
      keptEntries.push({ repoPath: c.repoPath, sourceFile: c.sourceFile });
      // @decision 25d0d45b (Round 4, NIT d) — never claim "NOW armed": a same-identity sibling may have
      // armed this identity earlier in this same loop — say "armed" plainly, not "now".
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] tmp residue ${c.sourceFile} stays on disk, unreferenced by itself — its own content for '${c.repoPath}' is ARMED and enforced in this process; reported as a genuine blocked co-occupant, not a content-only keep.`);
    } else {
      contentKeptEntries.push({ repoPath: c.repoPath, sourceFile: c.sourceFile, ...(classification.blockedBy ? { blockedBy: classification.blockedBy } : {}) });
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] keeping tmp residue ${c.sourceFile} UNTOUCHED (left stale) — no surviving entry references it, its own parsed content names repoPath '${c.repoPath}', and could not be positively proven to hold only token(s) this write/clear already accounts for; fail-closed rather than risk destroying a foreign token nothing in memory currently owns or references.${classification.blockedBy ? ` Its own content stays on disk and arms at the next boot; it is refused right now by a DIFFERENT identity's own entry (${classification.blockedBy.repoPath}) — clearing THAT identity does not release this one.` : ""}`);
    }
  }
  return { kept: referencingRepoPaths.size > 0 || contentKeptEntries.length > 0 || anyUnattributed, referencingRepoPaths: [...referencingRepoPaths], keptEntries, contentKeptEntries, anyUnattributed, unlinkFailed, unlinkFailedFiles };
}

/**
 * The canonical keys a clear of these (ALREADY-dropped) pending entries freed — the `freedKeys` argument of
 * {@link sweepTmpResidueForHashIfUnreferenced}. Mirrors `findPendingIndicesFor`'s key tiers 3 and 4 exactly:
 * a RESOLVABLE entry blocks its canonical key, and so does an unresolvable one with informative keys (its
 * degraded walked-up key) — never its `resolvedKey(s)`, which no pending tier consults. Tiers 1/2 match the
 * entry's OWN path identity, so no foreign key is freed for them.
 *
 * @decision cdcd55c2 — the rule itself; extracted by 7aa9c406 so every pending-tier clear shares ONE copy.
 * @decision 7aa9c406 — do not re-inline this at a call site; do not compute it with a mutating lookup.
 */
function freedKeysForClearedPendingEntries(entries: ReadonlyArray<MergeQuarantineEntry>): Set<string> {
  const freedKeys = new Set<string>();
  for (const entry of entries) {
    if (isRepoPathCurrentlyResolvable(entry.repoPath) || informativeKeysFor(entry).length > 0) {
      const k = canonicalKeyOrUndefined(entry.repoPath);
      if (k !== undefined) freedKeys.add(k);
    }
  }
  return freedKeys;
}

/**
 * The hash prefix (`<hash>.json.tmp-`) of a removed pending entry's OWN latch: its `sourceFile` stem (a final
 * or a crash-left tmp residue of it), else the hash Loom would write for its canonical key. `undefined` when
 * neither is derivable — never an invented hash.
 */
function latchHashStemOf(sourceFile: string): string | undefined {
  return /^(.+?)\.json(?:\.tmp-.+)?$/.exec(path.basename(sourceFile))?.[1] || undefined;
}

function ownLatchHashForClearedPending(p: PendingUnresolvedQuarantine): string | undefined {
  const stem = latchHashStemOf(p.sourceFile);
  if (stem) return stem;
  const key = canonicalKeyOrUndefined(p.entry.repoPath);
  return key !== undefined ? quarantineHashForKey(key) : undefined;
}

/**
 * The tmp-residue sweep for the pending-tier clears that have no clear-by-id `id` (by-path, by-recorded-path,
 * token route): one {@link sweepTmpResidueForHashIfUnreferenced} per DISTINCT own-latch hash of the removed
 * entries, each carrying the union of {@link freedKeysForClearedPendingEntries}, so a foreign tmp residue
 * collapsing onto a freed key is armed in-process exactly as a reboot would. The sweep function's contract is
 * unchanged. Call only AFTER the entries are dropped from `pendingUnresolvedQuarantines`.
 *
 * @decision 7aa9c406 — an entry with no derivable hash skips its pass (logged); never guess one.
 */
function sweepTmpResidueForClearedPendingEntries(removed: ReadonlyArray<PendingUnresolvedQuarantine>, candidateTokens: string[], excludeIdentities: ReadonlySet<string>): ReturnType<typeof sweepTmpResidueForHashIfUnreferenced> {
  const agg = { kept: false, referencingRepoPaths: [] as string[], keptEntries: [] as Array<{ repoPath: string; sourceFile: string }>, contentKeptEntries: [] as Array<{ repoPath: string; sourceFile: string; blockedBy?: ContentKeptBlockedBy }>, anyUnattributed: false, unlinkFailed: false, unlinkFailedFiles: [] as string[] };
  const freedKeys = freedKeysForClearedPendingEntries(removed.map((p) => p.entry));
  const hashes = new Set<string>();
  for (const p of removed) {
    const h = ownLatchHashForClearedPending(p);
    if (h === undefined) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] cannot derive an own-latch hash for the cleared pending entry of ${p.entry.repoPath} (${p.sourceFile}) — its tmp-residue pass is skipped; a reboot still derives any foreign residue it freed.`);
      continue;
    }
    hashes.add(h);
  }
  for (const h of hashes) {
    const r = sweepTmpResidueForHashIfUnreferenced(h, candidateTokens, undefined, false, [], excludeIdentities, freedKeys);
    agg.kept = agg.kept || r.kept;
    agg.anyUnattributed = agg.anyUnattributed || r.anyUnattributed;
    agg.unlinkFailed = agg.unlinkFailed || r.unlinkFailed;
    agg.unlinkFailedFiles.push(...r.unlinkFailedFiles);
    for (const rp of r.referencingRepoPaths) if (!agg.referencingRepoPaths.includes(rp)) agg.referencingRepoPaths.push(rp);
    agg.keptEntries.push(...r.keptEntries);
    agg.contentKeptEntries.push(...r.contentKeptEntries);
  }
  return agg;
}

/**
 * Delete `filename` — an entry's OWN latch file, being removed as part of clearing that very entry — IFF
 * no SURVIVING entry currently OWNS it (check (2) alone, via {@link physicalOwnerRepoPaths}). Deliberately
 * NEVER gated on check (1) (another entry's `orphanLatchFiles` merely LISTING `filename`): the entry
 * being cleared is who that filename belongs to, so some other entry's stale reference to it is never a
 * reason to keep it — `/clear`/`/clear-by-path {repoPath}` already delete an entry's own file this way
 * unconditionally, and this must agree.
 *
 * @decision 9cabd143 — never gate this on check (1) — a cleared quarantine's own file kept alive by some
 * OTHER entry's stale `orphanLatchFiles` reference re-arms on the next boot. See the decision record.
 */
function sweepOwnLatchFileUnlessOwnedElsewhere(filename: string, candidateTokens?: string[]): { kept: boolean; referencingRepoPaths: string[]; unlinkFailed?: true; unlinkFailedFile?: string } {
  // @decision 63e49ee2 (round 3) — same identity-less keep as {@link orphanLatchFileSweepDecision}.
  //
  // @decision 95ea8d3f — a stale mark must not outlive the resolved read failure that set it; see the
  // decision record for the pending-sweep-vs-deleteMergeQuarantineLatchByKey gap this closes. Omitting
  // `candidateTokens` (every pre-existing caller) keeps this byte-identical to before.
  //
  // @decision 656fdf39 (CR 66fad7ed round 2) — every caller now passes a RE-INGESTED `candidateTokens`
  // (see reconcileClearedEntryIfPlaceholder) when its own entry was still a bare boot placeholder, so a
  // once-unreachable coverage proof can now genuinely succeed — never an identity-only shortcut here.
  if (keptUnreadableLatchFiles.has(filename)) {
    const provenCoverage = !!candidateTokens && markedFinalFullyCoveredByClear(path.join(MERGE_QUARANTINE_DIR, filename), candidateTokens);
    // @decision 14bdcb2f — this keep attempts NO unlink, so it carries no `unlinkFailed`; only a REAL failed
    // unlink (the returns below) may, since that flag feeds the human clear's write-failed set.
    if (!provenCoverage) return { kept: true, referencingRepoPaths: [] };
    // @decision sha:5477a9fc (95ea8d3f, Round 2, Critical) — proven coverage may settle ONLY the active-armed-key/
    // fresh-write-target half of physicalOwnerRepoPaths below, NEVER a surviving pending entry's own
    // sourceFile or any entry's orphanLatchFiles naming this file. See the decision record.
    const sharedClaimants = survivingSharedClaimRepoPaths(filename);
    if (sharedClaimants.length > 0) return { kept: true, referencingRepoPaths: sharedClaimants };
    const unlinkConfirmed = unlinkLatchFileConfirmed(filename);
    if (unlinkConfirmed) keptUnreadableLatchFiles.delete(filename);
    // @decision sha:5477a9fc (95ea8d3f, Round 2, nitpick) — an unconfirmed unlink (EPERM/EBUSY) must be reported as
    // kept, never as plain success — the file is still physically there.
    return { kept: !unlinkConfirmed, referencingRepoPaths: [], ...(unlinkConfirmed ? {} : { unlinkFailed: true as const, unlinkFailedFile: filename }) };
  }
  const owners = physicalOwnerRepoPaths(filename);
  // @decision 05a3b6ad — an ACTIVE entry's claim on this file, whether its fresh write target or its armed-key hash, proves no content
  // (an arm is not a record): when no pending entry's sourceFile needs the file AND a fresh read proves the whole content is
  // covered by this clear (and is not any owner's own record), keeping it only preserves a cleared claimant's bytes for a reboot to re-arm.
  const settledByCoverage = owners.length > 0 && activeOwnerClaimIsSettledByCoverage(filename, owners, candidateTokens);
  if (owners.length > 0 && !settledByCoverage) return { kept: true, referencingRepoPaths: owners };
  const unlinkConfirmed = settledByCoverage
    ? unlinkLatchFileConfirmed(filename, "an active entry's claim on it is settled: its whole content is covered by this clear")
    : unlinkLatchFileConfirmed(filename);
  return { kept: !unlinkConfirmed, referencingRepoPaths: [], ...(unlinkConfirmed ? {} : { unlinkFailed: true as const, unlinkFailedFile: filename }) };
}

/** `true` iff every owner of `filename` is an active-entry claim (fresh write target OR armed-key hash) AND a fresh read proves its
 *  content is wholly covered by `candidateTokens` and belongs to none of the owners. Any unprovable shape is `false` (keep).
 *  @decision 05a3b6ad — never settle a pending sourceFile claim, a shared claimant, or an owner's own record. */
function activeOwnerClaimIsSettledByCoverage(filename: string, owners: string[], candidateTokens: string[] | undefined): boolean {
  if (!candidateTokens || candidateTokens.length === 0) return false;
  if (pendingUnresolvedQuarantines.some((p) => p.sourceFile === filename)) return false;
  if (survivingSharedClaimRepoPaths(filename).length > 0) return false; // defensive only: subsumed by the pending-sourceFile check above
  const full = path.join(MERGE_QUARANTINE_DIR, filename);
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(full, "utf8")); } catch (e) {
    // already gone (an earlier sweep in the same clear removed it): nothing left to keep, so no owner claim can hold it.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false; // unreadable/corrupt: unprovable
  }
  if (!isReadableLatchRecord(parsed) || typeof parsed.repoPath !== "string") return false;
  const contentIdentity = directPathIdentity(parsed.repoPath);
  if (owners.some((o) => directPathIdentity(o) === contentIdentity)) return false; // an owner's OWN record
  if (!Array.isArray(parsed.tokens) || parsed.tokens.length === 0) return false;
  return markedFinalFullyCoveredByClear(full, candidateTokens);
}

/** `true` iff `key`'s CURRENT occupant in `activeQuarantines` is genuinely `entry` itself — either the
 *  exact same object (the ordinary, still-valid case) or, for a genuine REBUILD of the SAME logical
 *  entry (a union, an orphan merge, a re-point captured before {@link replaceEntryEverywhere} has synced
 *  this particular slot yet), a DIFFERENT object (`occupant`) sharing `entry`'s identity whose OWN token
 *  set is ENTIRELY CONTAINED in `entry`'s — `entry` is the CURRENT truth; `occupant` may be an older,
 *  smaller snapshot of it, never the other way round. `false` for anything else: nothing occupies `key`
 *  at all, a WHOLLY UNRELATED entry does, two independent same-identity records with
 *  overlapping-but-incomparable tokens (neither a subset of the other), or — card `f3c644ca`, a real,
 *  reproduced, DURABLE over-unblock — a DIFFERENT, INDEPENDENT record that merely shares `entry`'s
 *  identity with no token lineage at all.
 *
 *  @decision d4b25feb — identity alone is NEVER sufficient proof of "same logical entry": one identity
 *  can legitimately hold two INDEPENDENT records at once (e.g. a stale 883e29bc pending-divert twin whose
 *  own `armedKeys` still names a key a later, unrelated same-identity raise now genuinely owns).
 *
 *  @decision f3c644ca (round 2 CR) — the direction is `occupant ⊆ entry` ONLY, never
 *  the reverse: the reverse direction reopened a DIFFERENT over-unblock via the automatic settle-time
 *  `clearMergeQuarantineByToken`. Never reintroduce it.
 *
 *  Round 2 CR found `entry ⊆ occupant` (this predicate's prior, round-1 shape) let a pending twin `P`
 *  sharing ONE of active `W`'s several outstanding tokens wrongly satisfy `P ⊆ W`, lifting W's ENTIRE map
 *  slot (and its physical latch) on P's own single-token clear — destroying W's OTHER, still-outstanding
 *  tokens. `occupant ⊆ entry` has no such hazard and is also the semantically safe direction at every
 *  WRITE-type caller. Code Review verified every real human/automatic clear route it could construct
 *  still lifts a genuine rebuild fully (W⊂entry, entry⊂W, overlapping-incomparable, disjoint, equal — each
 *  × every route, in memory and after reboot) — ONE hand-built exception stays FAIL-CLOSED, never
 *  fail-open: an entry armed at two keys (`armedKeys:[K,K2]`) whose own `K2` slot was never synced to a
 *  later, same-identity SUPERSET build sitting there can leave that K2 slot un-lifted by the resolvable
 *  `clearMergeQuarantine` route specifically (`clearMergeQuarantineByRecordedPath` still clears it); no
 *  real path to that unsynced state was found — {@link replaceEntryEverywhere} syncs every `===` slot.
 *
 *  Tokens are fresh `randomUUID()`s per raise, never reused across independent raises, so two genuinely
 *  independent records always have DISJOINT token sets (this correctly returns `false` for them). A
 *  genuinely overlapping-but-incomparable pair (sharing SOME tokens, neither a full subset of the other)
 *  also returns `false` here — verified (Code Review) to still resolve cleanly through every real clear
 *  route via OTHER mechanisms, never through this predicate claiming a false ownership. A key a fresh
 *  raise reused from a now-stale `armedKeys` snapshot (card 883e29bc round 3 finding 1 — the ORIGINAL,
 *  pending-only shape this predicate closed; card 82032b5c round 3 MINOR A generalized it to the ACTIVE
 *  side too) is exactly the disjoint-tokens case and still correctly returns `false`. Lifting/overwriting
 *  `key` when this is `false` would destroy an unrelated repo's own, genuine quarantine — gate every such
 *  write on this. */
function entryStillOwnsKey(key: string, entry: MergeQuarantineEntry, map: ReadonlyMap<string, MergeQuarantineEntry> = activeQuarantines): boolean {
  const occupant = map.get(key);
  if (!occupant) return false;
  if (occupant === entry) return true;
  if (directPathIdentity(occupant.repoPath) !== directPathIdentity(entry.repoPath)) return false;
  if (occupant.tokens.length === 0 || entry.tokens.length === 0) return false;
  return occupant.tokens.every((t) => entry.tokens.includes(t));
}

/** TEST-ONLY: directly arms `entry` at `key` in the REAL, module-global `activeQuarantines` map itself —
 *  UNLIKE {@link armQuarantineKeyTestOnly}, which writes into a `byRepoKey` map the CALLER supplies, this
 *  one has no caller-owned map to isolate into and mutates the live singleton directly. Bypasses every
 *  real arming invariant, including the "tokens is never empty" guarantee every real construction path
 *  maintains (every fresh-entry site seeds `tokens` with >=1 element; every on-disk parse falls back to a
 *  non-empty array; no clear path ever leaves a live zero-token record). Lets a test pin
 *  {@link entryStillOwnsKey}'s own defensive non-empty-tokens clause against a state no real code path
 *  can produce. Never imported by `index.ts` — the name's `TestOnly` suffix is load-bearing:
 *  `no-src-testonly-import-guard.mjs` matches `/TestOnly$/` specifically to catch a future import of
 *  this exact kind of live-map-mutating seam into production code. */
export function setActiveQuarantineTestOnly(key: string, entry: MergeQuarantineEntry): void {
  activeQuarantines.set(key, entry);
}

/** TEST-ONLY: directly marks `basename` in the REAL, module-global {@link keptUnreadableLatchFiles} set —
 *  lets a test construct the "a stale mark outlived the read failure that set it, and the file is now
 *  readable again" precondition {@link writePendingDivertFile}'s own round-7 re-read-and-union branch
 *  exists for, without needing to engineer a genuine, OS-level non-ENOENT read failure (EACCES is not
 *  portably reproducible across this module's own test matrix). Never imported by `index.ts` — see
 *  {@link setActiveQuarantineTestOnly}'s own doc for why the `TestOnly` suffix is load-bearing. */
export function markLatchFileUnreadableTestOnly(basename: string): void {
  keptUnreadableLatchFiles.add(basename);
}

/** TEST-ONLY: directly pushes `{entry, sourceFile}` into the REAL, module-global
 *  {@link pendingUnresolvedQuarantines} array — the pending-array twin of
 *  {@link setActiveQuarantineTestOnly}. Lets a test construct a pending entry without having to route
 *  it through a real raise/divert/boot sequence — including a genuine `883e29bc`-style dual-tracked
 *  twin (the SAME `entry` object reference also armed via `setActiveQuarantineTestOnly`) or a
 *  structurally-tied-but-distinct pending record, on demand. Never imported by `index.ts` — see
 *  {@link setActiveQuarantineTestOnly}'s own doc for why the `TestOnly` suffix is load-bearing. */
export function pushPendingQuarantineTestOnly(entry: MergeQuarantineEntry, sourceFile: string, sharedCorruptLatch = false): void {
  pendingUnresolvedQuarantines.push(sharedCorruptLatch ? { entry, sourceFile, sharedCorruptLatch: true } : { entry, sourceFile });
}

/** TEST-ONLY: a read-only snapshot of the REAL, module-global {@link pendingUnresolvedQuarantines} array
 *  as plain `{repoPath, sourceFile}` pairs — never the live entry object references, so a caller cannot
 *  mutate the array through what it reads. Lets a test assert on the exact SET of (identity, sourceFile)
 *  pairs currently pending, including a count (e.g. that a stale pair was dropped while a correct one for
 *  the SAME identity survives), without a bespoke index-based probe. Never imported by `index.ts` — see
 *  {@link setActiveQuarantineTestOnly}'s own doc for why the `TestOnly` suffix is load-bearing. */
export function listPendingMergeQuarantinesTestOnly(): Array<{ repoPath: string; sourceFile: string }> {
  return pendingUnresolvedQuarantines.map((p) => ({ repoPath: p.entry.repoPath, sourceFile: p.sourceFile }));
}

/** Test-only: each pending entry's OWN token set (card 4c7e0ed0's per-file shape comparison reads this). */
export function listPendingTokensTestOnly(): Array<{ repoPath: string; sourceFile: string; tokens: string[] }> {
  return pendingUnresolvedQuarantines.map((p) => ({ repoPath: p.entry.repoPath, sourceFile: p.sourceFile, tokens: [...p.entry.tokens] }));
}

/**
 * `entry`'s own (possibly stale or INCOMPLETE) `armedKeys`, UNIONED with a fresh scan of
 * `activeQuarantines` for every key `k` where `activeQuarantines.get(k) === entry` (reference equality —
 * the SAME discriminator {@link replaceEntryEverywhere} itself uses). Union only — this can ADD a key
 * `armedKeys` never recorded, but never DROPS one `armedKeys` already names, even a stale one no longer
 * actually owned (a caller's own {@link entryStillOwnsKey} gate is what screens those out for an ACTING
 * decision; this helper only answers "what might this entry be armed at right now", never "what does it
 * still genuinely own"). No `key` parameter — the key-less core every caller (with or without a
 * freshly-resolved key of its own to also union in) shares; see {@link liveArmedKeys} for the seeded form.
 *
 * Exists because `protectOccupantContentBeforeDelete`'s own both-indices re-point branch can re-point
 * EVERY `activeQuarantines` slot that pointed at a multi-key twin onto one freshly-written replacement
 * object (`written.entry`, via `replaceEntryEverywhere`) WITHOUT ever unioning the twin's own `armedKeys`
 * onto it — the `c9114934`/`cd5a3cf9` union gate restricts `written.entry`'s own `armedKeys` source to
 * `toPersist`/`oldAtFilename` alone — so the replacement can carry NO `armedKeys` of its own even though
 * `activeQuarantines` now genuinely maps MULTIPLE keys to it.
 *
 * @decision 37452ddd ("armedKeys — a SEPARATE question from resolvedKey") — derive from LIVE occupancy, never trust
 * a cached list alone (and never copy a REPLACED object's own stale list forward uncritically) — this is
 * that ruling's own endorsed alternative, applied at each of this card's own consumption chokepoints.
 * @decision 6be6c9ff — the concrete gap this closes: a clear/lift/raise keyed off `entry.armedKeys` alone
 * only ever covers whichever ONE key resolved it, silently stranding a re-pointed multi-key twin's OTHER
 * key(s) — see the decision record.
 * @decision c52b290e — extracted as its OWN key-less helper so {@link confirmedDurableBackingElsewhere}
 * (which has no `key` of its own to seed with) and {@link ownedKeysIncluding} (below) can share the SAME
 * live-occupancy source {@link liveArmedKeys} itself uses, rather than each re-deriving it by hand.
 */
function liveArmedKeysOf(entry: MergeQuarantineEntry, map: ReadonlyMap<string, MergeQuarantineEntry> = activeQuarantines): string[] {
  const keys = new Set<string>(entry.armedKeys ?? []);
  for (const [k, v] of map) { if (v === entry) keys.add(k); }
  return [...keys];
}

/**
 * THE entry-level, key-INDEPENDENT fact `remediationTextFor`'s own `ownKeyOwnership` parameter needs:
 * {@link EntryOwnKeyOwnership} for whether `entry` genuinely, independently owns SOME key it is currently
 * live-armed at (its own frozen `identityAtRaise`) — regardless of WHICH specific key a given caller's
 * own query happened to address it by.
 *
 * @decision 6de79dc0 (CR round 3, MAJOR) — every prior per-key comparison was WRONG whenever a human
 * addressed the entry by a DIFFERENT one of its own live-armed keys (e.g. clear-by-id with a genuine
 * contributor's own latch id). Computed ONCE from `entry` alone; correct regardless of which key.
 *
 * @decision 6de79dc0 (Round 4) — a LEGACY entry (`identityAtRaise === undefined`) and a STALE one
 * (`identityAtRaise` recorded but not among `liveArmedKeysOf(entry)`) both resolve `"unknown"`, never
 * `"not-owned"` — Loom genuinely cannot distinguish either shape from one where ownership is real.
 */
function entryGenuinelyOwnsALiveArmedKeyOfItsOwn(entry: MergeQuarantineEntry): EntryOwnKeyOwnership {
  if (entry.identityAtRaise === undefined) return "unknown"; // LEGACY: no recorded identity to compare
  return liveArmedKeysOf(entry).includes(entry.identityAtRaise) ? "owned" : "unknown"; // STALE -> unknown
}

/**
 * {@link liveArmedKeysOf}, UNIONED with `key` itself. See that function's own doc for the full union
 * contract (ADD-only, never drops a stale `armedKeys` member — an acting caller's own {@link
 * entryStillOwnsKey} gate is what screens those out).
 */
function liveArmedKeys(key: string, entry: MergeQuarantineEntry): string[] {
  const keys = new Set<string>(liveArmedKeysOf(entry));
  keys.add(key);
  return [...keys];
}

/**
 * `key` itself (unconditionally — the caller already freshly matched it) plus every OTHER key `entry` is
 * LIVE-armed at — via {@link liveArmedKeys}'s own union of `entry.armedKeys` and a fresh
 * `activeQuarantines` scan — gated through {@link entryStillOwnsKey}. `undefined` for `entry` degrades to
 * `[key]` alone.
 *
 * **NOW THE SAME SHAPE as `clearMergeQuarantineByKey`'s own `keysToLift`** (card `6be6c9ff`'s formula,
 * adopted here by card `c52b290e` after re-deriving it does NOT reopen the fail-open this helper's
 * narrower, `armedKeys`-only shape used to exist to avoid — see that card's own decision record's
 * "Site 3" section for the adversarial no-fail-open proof): `liveArmedKeys`'s only ADDITION beyond
 * `entry.armedKeys` is a live `activeQuarantines` scan for `v === entry` (exact reference equality, never
 * a guess), so every key it adds is one `entry` genuinely, currently occupies — `entryStillOwnsKey`'s own
 * REFERENCE-EQUALITY branch admits it trivially, and a STALE `entry.armedKeys` member (the original
 * `78fccd3f` fail-open this card's own filter still screens for) is excluded exactly as before, since the
 * filter itself is unchanged.
 *
 * Serves `enterMergeQuarantine`'s existing-branch raise, feeding its own `liftedKeys` set into
 * `excludeLiftedResolvedKey(s)` — never hand-roll a second, unfiltered `[key, ...entry.armedKeys]` at a
 * new call site.
 *
 * @decision 78fccd3f — extracted because the raise path built this UNFILTERED,
 * re-including a stale `armedKeys` member the entry no longer owns. See the decision record.
 * @decision c52b290e — widened from `entry.armedKeys` alone to `liveArmedKeys(key, entry)`, closing the
 * re-pointed-multi-key-twin under-inclusion `6be6c9ff`'s own audit left open here. See the decision
 * record for the RED/GREEN proof and the adversarial fail-open check.
 */
export function ownedKeysIncluding(key: string, entry: MergeQuarantineEntry | undefined): string[] {
  if (!entry) return [key];
  return liveArmedKeys(key, entry).filter((k) => k === key || entryStillOwnsKey(k, entry));
}

/**
 * KEY-ADDRESSED core — empties the WHOLE outstanding-token set at once (round 7, M1) for the entry
 * currently armed at `key`: lifts every map slot it's armed under, deletes each one's physical latch,
 * sweeps a PENDING entry sharing `identityRepoPath`'s own identity, and deletes any now-unreferenced
 * `orphanLatchFiles` (round 7 M2). {@link clearMergeQuarantine} wraps this with a freshly-recomputed key
 * from a repoPath.
 *
 * @decision c0be9bf9 — a caller that already matched a SPECIFIC key some other way (never derived it
 * fresh from a repoPath) must call this directly, not `clearMergeQuarantine` — see the decision record.
 *
 * @decision abccee85 (round 5) — match a pending entry against `identityRepoPath` via {@link
 * directPathIdentity}, never a freshly-recomputed walking `canonicalRepoLockKey` — see the decision
 * record for the reverse-drift repro this closes.
 *
 * @decision e1cb7d33 — this clear is OUT OF SCOPE for the WRITE-side guard, never REFUSED — but since
 * `c9114934` it still durably PROTECTS a foreign degraded occupant's content before the unconditional
 * unlink destroys it; see `deleteMergeQuarantineLatchByKey`.
 */
// @decision 656fdf39 (CR d1e02886 round 3/4) — `identityWideHumanClear` gates the re-ingest below:
// `true` ONLY from the three identity-wide human clear routes, NEVER a token-scoped clear. REQUIRED
// (round 4) — mirrors `deleteMergeQuarantineLatchByKey`'s own required param.
/** A candidate this clear RELEASED (discarded its own tokens) that a DIFFERENT identity's entry still blocks —
 *  `blockedByRepoPath` is that blocking entry's recorded repoPath only (no tokens, no secrets). Never the
 *  ADDRESSED identity and never self-blocked. The addressed identity's still-blocked state rides
 *  `stillQuarantined`/`reason` on every route that has an addressed identity (/clear, /clear-by-path,
 *  /clear-by-id, /clear-broad-union); a SELF-blocked entry is NOT named in this list and is carried by
 *  `stillQuarantined`/`reason` only where it is the addressed identity. Card 97516691/6ac1894a. */
export type ReleasedStillBlockedEntry = { repoPath: string; blockedByRepoPath: string };
type ClearByKeyResult = { wasQuarantined: boolean; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[]; provenanceUnknown?: true; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; unattributed?: true; unlinkFailedFiles?: string[]; stillBlockedCoOccupants: BlockedCoOccupant[]; anyWriteFailed: boolean; keptSourceFiles?: Array<{ repoPath: string; sourceFile: string }> };
// @decision 8596ddfb — `contentKeptFiles`: an OUT-parameter (never a response field, so no public key-set changes)
// where ByKey records, per content-kept repoPath, the physical file(s) that keep stands on, for the identity-wide
// route's post-sweep ghost drop. Absent on every other caller.
type DeferredClearContext = { writeFailed: Set<string>; sink: DeferredTombstoneJob[]; contentKeptFiles?: Map<string, Set<string>> };
/**
 * @decision d2592cd5 (3rd fix round, card 3d4467cf) — `deferred`, used only by the token path: when given,
 * this function PUSHES a job instead of deciding+writing immediately. Every `identityWideHumanClear:true`
 * caller omits it, keeping this function's pre-existing decide-and-write-immediately behavior unchanged.
 *
 * @decision d2592cd5 (round 4, card 3d4467cf) — collapsed from two independently-optional trailing params
 * into ONE object, discriminated via the overloads below: `false` (the token path's one real caller) now
 * REQUIRES `deferred` at COMPILE time — a call site that forgets it can no longer compile.
 */
export function clearMergeQuarantineByKey(key: string, identityRepoPath: string, externalLiftedKeys: ReadonlySet<string> | undefined, identityWideHumanClear: false, deferred: DeferredClearContext, externalPendingToRemove?: ReadonlySet<PendingUnresolvedQuarantine>): ClearByKeyResult;
export function clearMergeQuarantineByKey(key: string, identityRepoPath: string, externalLiftedKeys: ReadonlySet<string> | undefined, identityWideHumanClear: true, deferred?: DeferredClearContext, externalPendingToRemove?: ReadonlySet<PendingUnresolvedQuarantine>): ClearByKeyResult;
export function clearMergeQuarantineByKey(key: string, identityRepoPath: string, externalLiftedKeys: ReadonlySet<string> | undefined, identityWideHumanClear: boolean, deferred?: DeferredClearContext, externalPendingToRemove?: ReadonlySet<PendingUnresolvedQuarantine>): ClearByKeyResult {
  let entry = activeQuarantines.get(key);
  // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest BEFORE anything below reads `entry.tokens`, so
  // a stale boot placeholder's own synthetic token never feeds a coverage decision in its place; see
  // reconcileClearedEntryIfPlaceholder's own doc for why this is safe only for a still-placeholder entry.
  if (entry && identityWideHumanClear) {
    const reconciled = reconcileClearedEntryIfPlaceholder(entry, quarantinePathForKey(key));
    if (reconciled !== entry) { replaceEntryEverywhere(activeQuarantines, entry, reconciled); entry = reconciled; }
  }
  // @decision 4b6c8d24 (round 2) — CANDIDATES only, never a final answer — re-resolved after every
  // mutation below (see resolveReleasedAndLiftedRepoPaths's own doc). `entry.contributorRepoPaths` are
  // runtime-folded identities (82032b5c) — recorded facts, not guesses, so they belong here too.
  //
  // @decision 4b6c8d24 (round 3, R2) — a candidate only counts as lifted if blocked BEFORE this call;
  // `!!entry` covers the key route (even a foreign occupant), `ownIdentityEntryFor` a pending-only record.
  const identityWasBlockedBefore = !!entry || !!ownIdentityEntryFor(identityRepoPath);
  const candidateIdentities = new Set<string>();
  const provenanceByCandidate = new Map<string, boolean>();
  if (identityWasBlockedBefore) candidateIdentities.add(identityRepoPath);
  if (entry) {
    candidateIdentities.add(entry.repoPath);
    markProvenanceCandidate(provenanceByCandidate, entry.repoPath, !!entry.provenanceUnknown);
    for (const c of entry.contributorRepoPaths ?? []) candidateIdentities.add(c);
    // @decision 3b1944b6 (Round 5, CR3 item 3) — a reduced-out identity's own token is still folded into
    // this union; when it's now fully lifted, that identity is genuinely unblocked too.
    //
    // @decision 3b1944b6 (Round 6, CR4 finding 3) — gated on `ownIdentityEntryFor(c)`, evaluated HERE
    // (before `entry` is deleted below) so a ghost `c` never genuinely entangled is never a candidate.
    //
    // @decision 3b1944b6 (Round 7/8, finding 3) — `ownIdentityEntryFor(c)` alone is a tautology (entry
    // always self-matches); use `reducedCandidateBlockedByEntry` instead — see its own doc.
    for (const c of entry.reducedContributorRepoPaths ?? []) {
      if (reducedCandidateBlockedByEntry(c, entry)) candidateIdentities.add(c);
    }
  }
  // @decision 103405e0 — snapshot (before any delete below) the unresolvable losers whose records this union
  // physically occupies; added as disclosure candidates only after the clear, if their files are really gone.
  // Only for a clear addressed at the union's OWN identity: a foreign occupant's file (d2582692's shape) is read
  // by the protect path, whose fault-injection read counts an extra read here would shift.
  const unionedLosersBefore = entry && directPathIdentity(entry.repoPath) === directPathIdentity(identityRepoPath) ? unionedUnresolvableLoserRecords(entry) : undefined;
  // @decision sha:e5cb5b80 (round 4) — candidate tokens for the ONE tombstone call at the end of this
  // function (`tombstoneIfNotSurviving`) — never tombstoned here, at this bare lookup: `entry` can be a
  // FOREIGN occupant (d2582692's shape) this clear ends up PROTECTING, not destroying.
  const candidateTokens: string[] = [...(entry?.tokens ?? [])];
  // @decision d2592cd5 (round 4, card 3d4467cf) — set true at any of this function's own now-FOUR
  // write-failure branches below (the reduce branch's two armed-key/pending-divert writes, plus a
  // failed unlink folded in from either `deleteMergeQuarantineLatchByKey` call). See `tombstoneDurablyIfConfirmed`'s own doc for how this feeds a decision, on either route.
  let anyWriteFailed = false;

  // Lift EVERY key this entry is armed under (its own tracked set), never reference equality — a union or
  // an orphan merge REBUILDS the entry object, so a map slot holding an OLDER build of the "same" logical
  // entry is no longer `===` the one `key` resolves to (round 2 finding 2).
  //
  // @decision 3152ec90 — gate every OTHER `armedKeys` member through
  // `entryStillOwnsKey` (never `key` itself, already freshly matched) — an unconditional lift here
  // deletes an unrelated raise's own live map slot once a boot-diverted twin's `armedKeys` goes stale.
  //
  // @decision 6be6c9ff — the candidate set itself is {@link liveArmedKeys}, never `entry.armedKeys`
  // alone — see the decision record for the re-pointed multi-key-twin gap this closes.
  const keysToLift = entry
    ? liveArmedKeys(key, entry).filter((k) => k === key || entryStillOwnsKey(k, entry))
    : [key];
  // @decision sha:e5cb5b80 (round 4) — every physical final this clear's own write path touches, for the
  // `tombstoneIfNotSurviving` call at the end — see that function's own doc, part (b).
  const touchedFinalBasenames = keysToLift.map((k) => path.basename(quarantinePathForKey(k)));
  // A pending (boot-unverifiable, no-resolvedKey) entry isn't keyed into activeQuarantines at all — see
  // reenterMergeQuarantinesAtBoot's PASS 1 and activeMergeQuarantineFor's lazy re-resolve. Match it by
  // DIRECT identity against `identityRepoPath` (never a fresh walking recompute — see this function's own
  // doc comment) so a clear issued while still unresolvable actually lifts it, and delete its OWN source
  // file too (round 2 finding 1), or it survives to resurrect the quarantine.
  const identity = directPathIdentity(identityRepoPath);

  // @decision c93e9e7a — compute the full lifted-key union `L` ONCE, before any
  // delete in this call, never per-entry against a map an earlier tied twin's processing already
  // mutated. See the decision record's own Follow-up c93e9e7a section for the full design.
  //
  // `pendingPlan` caches each tied pending entry's own reduce-or-remove decision and (for a to-be-removed
  // entry) its pre-delete-snapshot-owned armed keys, keyed by the entry's own stable wrapper object
  // (`.entry` can be reassigned in place by a reduce — see `replaceEntryEverywhere` — but the wrapper
  // object itself never is), so the real, mutating filter below reuses the exact same decision rather
  // than recomputing it. `externalLiftedKeys` lets a caller that delegates here per matched active entry
  // (`clearMergeQuarantineByRecordedPath`) thread its own, already-complete outer union in.
  const pendingPlan = new Map<PendingUnresolvedQuarantine, { action: "reduce" } | { action: "remove"; ownedArmedKeys: string[] }>();
  const L = new Set<string>([...keysToLift, ...(externalLiftedKeys ?? [])]);
  for (const p of pendingUnresolvedQuarantines) {
    // Same tie rules as the pre-existing filter below: the same object reference, a shared lifted
    // key/orphan-file reference (decisions d4b25feb round 2, 1922be3a round 5, 882d6cff multi-claimant),
    // or a proven token subset.
    if (directPathIdentity(p.entry.repoPath) !== identity) continue;
    // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest THIS twin's own sourceFile too, before its
    // tokens/armedKeys are read below. An 883e29bc twin shares this object with `activeQuarantines` by
    // reference — re-point every slot, never just this wrapper's own field.
    // @decision 656fdf39 (CR d1e02886 round 3) — gated on `identityWideHumanClear`, same as the entry
    // reconcile above — a token-scoped clear must never re-ingest this twin either.
    if (identityWideHumanClear) {
      const reconciledPending = reconcileClearedEntryIfPlaceholder(p.entry, path.join(MERGE_QUARANTINE_DIR, p.sourceFile));
      if (reconciledPending !== p.entry) { replaceEntryEverywhere(activeQuarantines, p.entry, reconciledPending); p.entry = reconciledPending; }
    }
    const subsetOfClearedTokens = !!entry && p.entry.tokens.length > 0 && p.entry.tokens.every((t) => entry.tokens.includes(t));
    const tiedViaKeyOrOrphanRef = !!entry && (keysToLift.some((k) => p.entry.armedKeys?.includes(k)) || !!entry.orphanLatchFiles?.includes(p.sourceFile));
    const tiedToThisEntity = !entry || p.entry === entry || tiedViaKeyOrOrphanRef || subsetOfClearedTokens;
    if (!tiedToThisEntity) continue;
    // @decision 64119847 — a structural-only tie REDUCES rather than drops when P still holds a token
    // outside `entry.tokens`; a reduced twin keeps EVERY key it was armed on, so it contributes NOTHING
    // to `L` — see the decision record.
    if (entry && tiedViaKeyOrOrphanRef && p.entry !== entry && !subsetOfClearedTokens) {
      const remainingTokens = p.entry.tokens.filter((t) => !entry.tokens.includes(t));
      if (remainingTokens.length > 0) { pendingPlan.set(p, { action: "reduce" }); continue; }
    }
    // @decision 4b06875f (Round 4, CR be296830) — ownership gated through
    // `entryStillOwnsKey`, never the whole `armedKeys` list — over-including is FAIL-OPEN. Read against
    // the still-unmutated live map; nothing in this function has deleted anything yet at this point.
    // @decision 1fc3a561 — the candidate set is {@link liveArmedKeysOf}, never `p.entry.armedKeys` alone —
    // a re-pointed twin tied here ONLY via `subsetOfClearedTokens` was stranded at its OTHER live-armed
    // key(s) once spliced. See the decision record.
    const ownedArmedKeys = liveArmedKeysOf(p.entry).filter((k) => entryStillOwnsKey(k, p.entry));
    pendingPlan.set(p, { action: "remove", ownedArmedKeys });
    for (const k of ownedArmedKeys) L.add(k);
  }

  // @decision c4f0d786 — the pending entry OBJECTS this call removes (plan "remove", computed above, plus an outer "broad" set): the only ones the trailing tmp sweep may stop treating as owners.
  const pendingBeingRemoved = new Set<PendingUnresolvedQuarantine>(externalPendingToRemove ?? []);
  for (const [pp, plan] of pendingPlan) if (plan.action === "remove") pendingBeingRemoved.add(pp);
  for (const k of keysToLift) activeQuarantines.delete(k);
  // The entry's own physical latch file(s) may live at a DIFFERENT hash than `key`'s — e.g. never migrated
  // because the registered path was unresolvable at boot (PASS 1 never migrates on an unverifiable key).
  // Sweep every armed key's own latch path, or a stale file survives a "successful" clear and resurrects
  // the quarantine on the next boot.
  //
  // @decision c9114934 — gate on the in-memory `entry.repoPath` actually being cleared, never a bare
  // on-disk repoPath-string compare per key — UNION-KEYS' own second key can show a stale, pre-union
  // repoPath on disk for the SAME entity; see the decision record for why that must never "protect" it.
  const clearingRepoPath = entry && directPathIdentity(entry.repoPath) !== directPathIdentity(identityRepoPath)
    ? identityRepoPath : undefined;
  // @decision f5c42043 — CAPTURE and SURFACE every kept-file's own referencing repoPaths (previously
  // discarded for the deleteMergeQuarantineLatchByKey calls below) instead of a bare unqualified success.
  // @decision 182c01cc — two SEPARATE Maps (repoPath -> sourceFile): `keptReferencingRepoPaths` feeds
  // `latchKept` (file genuinely survives, unrelocated); `relocatedCoOccupants` never sets `latchKept`
  // (round 2, finding 2 — the old file is genuinely gone) but still lands in `stillBlockedCoOccupants`.
  const keptReferencingRepoPaths = new Map<string, string>();
  const relocatedCoOccupants = new Map<string, string>();
  // @decision 0a783fb2 — SEPARATE from `keptReferencingRepoPaths`: an orphan-sweep
  // referencer is a cross-reference, so it builds via `blockedCoOccupantForReferencer`, never the bare
  // `blockedCoOccupant` below; `keptContentRepoPaths` never joins `stillBlockedCoOccupants` at all.
  const orphanReferencingRepoPaths = new Map<string, string>();
  const keptContentRepoPaths = new Map<string, string>();
  // @decision 25d0d45b (Round 4) — a disclosure for a content-kept repoPath that is, right now, genuinely
  // refused by a DIFFERENT identity's own entry — never a working route for the content-kept repoPath.
  const keptContentBlockedBy = new Map<string, ContentKeptBlockedBy>();
  // @decision sha:5477a9fc (95ea8d3f, Round 2, nitpick) — see the matching note at this function's own sourceFilesToSweep loop below.
  let anyKeptUnattributed = false;
  // @decision b11056a9 — basenames of files whose unlink really failed in THIS call (see liveUnlinkFailedNames).
  const unlinkFailedFileNames = new Set<string>();
  // @decision d163aef5 (round 4) — neither protect pass below gates on resolvability anymore (round 3's
  // own gate let a RESOLVABLE eviction winner's clear destroy a foreign file at one of its OTHER armed
  // keys); the PRIMARY ownership check and the token-overlap BACKSTOP both run for every key, every clear.
  //
  // @decision c93e9e7a — pass `L` (computed above, before any delete in this call)
  // rather than a `keysToLift`-only set, so a key only a tied pending twin owns is still correctly
  // recognised as already lifted by this call (round-2 MAJOR 2 — this active loop used to miss it).
  for (const k of keysToLift) {
    const r = deleteMergeQuarantineLatchByKey(k, clearingRepoPath, entry, identity, L, identityWideHumanClear, pendingBeingRemoved);
    for (const kc of r.kept) keptReferencingRepoPaths.set(kc.repoPath, kc.sourceFile);
    for (const rc of r.relocated) relocatedCoOccupants.set(rc.repoPath, rc.sourceFile);
    // @decision 1fea8b15 (round 2, Code Review) — `contentKept` has no live entry backing it; fold into
    // `keptContentRepoPaths` (never `keptReferencingRepoPaths`/`stillBlockedCoOccupants`) — `0a783fb2`'s rule.
    for (const cc of r.contentKept) { keptContentRepoPaths.set(cc.repoPath, cc.sourceFile); if (cc.blockedBy) keptContentBlockedBy.set(cc.repoPath, cc.blockedBy); }
    // @decision 702b4241 (round 2) — fold an UNATTRIBUTED keep (card 702b4241's own basename-only
    // unreadable mark, or any other claimant-less protect failure) into this function's own return —
    // previously lost entirely, so a kept file reported as a bare, unqualified success.
    if (r.unattributed) anyKeptUnattributed = true;
    // @decision d2592cd5 (round 4, card 3d4467cf) — a failed unlink of `final` itself IS a write failure
    // too: fold it into `anyWriteFailed`, same as the reduce branch's own two write-failure branches below.
    if (r.writeFailed) anyWriteFailed = true;
    for (const n of r.unlinkFailedFiles ?? []) unlinkFailedFileNames.add(n);
  }
  const orphanFilesToSweep = new Set<string>(entry?.orphanLatchFiles ?? []);
  // @decision 656fdf39 (CR 66fad7ed round 2) — paired with each pushed entry's OWN (already-reconciled)
  // tokens, so the sweep below can pass a real `candidateTokens` instead of none at all.
  const sourceFilesToSweep: Array<{ sourceFile: string; tokens: string[] }> = [];
  const removedPendingForTmpSweep: PendingUnresolvedQuarantine[] = []; // @decision 7aa9c406 — wrappers actually dropped below
  // @decision 07e3ad30 — never reassign this array via `.filter(cb)` here: the "remove" branch's own
  // protect call can push a fresh entry onto it mid-callback, and `.filter`'s reassigned return value
  // silently drops anything pushed past its own length snapshot. See the decision record.
  for (const p of [...pendingUnresolvedQuarantines]) {
    const plan = pendingPlan.get(p);
    if (!plan) continue;

    if (plan.action === "reduce") {
      const overlapTokens = p.entry.tokens.filter((t) => entry!.tokens.includes(t));
      const remainingTokens = p.entry.tokens.filter((t) => !entry!.tokens.includes(t));
      let updated: MergeQuarantineEntry = { ...p.entry, tokens: remainingTokens };
      // @decision 1fc3a561 — captured from the OLD `p.entry` object, BEFORE `replaceEntryEverywhere`
      // re-points its live map slots onto `updated` below — a re-pointed twin's `armedKeys` alone can
      // miss a key it is still live-armed at by reference. See the decision record.
      const liveKeysBeforeRepoint = liveArmedKeysOf(p.entry);
      // @decision d4b25feb (round 3) — re-point every in-memory reference BEFORE any durable write.
      // @decision 64119847 — `p` IS `arr[idx]`; this call's own in-place `p.entry = newEntry` mutation
      // is what makes the kept slot reflect `updated` — see the decision record, never a reassignment.
      replaceEntryEverywhere(activeQuarantines, p.entry, updated);
      // @decision 64119847 — mirrors clearTokenFromPendingIndices's own durable-rewrite shape; only
      // `overlapTokens` feeds `candidateTokens` (never the full set), so this write always precedes this
      // function's one deferred tombstone call. See the decision record for the ordering argument.
      const writtenBasenames = new Set<string>([p.sourceFile]);
      // @decision 2dd97aaa (Follow-up 58957b1e) — pass the FULL `entry!.tokens` as `droppedTokens`, same
      // strict-superset reasoning (and same value) as this branch's own `writePendingDivertFile` call
      // below — this write runs BEFORE this function's own tombstone decision, near its end.
      //
      // @decision 1fc3a561 — iterates `liveKeysBeforeRepoint`; the next line's live
      // `activeQuarantines.get(k) !== updated` re-check is the ownership gate, stricter than a one-time
      // `entryStillOwnsKey` filter — see the decision record for why no separate filter is needed here.
      // @decision 4e987303 — thread the ADOPTED entry forward each iteration, never a stale captured local.
      for (const k of liveKeysBeforeRepoint) {
        if (activeQuarantines.get(k) !== updated) continue;
        writtenBasenames.add(`${quarantineHashForKey(k)}.json`);
        const result = writeLatchAndAdopt(activeQuarantines, updated, { ...NO_DROPS, tokens: new Set(entry!.tokens) }, false, k, false, false);
        if (result === false) {
          anyWriteFailed = true; // @decision d2592cd5
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] could not durably persist the reduced token set for ${p.entry.repoPath}'s own tied pending twin's armed copy at key ${k} after this clear — the PRE-EXISTING durable state there is left UNTOUCHED, so a restart before this is fixed may re-union an already-cleared token back in.`);
        } else {
          updated = result;
        }
      }
      // @decision 702b4241 (round 3) — use whatever `writePendingDivertFile` ACTUALLY wrote to; mutate
      // `p` in place (never reassign `arr[idx]` — `64119847`'s own rule), as the ONLY pending entry this
      // redirect concerns.
      //
      // @decision 2dd97aaa — pass the FULL `entry!.tokens`, never just `overlapTokens`: a stale on-disk
      // copy of this twin can hold OTHER tokens of `entry` already dropped from `p.entry.tokens` in
      // memory by an earlier reduce whose write failed — a strict superset, always safe here.
      const writtenTwin = writePendingDivertFile(p.sourceFile, updated, new Set(entry!.tokens));
      if (writtenTwin.ok) {
        // @decision b47cf261 — re-point every in-memory reference BEFORE the hand assignment below, or
        // activeQuarantines is left pointing at the now-stale `updated`, breaking 64283e06's twin invariant.
        if (writtenTwin.entry !== updated) replaceEntryEverywhere(activeQuarantines, updated, writtenTwin.entry);
        p.entry = writtenTwin.entry;
        p.sourceFile = writtenTwin.filename;
        delete p.sharedCorruptLatch; // @decision 882d6cff — rewritten as a READABLE record: fail toward silence
      } else {
        // @decision 59e758e5 (round 3) — never unlink: not proven secured elsewhere. Keep the tmp — now
        // tracked (444cd8e2) below, so a later clear narrows/sweeps it; boot's own recovery pass is a backstop only.
        anyWriteFailed = true; // @decision d2592cd5
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] could not durably persist the reduced token set for ${p.entry.repoPath}'s own tied pending twin at ${p.sourceFile} after this clear — the PRE-EXISTING durable state is left UNTOUCHED, so a restart before this is fixed re-arms with an already-cleared token still counted as outstanding (delays the eventual full lift; never a false lift).`);
      }
      // @decision eedf16f5 — called ONCE with the FULL overlap set, never once per token, and only
      // when non-empty — a twin tied by key/orphan-ref alone, no shared token, makes ZERO calls here,
      // byte-identical to pre-fix; a non-empty overlap must never be split back into per-token calls.
      //
      // @decision 9c681680 — pass `writtenTwin.entry` when truthy, never the stale pre-union `updated`,
      // mirroring the sibling clearTokenFromPendingIndices's own equivalent call — else an orphan file
      // only `writtenTwin.entry`'s own disk-unioned `orphanLatchFiles` names is never narrowed.
      // @decision e1572b69 — capture the return (even though this iteration makes no further use of it):
      // `p.entry` itself self-heals via this call's own internal `replaceEntryEverywhere` scan of
      // `pendingUnresolvedQuarantines`, but `updated` must never be left pointing at a stale object either.
      if (overlapTokens.length > 0) updated = rewriteOrphanLatchFilesAfterPartialClear(writtenTwin.ok ? writtenTwin.entry : updated, writtenBasenames, new Set(overlapTokens));
      // @decision 444cd8e2 — track P's own stranded tmp AFTER (never before) the rewrite call just above
      // (5332762e's ordering rule) — tracking first would re-narrow a tmp this same call just minted.
      if (!writtenTwin.ok && writtenTwin.strandedTmp) {
        const basename = path.basename(writtenTwin.strandedTmp);
        const withStrandedTmp: MergeQuarantineEntry = { ...updated, orphanLatchFiles: [...new Set([...(updated.orphanLatchFiles ?? []), basename])] };
        replaceEntryEverywhere(activeQuarantines, updated, withStrandedTmp);
        updated = withStrandedTmp;
        p.entry = withStrandedTmp;
      }
      candidateTokens.push(...overlapTokens);
      continue; // keep P, reduced — its armedKeys/activeQuarantines presence is untouched; nothing to splice
    }

    candidateTokens.push(...p.entry.tokens);
    // @decision 4b6c8d24 (round 2) — this twin is genuinely being dropped (never "reduce"), so its own
    // known identity (and any of ITS OWN contributors) is a candidate too — still re-resolved, never
    // trusted unconditionally.
    candidateIdentities.add(p.entry.repoPath);
    markProvenanceCandidate(provenanceByCandidate, p.entry.repoPath, !!p.entry.provenanceUnknown);
    for (const c of p.entry.contributorRepoPaths ?? []) candidateIdentities.add(c);
    // @decision 3b1944b6 (Round 5/6) — same reasoning, and same `ownIdentityEntryFor` blocked-before
    // gate, as the active-side seed above — evaluated HERE, before `p` is spliced out below.
    //
    // @decision 3b1944b6 (Round 7/8, finding 3) — same `reducedCandidateBlockedByEntry` fix as the
    // active-side seed above; see that function's own doc.
    for (const c of p.entry.reducedContributorRepoPaths ?? []) {
      if (reducedCandidateBlockedByEntry(c, p.entry)) candidateIdentities.add(c);
    }
    for (const f of p.entry.orphanLatchFiles ?? []) orphanFilesToSweep.add(f);
    // @decision 883e29bc — a diverted-pending entry is also armed under resolvedKey; lift that too.
    // @decision c93e9e7a — `plan.ownedArmedKeys` was computed in the PRE-PASS above,
    // against the then-still-unmutated map — never recomputed here against a map an EARLIER tied twin's
    // own processing (in THIS SAME loop) may have already mutated.

    // A repeated deleteMergeQuarantineLatchByKey call on a key an earlier twin already deleted is
    // intentional and idempotent here: its own unlink tolerates ENOENT.
    for (const k of plan.ownedArmedKeys) {
      activeQuarantines.delete(k);
      touchedFinalBasenames.push(path.basename(quarantinePathForKey(k)));
      // @decision d163aef5 (round 4) — same ownership + token-overlap protection as clearMergeQuarantineByKey.
      const r = deleteMergeQuarantineLatchByKey(k, undefined, p.entry, identity, L, identityWideHumanClear, pendingBeingRemoved);
      for (const kc of r.kept) keptReferencingRepoPaths.set(kc.repoPath, kc.sourceFile);
      for (const rc of r.relocated) relocatedCoOccupants.set(rc.repoPath, rc.sourceFile);
      // @decision 1fea8b15 (round 2, Code Review) — same fold as the active loop above: `contentKept`
      // has no live entry backing it — `keptContentRepoPaths`, never `keptReferencingRepoPaths`.
      for (const cc of r.contentKept) { keptContentRepoPaths.set(cc.repoPath, cc.sourceFile); if (cc.blockedBy) keptContentBlockedBy.set(cc.repoPath, cc.blockedBy); }
      // @decision 702b4241 (round 2) — same fold as the active loop above.
      if (r.unattributed) anyKeptUnattributed = true;
      // @decision d2592cd5 (round 4, card 3d4467cf) — same fold as the active loop above.
      if (r.writeFailed) anyWriteFailed = true;
      for (const n of r.unlinkFailedFiles ?? []) unlinkFailedFileNames.add(n);
    }
    sourceFilesToSweep.push({ sourceFile: p.sourceFile, tokens: p.entry.tokens });
    removedPendingForTmpSweep.push(p);
    // @decision 07e3ad30 — resolve `p`'s own CURRENT index fresh, right now, never a precomputed one —
    // a push from the protect calls above lands at the tail and must never be disturbed by this splice.
    // See the decision record for why `p`'s own wrapper is never itself replaced-by-index by this.
    const idx = pendingUnresolvedQuarantines.indexOf(p);
    if (idx !== -1) {
      pendingUnresolvedQuarantines.splice(idx, 1);
    } else {
      // Not a silent skip: `p` is already absent from the live array by some other path, so there is no
      // stale copy left behind to worry about — but per the invariant argued above this is NOT expected
      // to ever fire in production. Surfaced loudly rather than swallowed, so a future regression that
      // DOES make it fire is seen rather than silently papered over by a no-op.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] expected to remove ${p.entry.repoPath}'s own tied pending twin (${p.sourceFile}) from pendingUnresolvedQuarantines after lifting its armed keys, but it was already absent from the live array by the time this ran — nothing stale was left behind, but this was not expected; investigate if seen.`);
    }
  }
  // @decision 883e29bc (round 4) — sweep each removed entry's own sourceFile via
  // sweepOwnLatchFileUnlessOwnedElsewhere (never a bare unlink): it can be the SAME physical path a
  // different, surviving repo's fresh raise now owns (reusing the freed key).
  //
  // @decision f5c42043 — CAPTURE and SURFACE this sweep's `{kept, referencingRepoPaths}` (previously
  // discarded) instead of a bare unqualified success, mirroring clearMergeQuarantineByRecordedPath's own
  // `latchKept` reporting for the SAME "a sibling still needs this file" shape.
  //
  // @decision sha:5477a9fc (95ea8d3f, Round 2, nitpick) — `kept` with an EMPTY `referencingRepoPaths` (an unconfirmed
  // EPERM/EBUSY unlink, or a marked-but-unprovable-coverage keep) still means something was kept — track
  // it via `anyKeptUnattributed` so it surfaces as `latchKept:true` too, never as plain success.
  // @decision 656fdf39 (CR 66fad7ed round 2) — pass each entry's OWN reconciled tokens as
  // `candidateTokens`, so a genuinely-covered sourceFile can discharge via the pre-existing proof —
  // never an identity-only shortcut.
  for (const { sourceFile: f, tokens } of sourceFilesToSweep) {
    const result = sweepOwnLatchFileUnlessOwnedElsewhere(f, tokens);
    if (result.unlinkFailedFile) unlinkFailedFileNames.add(result.unlinkFailedFile);
    // @decision 8596ddfb — a REAL failed unlink is a write failure here too, as in the pending branch of the identity-wide clear (identity-keyed withhold).
    if (result.unlinkFailed) anyWriteFailed = true;
    if (result.kept) {
      if (result.referencingRepoPaths.length > 0) for (const rp of result.referencingRepoPaths) keptReferencingRepoPaths.set(rp, f);
      else anyKeptUnattributed = true;
    }
  }
  // @decision f2cc5f18 — `candidateTokens` (captured at this function's own top,
  // before any deletes) already holds every token THIS clear is lifting — `tombstoneIfNotSurviving`
  // below hasn't run yet, so the GLOBAL `clearedTokens` tombstone set does not yet include them either.
  //
  // @decision 0a783fb2 — this sweep's own result used to be discarded entirely
  // (console.error only, no response field) — fold it through the shared helper like every other site.
  // @decision 0a783fb2 (Code Review 47289f8d) — exclude this clear's OWN identity
  // from the orphan-sweep's own true-referencer check — see that function's own doc for why.
  const excludeOwnIdentity = new Set([identity]);
  // @decision 9f387d7e — ONE call over the whole set; see `sweepOrphanLatchFilesUnioned`'s own doc.
  const orphanSweepResult = sweepOrphanLatchFilesUnioned(orphanFilesToSweep, candidateTokens, excludeOwnIdentity);
  for (const { repoPath, sourceFile } of orphanSweepResult.referencingRepoPaths) orphanReferencingRepoPaths.set(repoPath, sourceFile);
  for (const { repoPath, sourceFile, blockedBy } of orphanSweepResult.contentKept) {
    keptContentRepoPaths.set(repoPath, sourceFile);
    if (blockedBy) keptContentBlockedBy.set(repoPath, blockedBy);
  }
  if (orphanSweepResult.anyUnattributed) anyKeptUnattributed = true;
  // @decision 59f4ebe8 — an orphan whose unlink failed still physically holds a token of this clear.
  if (orphanSweepResult.unlinkFailed) anyWriteFailed = true;
  for (const n of orphanSweepResult.unlinkFailedFiles) unlinkFailedFileNames.add(n);
  // @decision sha:e5cb5b80 (round 4) — THE ONE tombstone call for this clear, now that every mutation above
  // (deletes, the pending filter, every sweep) is done; see `tombstoneIfNotSurviving`'s own doc for why
  // this replaces round 3's own per-site, outcome-gated tombstone attempts (CR3 BLOCKER 1).
  // @decision 0d3b64c6 (round 2, S1) — `identityRepoPath` (this function's own RAW parameter), never
  // the already-normalized `identity` local.
  tombstoneIfNotSurviving(candidateTokens, identityRepoPath, [...touchedFinalBasenames, ...sourceFilesToSweep.map((s) => s.sourceFile)]);
  // @decision 2dd97aaa — a content-kept claimant whose own file no longer exists BY THE TIME this clear
  // returns (e.g. swept by a later step of this same call) is a ghost, never a real claim — drop it here,
  // right before this function's own result is built, rather than report a keep nothing backs any more.
  for (const [rp, sourceFile] of [...keptContentRepoPaths]) {
    if (!fs.existsSync(path.join(MERGE_QUARANTINE_DIR, sourceFile))) keptContentRepoPaths.delete(rp);
  }
  // @decision 25d0d45b (Round 4) — reclassify every "referencing" entry before building this result: a
  // non-own-identity entry must never reach `stillBlockedCoOccupants` with a dead route to a stranger.
  const relocatedKeys = new Set(relocatedCoOccupants.keys());
  reclassifyNonLiveReferencing(keptReferencingRepoPaths, keptContentRepoPaths, keptContentBlockedBy, relocatedKeys);
  reclassifyNonLiveReferencing(orphanReferencingRepoPaths, keptContentRepoPaths, keptContentBlockedBy, relocatedKeys);
  // @decision d2592cd5 — durable echo, gated on BOTH every write above having succeeded (anyWriteFailed)
  // AND nothing being kept/unattributed (the same expression this function's own `latchKept` already
  // uses below) — a kept/unattributed file can itself still physically hold one of `candidateTokens`.
  //
  // @decision d2592cd5 (Follow-up, three-original-sites round) — ALSO re-verify (AE scenario) that no
  // UNTRACKED on-disk sibling for this identity still carries any of `candidateTokens` — see
  // `trackedBasenamesForIdentity`'s own doc for why it is derived fresh here, post-mutation.
  //
  // @decision d2592cd5 (3rd fix round, card 3d4467cf) — on the token path (`deferred` given), push a job
  // (folding `anyWriteFailed` into the shared set too) instead of writing here — see
  // `DeferredTombstoneJob`'s own doc. Every other caller keeps deciding and writing immediately.
  //
  // @decision 7aa9c406 — decided BEFORE the cross-hash tmp sweep below and never from its result: a
  // foreign residue's disposition says nothing about this identity's own tokens (by-id's ordering).
  //
  // @decision 1fb27e46 — re-derive keeps blocked only by this leaving identity BEFORE the one push-time
  // decision (feeds immediate and deferred alike); never move it into the decider (keep sets cross sites).
  retractContentKeepsBlockedOnlyByClearedIdentity(keptContentRepoPaths, keptContentBlockedBy, identityRepoPath, candidateTokens);
  const nonFailureOk = !anyWriteFailed && keptReferencingRepoPaths.size === 0 && orphanReferencingRepoPaths.size === 0 && !anyKeptUnattributed && keptContentRepoPaths.size === 0 && !identityHasAnyPhysicalRecordHoldingToken(identity, candidateTokens, trackedBasenamesForIdentity(identity));
  if (deferred) {
    if (anyWriteFailed) deferred.writeFailed.add(identity);
    deferred.sink.push({ identity, tokens: candidateTokens, repoPath: identityRepoPath, nonFailureOk });
  } else {
    tombstoneDurablyIfConfirmed(nonFailureOk, candidateTokens, identityRepoPath);
  }
  // @decision 7aa9c406 — by-id's cross-hash tmp arming, AFTER the tombstone above: a foreign residue's
  // keep must never feed this identity's own tombstone decision (by-id parity).
  if (removedPendingForTmpSweep.length > 0) {
    const tmpSweep = sweepTmpResidueForClearedPendingEntries(removedPendingForTmpSweep, removedPendingForTmpSweep.flatMap((p) => p.entry.tokens), new Set(removedPendingForTmpSweep.map((p) => directPathIdentity(p.entry.repoPath))));
    for (const ke of tmpSweep.keptEntries) keptReferencingRepoPaths.set(ke.repoPath, ke.sourceFile);
    for (const ke of tmpSweep.contentKeptEntries) { keptContentRepoPaths.set(ke.repoPath, ke.sourceFile); if (ke.blockedBy) keptContentBlockedBy.set(ke.repoPath, ke.blockedBy); }
    if (tmpSweep.anyUnattributed) anyKeptUnattributed = true;
    for (const n of tmpSweep.unlinkFailedFiles) unlinkFailedFileNames.add(n);
    // @decision 59f4ebe8 — deferred (token) mode only: the job was pushed above, but its verdict is decided
    // at end-of-call from this set. Gated on `unlinkFailed` alone, never `kept` (a foreign keep never feeds it).
    if (deferred && tmpSweep.unlinkFailed) deferred.writeFailed.add(identity);
    for (const [rp, sourceFile] of [...keptContentRepoPaths]) {
      if (!fs.existsSync(path.join(MERGE_QUARANTINE_DIR, sourceFile))) keptContentRepoPaths.delete(rp);
    }
    reclassifyNonLiveReferencing(keptReferencingRepoPaths, keptContentRepoPaths, keptContentBlockedBy, relocatedKeys);
  }
  // @decision 8596ddfb — hand the identity-wide caller the file each surviving content keep stands on.
  if (deferred?.contentKeptFiles) recordContentKeptFiles(deferred.contentKeptFiles, keptContentRepoPaths);
  // @decision 4b6c8d24 (round 2) — ONE final re-resolve, after every mutation above, never a
  // pre-computed guess; `excludeRepoPaths` is the explicit never-in-both guard. See the decision record.
  const excludeRepoPaths = new Set<string>([
    ...keptReferencingRepoPaths.keys(), ...relocatedCoOccupants.keys(),
    ...orphanReferencingRepoPaths.keys(), ...keptContentRepoPaths.keys(),
  ]);
  // @decision 4b6c8d24 (round 3, Q) — a PROTECTED occupant's OWN contributors ride on its surviving
  // record (never independently verifiable) — exclude them too once their owner itself is excluded.
  if (entry && excludeRepoPaths.has(entry.repoPath)) {
    for (const c of entry.contributorRepoPaths ?? []) excludeRepoPaths.add(c);
    // @decision 3b1944b6 (Round 6, CR4 finding 3) — same propagation for the reduced-out field: a kept/
    // protected owner's own reduced candidates ride on its surviving record just as unverifiably as its
    // live contributors do.
    for (const c of entry.reducedContributorRepoPaths ?? []) excludeRepoPaths.add(c);
  }
  // @decision 103405e0 — a loser only counts once every one of its files is gone; the shared re-resolve below
  // still drops one that survives as its own pending/active entry or sits in `excludeRepoPaths`.
  if (unionedLosersBefore && unionedLosersBefore.size > 0) {
    for (const rp of unionedLosersLifted(unionedLosersBefore)) candidateIdentities.add(rp);
  }
  const { released: releasedRepoPaths, lifted: liftedRepoPaths, releasedStillBlocked: releasedStillBlockedRepoPaths } = resolveReleasedAndLiftedRepoPaths(candidateIdentities, excludeRepoPaths, [identityRepoPath]);
  const provenanceUnknownLifted = anyLiftedCandidateProvenanceUnknown(releasedRepoPaths, provenanceByCandidate);
  // @decision 4b6c8d24 (round 2, nit) — `wasQuarantined` is a REAL boolean, never a lying `true` literal:
  // this clear may have been called with nothing at all tied to `identityRepoPath` (`entry` absent, no
  // pending twin ever matched) — see the decision record.
  const anythingProcessed = !!entry || pendingPlan.size > 0;
  // @decision 182c01cc (round 2, finding 1) — a RELOCATED co-occupant alone must still produce a
  // non-void result naming it: `latchKept` stays absent, but `stillBlockedCoOccupants` never is.
  const anyReferencing = keptReferencingRepoPaths.size > 0 || orphanReferencingRepoPaths.size > 0;
  // @decision d2592cd5 (fix round, card 3d4467cf) — `anyWriteFailed` surfaced on EVERY return path for a
  // caller's own backstop to AND in; never `anyReferencing`/`anyKeptUnattributed` (G1 overrides those).
  const unlinkFailedLive = liveUnlinkFailedNames(unlinkFailedFileNames);
  if (anyReferencing || anyKeptUnattributed || relocatedCoOccupants.size > 0 || keptContentRepoPaths.size > 0) {
    return {
      wasQuarantined: anythingProcessed,
      liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
      anyWriteFailed,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      // @decision 182c01cc — latchKept/referencingRepoPaths name ONLY the kept subset; a relocation never
      // sets either (round 2, finding 2).
      ...(anyReferencing || anyKeptUnattributed || keptContentRepoPaths.size > 0 ? { latchKept: true as const } : {}),
      ...(anyReferencing || anyKeptUnattributed
        ? { referencingRepoPaths: [...keptReferencingRepoPaths.keys(), ...orphanReferencingRepoPaths.keys()] } : {}),
      // @decision c4f0d786 (round 6) — the exact file each kept referencer was kept for, for a delegating body's post-pass re-check.
      ...(keptReferencingRepoPaths.size > 0 ? { keptSourceFiles: [...keptReferencingRepoPaths].map(([repoPath, sourceFile]) => ({ repoPath, sourceFile })) } : {}),
      // @decision 0a783fb2 — a content-parsed keep names no live entry to clear by
      // id, so it never joins `stillBlockedCoOccupants` below — only this field.
      ...(keptContentRepoPaths.size > 0 ? { contentKeptRepoPaths: [...keptContentRepoPaths.keys()] } : {}),
      // @decision 25d0d45b (Round 4) — a disclosure for whichever content-kept repoPath(s) are, right
      // now, genuinely refused by a DIFFERENT identity's own entry — never a route for them.
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
      // @decision 0a783fb2 (Code Review 47289f8d, MINOR) — an EXPLICIT flag, never
      // left for a caller to re-derive from an empty `referencingRepoPaths` (that misfires the instant
      // `latchKept` is true SOLELY because `contentKeptRepoPaths` fired).
      ...(anyKeptUnattributed ? { unattributed: true as const } : {}),
      // @decision b11056a9 — only meaningful (and only computed) when a latch was kept; the still-present
      // subset, so a name a later step of this call removed again is never reported.
      ...(unlinkFailedLive.length > 0 ? { unlinkFailedFiles: unlinkFailedLive } : {}),
      // @decision 182c01cc (round 3, M1) — a repoPath BOTH kept and relocated is named ONCE, with BOTH
      // routes (never deduped down to one — see BlockedCoOccupant's own doc + the decision record).
      //
      // @decision 25d0d45b (Round 4) — every remaining entry already passed `reclassifyNonLiveReferencing`
      // above (genuinely live) — route via `blockedCoOccupantForReferencer`, never the bare
      // `blockedCoOccupant`, which wrongly assumes `sf` is always `rp`'s own physical file.
      stillBlockedCoOccupants: [
        ...[...relocatedCoOccupants.entries()].map(([rp, sf]) => {
          const keptSf = keptReferencingRepoPaths.get(rp);
          return keptSf !== undefined ? blockedCoOccupantBothRoutes(rp, sf, keptSf) : blockedCoOccupant(rp, sf);
        }),
        ...[...keptReferencingRepoPaths.entries()].filter(([rp]) => !relocatedCoOccupants.has(rp)).map(([rp, sf]) => blockedCoOccupantForReferencer(rp, sf)),
        ...[...orphanReferencingRepoPaths.entries()].map(([rp, sf]) => blockedCoOccupantForReferencer(rp, sf)),
      ],
    };
  }
  // @decision 4b6c8d24 — the clean, nothing-kept success case must still disclose what was actually
  // lifted; see the decision record for the two-path asymmetry this closes.
  return {
    wasQuarantined: anythingProcessed,
    liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
    anyWriteFailed,
    ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
    stillBlockedCoOccupants: [],
  };
}

/** True when `entry` carries `identity` (a {@link directPathIdentity}) as a folded-in contributor.
 *
 * @decision 3b1944b6 (Round 6, CR4 finding 3) — keep the `reducedContributorRepoPaths` arm, or a reduced-out identity reads as free.
 *
 * Shared by {@link ownIdentityEntryFor} and {@link routeIdsReleaseOnlyClaimant}: one definition of "contributor". */
function entryNamesIdentityAsContributor(entry: MergeQuarantineEntry, identity: string): boolean {
  return (entry.contributorRepoPaths?.some((c) => directPathIdentity(c) === identity) ?? false)
    || (entry.reducedContributorRepoPaths?.includes(identity) ?? false);
}

/** For a repoPath that is NOT currently resolvable, its OWN recorded entry (active, any key; else
 *  pending) by {@link directPathIdentity} — never the generic key-based lookup, which can surface an
 *  unrelated repo's entry merely occupying the same walked-up key (card 883e29bc, round 2). Also matches
 *  an entry whose own `contributorRepoPaths` (82032b5c) names `repoPath` — a degraded occupant's own
 *  historical contributor has no record of its own at all (it rides entirely on the host's), so without
 *  this a contributor's own identity is unenforceable regardless of relocation, boot, or any other
 *  lifecycle stage (card 58ae4b34). A RESOLVABLE contributor (the common case — a real subdirectory of
 *  its host, e.g. 82032b5c round 6's own sibling shape) never reaches this function at all: {@link
 *  resolveQuarantineFor} only calls it for an unresolvable repoPath, and a resolvable subdirectory is
 *  already independently enforced via ordinary ancestor-walk key-collapse.
 *
 *  @decision 58ae4b34 (round 2) — own-identity wins over a contributor match, across both tiers, always.
 *  See the decision record's "Round 2" section for the Y-is-both-things repro this closes.
 *
 *  Returns undefined when repoPath has no entry of its own, and is contributor to none, at all. */
function ownIdentityEntryFor(repoPath: string, excludedEntries?: ReadonlySet<MergeQuarantineEntry>): MergeQuarantineEntry | undefined {
  const identity = directPathIdentity(repoPath);
  const isOwnIdentity = (entry: MergeQuarantineEntry): boolean => !excludedEntries?.has(entry) && directPathIdentity(entry.repoPath) === identity;
  const isContributor = (entry: MergeQuarantineEntry): boolean => !excludedEntries?.has(entry) && entryNamesIdentityAsContributor(entry, identity);
  for (const entry of activeQuarantines.values()) {
    if (isOwnIdentity(entry)) return entry;
  }
  const ownPending = pendingUnresolvedQuarantines.find((p) => isOwnIdentity(p.entry));
  if (ownPending) return ownPending.entry;
  for (const entry of activeQuarantines.values()) {
    if (isContributor(entry)) return entry;
  }
  return pendingUnresolvedQuarantines.find((p) => isContributor(p.entry))?.entry;
}

/**
 * @decision 3b1944b6 (Round 7, finding 3) — a bare `ownIdentityEntryFor(c)` is a tautology; a bare
 * exclusion of `entry` instead regresses `(round5-liftedpair)`'s own tested under-report fix.
 *
 * @decision 3b1944b6 (Round 8, finding 3) — Round 7's own fix (`reducedCandidateStillEntangled`, keyed
 * on the active map alone) missed tier-3/4 PENDING resolution (q3.mjs under-reported). Replaced below.
 *
 * Whether a `reducedContributorRepoPaths` member `c` is STILL genuinely blocked by `entry` right now —
 * i.e. clearing `entry` will actually free `c`'s own outstanding token too — as opposed to a "shape A"
 * member whose own, independent record was already fully and separately cleared, with nothing of its own
 * left inside `entry` at all. `ownIdentityEntryFor(c)` alone cannot tell these two shapes apart: BOTH
 * land `c` in the exact same `reducedContributorRepoPaths` array, and `entry` is ALWAYS a self-match for
 * its own member — but excluding `entry` outright is ALSO wrong: a genuine union-contributor (card
 * 64119847/8a1bc2ef) whose token really is folded into `entry`'s own token set is, by definition, blocked
 * by NOTHING ELSE either, so excluding `entry` would wrongly stop reporting it as lifted when `entry` is
 * fully cleared (card 4b6c8d24's own CR3 item 3 fix, `(round5-liftedpair)`).
 *
 * The fix: snapshot `c`'s REAL current blocker via {@link stillBlockedEntryFor} — the ONE shared, pure
 * mirror every other disclosure site already trusts, covering every tier (active, pending, ancestor-alias,
 * contributor) — called BEFORE `entry`'s own deletion/splice, and compare the blocker's own identity to
 * `entry`'s. A union-contributor whose own `.git` was never restored still resolves to `entry` (still
 * entangled — count it, `(round5-liftedpair)`). A shape-A member whose own `.git` came back resolves to
 * its own, now-independent nothing (already free — do NOT count it, `(round7-p6)`).
 */
function reducedCandidateBlockedByEntry(c: string, entry: MergeQuarantineEntry): boolean {
  const blocker = stillBlockedEntryFor(c);
  return !!blocker && directPathIdentity(blocker.repoPath) === directPathIdentity(entry.repoPath);
}

/**
 * Whether ANY in-memory record for `repoPath`'s own identity — active tier OR pending tier, every object
 * sharing the identity, never just the first match — carries `provenanceUnknown`. A fresh read of a
 * physical latch file (e.g. {@link protectOccupantContentBeforeDelete}'s own read of `final`) can be
 * durably STALE relative to this: {@link detectUnknownProvenance} is a pure in-memory boot-time inference
 * that becomes durable on disk only when SOME OTHER write happens to persist it that same boot — a
 * degraded occupant whose file is left "AS WRITTEN", or one already correctly filed at its own
 * ancestor-walked key with nothing to migrate, can carry `provenanceUnknown:true` in memory while the
 * physical bytes never reflect it (card `4913e721`).
 *
 * Deliberately NOT {@link ownIdentityEntryFor} — that returns the single FIRST match, right for "the one
 * entry a query should treat as its own blocker," but wrong for a STICKY OR: `d4b25feb`'s own "two
 * objects per identity" case (one active-only, one pending-only, disjoint tokens) means the mark can sit
 * on the object this function would NOT have returned.
 *
 * @decision 4913e721
 */
function inMemoryProvenanceUnknownFor(repoPath: string): boolean {
  const identity = directPathIdentity(repoPath);
  for (const entry of activeQuarantines.values()) {
    if (directPathIdentity(entry.repoPath) === identity && entry.provenanceUnknown) return true;
  }
  return pendingUnresolvedQuarantines.some((p) => directPathIdentity(p.entry.repoPath) === identity && p.entry.provenanceUnknown);
}

/** The entry a query for `repoPath` should treat as ITS OWN blocker: {@link ownIdentityEntryFor} when
 *  repoPath is currently unresolvable and has one, else the ordinary key-based {@link
 *  activeMergeQuarantineFor} (unchanged for the resolvable case, and the fallback — an ancestor's own
 *  fail-closed signal is still legitimate — when repoPath has no entry of its own). Shared by {@link
 *  assertRepoNotQuarantined} and {@link clearMergeQuarantineReporting} (card 883e29bc, round 2, findings
 *  1/2) so the two never disagree about which entry a given repoPath is actually blocked by. */
function resolveQuarantineFor(repoPath: string): MergeQuarantineEntry | undefined {
  if (!isRepoPathCurrentlyResolvable(repoPath)) {
    const own = ownIdentityEntryFor(repoPath);
    if (own) return own;
  }
  return activeMergeQuarantineFor(repoPath);
}

/** Test-only pass-through to {@link resolveQuarantineFor} — the real, MUTATING lookup
 *  {@link assertRepoNotQuarantined} itself calls. Lets a test cross-check it against the PURE
 *  {@link stillBlockedEntryFor} peek for enforcement-equivalence (card 1dd00dca) without being able to
 *  call the unexported function directly. Never imported by `index.ts` — the `TestOnly` suffix is
 *  load-bearing, same precedent as this module's other `TestOnly` exports. */
export function resolveQuarantineForTestOnly(repoPath: string): boolean {
  return resolveQuarantineFor(repoPath) !== undefined;
}

/**
 * @decision 4b6c8d24 (round 2) — re-resolve via {@link ownIdentityEntryFor}, a PURE identity scan; never
 * `resolveQuarantineFor`/`activeMergeQuarantineFor` here — querying either can itself mutate state.
 */
function resolveReleasedAndLiftedRepoPaths(candidates: ReadonlySet<string>, excludeRepoPaths: ReadonlySet<string>, addressedRepoPaths: readonly string[] = []): { released: string[]; lifted: string[]; releasedStillBlocked: ReleasedStillBlockedEntry[] } {
  const released: string[] = [];
  const lifted: string[] = [];
  const releasedStillBlocked: ReleasedStillBlockedEntry[] = [];
  for (const candidate of candidates) {
    if (excludeRepoPaths.has(candidate)) continue;
    // RELEASED = this clear discarded the candidate's own tokens (the pre-97516691 meaning of "lifted").
    if (ownIdentityEntryFor(candidate)) continue;
    released.push(candidate);
    // @decision 97516691 — lifted = released AND `!stillBlockedEntryFor` (pure mirror of the assert); a
    // released-but-still-blocked candidate goes to `releasedStillBlocked`, never silently dropped.
    const blocker = stillBlockedEntryFor(candidate);
    if (blocker) {
      const entry = releasedStillBlockedEntryFor(candidate, blocker.repoPath, addressedRepoPaths);
      if (entry) releasedStillBlocked.push(entry);
    } else lifted.push(candidate);
  }
  return { released, lifted, releasedStillBlocked };
}

/**
 * @decision 97516691 — the ONE rule for what `releasedStillBlockedRepoPaths` may name; never inline it.
 * Omits an ADDRESSED candidate and a self-blocked one (both reported via `stillQuarantined`/`reason`).
 */
function releasedStillBlockedEntryFor(candidate: string, blockerRepoPath: string, addressedRepoPaths: readonly string[]): ReleasedStillBlockedEntry | undefined {
  const candidateIdentity = directPathIdentity(candidate);
  if (addressedRepoPaths.some((a) => directPathIdentity(a) === candidateIdentity)) return undefined;
  if (directPathIdentity(blockerRepoPath) === candidateIdentity) return undefined;
  return { repoPath: candidate, blockedByRepoPath: blockerRepoPath };
}

/**
 * @decision 4b6c8d24 (round 3, R1) — a STICKY OR, never a plain `.set()` — a later unmarked candidate
 * sharing an identity must never reset an earlier `true` to `false`. Keyed by {@link directPathIdentity}.
 */
function markProvenanceCandidate(map: Map<string, boolean>, repoPath: string, flag: boolean): void {
  const key = directPathIdentity(repoPath);
  map.set(key, (map.get(key) ?? false) || flag);
}

/**
 * @decision 4b6c8d24 (round 2) — fires ONLY for a candidate that made it into the final, re-resolved
 * `lifted` list, keyed by that candidate's own pre-clear `provenanceUnknown` flag — never for a
 * protected-but-still-blocked occupant's own mark. See the decision record.
 */
function anyLiftedCandidateProvenanceUnknown(released: readonly string[], provenanceByCandidate: ReadonlyMap<string, boolean>): boolean {
  // 97516691: called over the RELEASED set (tokens discarded), not the admitted subset.
  return released.some((rp) => provenanceByCandidate.get(directPathIdentity(rp)) === true);
}

/**
 * UNCONDITIONAL clear for `repoPath`. Called from exactly one place in this module: {@link
 * clearMergeQuarantineReporting} — itself the thin wrapper the human-only loopback REST route
 * (`POST /internal/merge-quarantine/clear`, gateway/server.ts) delegates to. A RESTORED quarantine
 * (re-entered at boot) can ONLY ever be cleared this way, since the original in-process promise chain(s)
 * that could auto-clear it are gone once the process(es) that held them have exited.
 *
 * When `repoPath` is NOT currently resolvable, a freshly-recomputed `canonicalRepoLockKey(repoPath)` can
 * walk UP past repoPath's own absence to an ENCLOSING repo's real key and lift ITS unrelated quarantine
 * instead of repoPath's own — `abccee85` deliberately kept this function on the fresh key for the
 * RESOLVABLE case; only the unresolvable branch is redirected to {@link clearMergeQuarantineByRecordedPath}.
 *
 * @decision 883e29bc — delegate to clearMergeQuarantineByRecordedPath (resolves by STORED identity)
 * instead, when repoPath is not currently resolvable.
 *
 * For the RESOLVABLE case: if `repoPath`'s OWN identity ALSO has a genuine active record at a key other
 * than the fresh one, this clears via the shared {@link tryClearMergeQuarantineByOwnIdentity} helper
 * instead of the plain fresh-key call below — the fresh key might belong to an unrelated ancestor instead
 * of repoPath's own record. Otherwise (the common case — no own record elsewhere, or none at all), the
 * fresh-key call below runs exactly as before this card, including when NOTHING is active there at all
 * (the deliberate, abccee85-documented ancestor-collapse clear for a registry-bound subdirectory with no
 * independent identity, AND card 07e3ad30's own foreign-occupant file-protection at that bare key).
 *
 * @decision 3b1944b6 — never key the shared-helper decision on `ownMatchesElsewhere.length` (Round 1's
 * own trigger — missed the degraded-twin-only shape) — key it on `freshIsForeign` (Round 2) instead; see
 * the decision record's "Round 2" section.
 *
 * @decision 882d6cff (round 4) — returns the unresolvable branch's own result (`latchKept`/
 * `referencingRepoPaths` when a shared latch survives); the resolvable branch's own result, when routed
 * through the shared helper (card 3b1944b6), can now ALSO carry `stillQuarantined` — never otherwise.
 */
export function clearMergeQuarantine(repoPath: string): { wasQuarantined: boolean; reason?: string; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[];provenanceUnknown?: true; stillQuarantined?: true; refusedBeforeClear?: true; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; unlinkFailedFiles?: string[]; stillBlockedCoOccupants: BlockedCoOccupant[] } {
  if (!isRepoPathCurrentlyResolvable(repoPath)) {
    return clearMergeQuarantineByRecordedPath(repoPath);
  }
  const freshKey = canonicalRepoLockKey(repoPath);
  const identity = directPathIdentity(repoPath);
  const { matched } = activeMatchesAndLiftedKeysFor(identity);
  const freshEntry = activeQuarantines.get(freshKey);
  // @decision 3b1944b6 (Round 3) — never drop `freshKey !== identity`: a path owning its own key is
  // never foreign, even if a union there merely NAMES another path as `.repoPath` — treating it as
  // foreign would wrongly reduce instead of fully lifting a repo clearing its own, genuinely-owned key.
  //
  // @decision 3b1944b6 (Round 2) — the fresh key is occupied by a GENUINELY FOREIGN identity (never
  // repoPath's own) — the exact shape the over-clearing bug needs. `matched` can never itself contain
  // `freshKey` when this is true (it only ever holds entries sharing `identity`).
  const freshIsForeign = freshKey !== identity && !!freshEntry && directPathIdentity(freshEntry.repoPath) !== identity;
  if (freshIsForeign) {
    const hasOwnPendingMatch = pendingUnresolvedQuarantines.some((p) => directPathIdentity(p.entry.repoPath) === identity);
    if (matched.length === 0 && !hasOwnPendingMatch) {
      // @decision 3b1944b6 (Round 2, checkpoint-approved) — repoPath's own identity may still be folded
      // into the foreign entry as a `contributorRepoPaths` entry (card 8a1bc2ef's cross-tier sibling
      // absorption). REDUCE that case — never the plain fresh-key clear. See the decision record's "Round 2".
      if (freshEntry!.contributorRepoPaths?.some((c) => directPathIdentity(c) === identity)) {
        return reduceForeignUnionContributor(freshEntry!, identity);
      }
      // @decision 3b1944b6 (Round 4) — repoPath was ALREADY reduced out of this union by an earlier
      // `/clear(repoPath)` (or carried through a reboot); `contributorRepoPaths` no longer names it, so
      // without this marker the call falls through to scenario B and re-lifts the WHOLE union.
      if (freshEntry!.reducedContributorRepoPaths?.includes(identity)) {
        return reduceForeignUnionContributor(freshEntry!, identity);
      }
      // repoPath has NO record of its own, anywhere (neither tier, nor folded in as a contributor, nor
      // previously reduced out of one) — the deliberate, abccee85-documented ancestor-collapse clear for a
      // registry-bound subdirectory with no independent identity of its own (scenario B). Unchanged: still
      // the plain fresh-key clear, foreign occupant and all.
      return clearMergeQuarantineByKey(freshKey, repoPath, undefined, true);
    }
    // repoPath has its own record (active elsewhere, and/or pending) while the fresh key belongs to a
    // DIFFERENT identity entirely — NEVER touch the fresh key in this branch (that is exactly the
    // over-clearing bug this card closes). Clear every one of repoPath's own active records instead,
    // including a degraded dual-arm twin (never excluded here, unlike the `!freshIsForeign` branch below
    // — there is no "fresh key's own tie/reduce logic" to defer to when the fresh key isn't repoPath's
    // own), via the shared helper's `"unreduced"` pending mode — never `"broad"`, which regressed this
    // card's own Round 1 AJ scenario by re-sweeping an already-reduced twin a second time.
    //
    // @decision 3b1944b6 (Round 6, CR4 finding 1) — "shape A": stamp the foreign entry reduced FIRST,
    // before touching repoPath's own record (never after — that left a crash/write-failure window
    // reopening the over-clear). Refuse outright on a durable-write failure.
    //
    // @decision 3be11be4 (Round 2, item 3) — check this card's own guard BEFORE preClearForeignKeyStamp:
    // that function's own fresh canonicalRepoLockKey walk can coincidentally resolve to an UNRELATED
    // foreign entry and durably stamp it even though this call ultimately refuses. See the decision record.
    for (const m of matched) {
      const liveEntry = activeQuarantines.get(m.key);
      if (liveEntry && selfClearRefusesForStaleKeyContributors(liveEntry)) {
        return refuseSelfClearStaleKeyContributors(liveEntry, m.key);
      }
    }
    // @decision 3b1944b6 (Round 8/CR7 item 2) — pass this branch's OWN already-computed
    // `matched.length > 0 || hasOwnPendingMatch` explicitly — the one fact that got us into this branch
    // in the first place — never let the (now-required) parameter be inferred by the chokepoint itself.
    const preClear = preClearForeignKeyStamp(repoPath, matched.length > 0 || hasOwnPendingMatch);
    if (!preClear.ok) {
      // @decision 3b1944b6 (Round 8, finding 2) — `refusedBeforeClear:true` marks THIS as a genuine
      // preClear refusal, distinct from `stillQuarantined` — see clearMergeQuarantineReporting's own doc.
      return { wasQuarantined: true, reason: preClear.reason, liftedRepoPaths: [], stillQuarantined: true, refusedBeforeClear: true, stillBlockedCoOccupants: [] };
    }
    const own = tryClearMergeQuarantineByOwnIdentity(repoPath, "unreduced", matched);
    // `matched.length > 0 || hasOwnPendingMatch` guarantees `own.matched === true` here; the fallback
    // below is defensive only, never expected to run.
    return own.matched ? own.result : clearMergeQuarantineByKey(freshKey, repoPath, undefined, true);
  }
  // Fresh key is NOT foreign (either genuinely empty, or already repoPath's own identity) — byte-identical
  // to this card's own Round 1 behavior.
  //
  // A matched entry other than the fresh key counts only when it is a GENUINELY independent active
  // raise — never a degraded dual-arm twin (883e29bc) also referenced by `pendingUnresolvedQuarantines`
  // by object reference (card 64119847's own P). A dual-tracked twin must be left entirely to the fresh
  // key's own clearMergeQuarantineByKey call and its internal tie/reduce logic.
  //
  // @decision 3b1944b6 — never independently clear a dual-tracked twin here — see the decision record
  // for the regression (a surviving private token destroyed a second time) this exclusion closes.
  const ownMatchesElsewhere = matched.filter((m) => {
    if (m.key === freshKey) return false;
    const entry = activeQuarantines.get(m.key);
    return !!entry && !pendingUnresolvedQuarantines.some((p) => p.entry === entry);
  });
  if (ownMatchesElsewhere.length === 0) {
    // @decision 3be11be4 — refuse rather than destroy a genuinely separate contributor when repoPath won
    // this union's naming race (3b1944b6's mirror) but doesn't own freshKey; never when it genuinely does.
    if (!!freshEntry && directPathIdentity(freshEntry.repoPath) === identity && selfClearRefusesForStaleKeyContributors(freshEntry)) {
      return refuseSelfClearStaleKeyContributors(freshEntry, freshKey);
    }
    // Byte-identical to before this card: a single, unconditional clearMergeQuarantineByKey at the fresh
    // key — covers the ordinary case, the ancestor-collapse fallback, AND every dual-tracked-twin shape.
    // @decision 656fdf39 (CR d1e02886 round 3) — `true`: this is one of the three identity-wide routes.
    // @decision 1b49fb56 — disclose a same-identity pending entry this key-addressed clear left standing.
    return discloseStillBlockedAfterKeyClear(repoPath, clearMergeQuarantineByKey(freshKey, repoPath, undefined, true));
  }
  // repoPath's own identity has a genuinely independent active record elsewhere (the over-clearing bug,
  // or the round-5-finding-3 multi-key-twin shape). Clear it there too — but never silently drop the
  // fresh key: include its own match when one exists, or a `mustRun` synthetic target when the fresh key
  // is genuinely EMPTY (card 07e3ad30's own foreign-occupant file-protection at a bare key) — but NEVER
  // when the fresh key holds a real, FOREIGN (different-identity) active entry, which must never be
  // touched by clearing repoPath (the original over-clearing bug this card closes).
  const freshMatch = matched.find((m) => m.key === freshKey);
  const overrideTargets = freshMatch
    ? [freshMatch, ...ownMatchesElsewhere]
    : freshEntry
      ? ownMatchesElsewhere
      : [{ key: freshKey, repoPath, mustRun: true as const }, ...ownMatchesElsewhere];
  // `"none"`: never the broad, unconditional pending sweep here — see tryClearMergeQuarantineByOwnIdentity's
  // own doc for the regression that sweep caused when reached through this caller.
  const own = tryClearMergeQuarantineByOwnIdentity(repoPath, "none", overrideTargets);
  // `overrideTargets` is never empty, so `own.matched` is guaranteed true here; the fallback below is
  // defensive only, never expected to run.
  return own.matched ? own.result : clearMergeQuarantineByKey(freshKey, repoPath, undefined, true);
}

/**
 * The tail of {@link clearMergeQuarantine}'s ordinary `!freshIsForeign` clear, a direct
 * {@link clearMergeQuarantineByKey} call that runs no pending pass afterwards — so a same-identity pending
 * entry it deliberately leaves (a "reduce"-planned twin keeping its private token, 64119847; or an untied
 * one) still blocks `repoPath` while the raw result read as a clean success. (The `"none"` route is
 * already truthful: its helper composes `stillQuarantined` itself.) Re-resolves with the PURE {@link stillBlockedEntryFor} AFTER the clear and, when `repoPath`
 * is still blocked, returns `stillQuarantined:true` plus the SAME reason text the project-resolved wrapper
 * composes. Disclosure only: it never clears anything (the identity-wide sweep is clear-by-path's job), never
 * sets `refusedBeforeClear` (that marks a pre-clear refusal), and never names the queried identity as lifted.
 *
 * @decision 1b49fb56 — never call `resolveQuarantineFor`/`activeMergeQuarantineFor` here: both mutate
 * (lazy graduation, sibling absorb) and would change the very state being disclosed.
 */
function discloseStillBlockedAfterKeyClear<R extends ReturnType<typeof clearMergeQuarantine>>(repoPath: string, result: R): R {
  if (result.stillQuarantined) return result;
  const after = stillBlockedEntryFor(repoPath);
  if (!after) return result;
  const queriedIdentity = directPathIdentity(repoPath);
  const { relocated } = splitCoOccupants(result.stillBlockedCoOccupants, result.referencingRepoPaths);
  const reason = withUnlinkFailedClause(
    composeReasonWithRelocated(
      [stillQuarantinedReason(after, repoPath), liveForeignBlockedOrderClause(result.referencingRepoPaths ?? [], new Map(result.contentKeptBlockedBy?.map((e) => [e.repoPath, e.blockedBy])))].filter((s) => s !== "").join(" "),
      relocated,
    ),
    result.unlinkFailedFiles ?? [],
  );
  return {
    ...result,
    stillQuarantined: true as const,
    reason,
    liftedRepoPaths: result.liftedRepoPaths.filter((rp) => directPathIdentity(rp) !== queriedIdentity),
    ...(result.releasedRepoPaths ? { releasedRepoPaths: result.releasedRepoPaths.filter((rp) => directPathIdentity(rp) !== queriedIdentity) } : {}),
  };
}

/**
 * Reduce `entry` — a FOREIGN union `/clear`'s own fresh key resolved to, which has `identity` folded in
 * only as a `contributorRepoPaths` entry (never as `entry.repoPath` itself) — by dropping that membership
 * claim alone and recording it durably in `reducedContributorRepoPaths` (Round 4) — see that field's own
 * doc comment on {@link MergeQuarantineEntry} for why: dropping `contributorRepoPaths`'s own membership
 * record erases the only evidence `identity` was ever folded in, so a LATER `/clear` against the same
 * `identity` would otherwise see nothing left to reduce and wrongly fall through to scenario B's
 * ancestor-collapse clear — this durable marker routes that later call back to this SAME reduce arm (an
 * idempotent no-op) instead. Never touches `tokens` or `armedKeys`: tokens are a flat, unordered set with
 * no per-contributor tagging (see {@link unionQuarantineEntries}'s own doc), so once absorbed, `identity`'s
 * own token cannot be distinguished from the union's other token(s) to remove it specifically — "lifting"
 * `identity` here can only ever mean removing its own recorded membership, never its token.
 *
 * @decision 3b1944b6 (Round 2) — never add token-level removal here even if a future field makes it look
 * possible: a real probe proved the union's own owner can still fully lift it (own `/clear`/clear-by-path/
 * clear-by-id) with `identity`'s token left outstanding, so there is no safety reason to attempt it.
 *
 * @decision 3b1944b6 (Round 4) — the durable rewrite below targets ONLY a key with a real latch file on
 * disk right now, never minting a fresh one at a key `identity`'s own absorption already deleted — a bare
 * `liveArmedKeysOf`/`entryStillOwnsKey` scan alone could still count that deleted key as "owned".
 */
function reduceForeignUnionContributor(entry: MergeQuarantineEntry, identity: string): { wasQuarantined: boolean; liftedRepoPaths: string[]; stillBlockedCoOccupants: BlockedCoOccupant[] } {
  const remainingContributors = (entry.contributorRepoPaths ?? []).filter((c) => directPathIdentity(c) !== identity);
  const reducedContributorRepoPaths = [...new Set([...(entry.reducedContributorRepoPaths ?? []), identity])];
  let updated: MergeQuarantineEntry = {
    ...entry,
    contributorRepoPaths: remainingContributors.length > 0 ? remainingContributors : undefined,
    reducedContributorRepoPaths,
  };
  replaceEntryEverywhere(activeQuarantines, entry, updated);
  const ownedKeys = liveArmedKeysOf(updated).filter((k) => entryStillOwnsKey(k, updated) && fs.existsSync(quarantinePathForKey(k)));
  // @decision 4e987303 — THE CARD'S OWN PROBED CASE: thread the ADOPTED entry forward each iteration —
  // a stale captured `updated` is what let a reconciled reingest (a keptUnreadableLatchFiles basename
  // becoming readable again) get silently overwritten by the next plain write. See the decision record.
  // @decision 4e987303 (round 3, M2) — `droppedHere` is THIS call's own removal only, never the whole
  // sticky `reducedContributorRepoPaths` set — a marked key's disk union would otherwise resurrect it.
  // @decision 4e987303 (round 4) — `identity` (already a `directPathIdentity` value) IS the drop set
  // itself now — the chokepoint compares contributorRepoPaths by identity, never raw string equality.
  const droppedHere: DroppedSets = { ...NO_DROPS, contributorRepoPaths: new Set([identity]) };
  for (const k of ownedKeys) {
    const result = writeLatchAndAdopt(activeQuarantines, updated, droppedHere, false, k, false, false);
    if (result === false) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced contributor set for ${updated.repoPath}'s own union entry at key ${k} after clearing contributor ${identity} — the PRE-EXISTING durable state there is left UNTOUCHED, so a restart before this is fixed may re-list the already-cleared contributor.`);
    } else {
      updated = result;
    }
  }
  // Nothing is reported as lifted here — `identity`'s own token is still physically outstanding inside
  // the union (see this function's own doc). `clearMergeQuarantineReporting`'s own `after = stillBlockedEntryFor`
  // check (unaffected by `contributorRepoPaths`, since it resolves by KEY) independently reports the
  // union's own owner as still-quarantining `identity` — this return value is deliberately minimal.
  return { wasQuarantined: true, liftedRepoPaths: [], stillBlockedCoOccupants: [] };
}

/**
 * THE single reason-builder for refusing to clear `entry` BY its own recorded `.repoPath` when that
 * repoPath only won this union's naming race by raise-order (never because it owns `key`) and a genuinely
 * separate contributor is still folded in — card 3b1944b6's mirror shape. Reused at both of this card's
 * own guard sites (and nowhere else) so the wording can never drift between them; reuses {@link
 * ambiguousIdentitiesFor}/{@link remediationTextFor}, the SAME machinery clear-by-id's own pre-existing
 * ambiguity refusal already uses, so a human sees ONE consistent disclosure regardless of which route they
 * called.
 *
 * @decision 3be11be4 — never call this for a repoPath that genuinely owns `key` — that is the
 * pre-existing, intentional "self-clear by the entry's own real identity releases everything, including
 * contributors" behavior; see the decision record.
 */
function refuseSelfClearStaleKeyContributors(entry: MergeQuarantineEntry, key: string): { wasQuarantined: true; reason: string; liftedRepoPaths: string[]; stillQuarantined: true; refusedBeforeClear: true; stillBlockedCoOccupants: BlockedCoOccupant[] } {
  const ambiguous = ambiguousIdentitiesFor(key, entry);
  const contributors = ambiguous.contributorRepoPaths;
  // @decision 3be11be4 (Round 4, MINOR-2) — a LEGACY entry must NEVER claim "does not own this key" —
  // Loom never established that (in CASE 1/2's own shape it genuinely DOES own it); say it can't tell.
  //
  // @decision 6de79dc0 — a THIRD shape: `entry` genuinely owns `key` itself but is ALSO armed at a
  // separate key a genuinely different repo's own raise owns — it owns `key`, just not every key it holds.
  //
  // @decision 6de79dc0 (CR round 2, MINOR-1) — and a FOURTH: `entry` owns `key` but
  // `genuineContributorKeys` is absent (fired via the BROAD legacy fallback, not a verified per-key fact)
  // — same "Loom cannot tell" honesty 3be11be4's own Round-4 MINOR-2 gives a missing `identityAtRaise`.
  const entryOwnsKey = entry.identityAtRaise !== undefined && entry.identityAtRaise === key;
  // @decision 398f476c — boot-union shape: name the occupant whose own latch file sits at this key.
  const bootOccupants = bootUnionOccupantContributors(entry);
  const ownershipClause = bootOccupants.length > 0
    ? `'${entry.repoPath}' was unioned with ${bootOccupants.map((p) => `'${p}'`).join(", ")}, a separate quarantine whose own latch file occupies this key (it cannot be cleared by its own path while unioned)`
    : entry.identityAtRaise === undefined
    ? `'${entry.repoPath}' was raised before Loom recorded a raise-time identity for it, so Loom cannot tell whether it genuinely owns this key or not`
    : !entryOwnsKey
      ? `'${entry.repoPath}' is this union's own recorded name purely because it raised first — it does not own this key itself`
      : entry.genuineContributorKeys === undefined
        ? `'${entry.repoPath}' genuinely owns this key itself, but is ALSO armed at a separate key from before Loom recorded which key (if any) a genuine contributor came in at, so Loom cannot tell whether that separate key is a genuinely different repo's own raise or merely a stale artifact of this entry's own history`
        : `'${entry.repoPath}' genuinely owns this key itself, but is ALSO armed at a separate key that a genuinely different, independently-raised repo owns`;
  // @decision 6de79dc0 (CR round 3, MAJOR) — the fact `remediationTextFor` needs is ENTRY-level (does
  // `entry` own ANY of its own live-armed keys), never this function's own PER-`key` `entryOwnsKey` —
  // see {@link entryGenuinelyOwnsALiveArmedKeyOfItsOwn}'s own doc.
  const ownKeyOwnership = entryGenuinelyOwnsALiveArmedKeyOfItsOwn(entry);
  return {
    wasQuarantined: true,
    reason: `${ownershipClause} — and ${contributors.length} other identit${contributors.length === 1 ? "y" : "ies"} ` +
      `(${contributors.map((p) => `'${p}'`).join(", ")}) had their own, genuinely separate raise folded into this same union${bootOccupants.length > 0 ? "" : " at runtime"}; clearing '${entry.repoPath}' here would destroy ` +
      `${contributors.length === 1 ? "that identity's" : "those identities'"} own quarantine too, with no way to release only '${entry.repoPath}'s own hold (tokens are not tracked per contributor). ` +
      `Nothing was cleared. ${remediationTextFor([entry.repoPath], ambiguous, false, ownKeyOwnership, broadUnionTargetFor(entry.repoPath).accepts)}.`,
    liftedRepoPaths: [],
    stillQuarantined: true,
    refusedBeforeClear: true,
    stillBlockedCoOccupants: [],
  };
}

/**
 * Durably records `identity` in `entry`'s own `reducedContributorRepoPaths` WITHOUT touching anything
 * else on `entry` — the SAME marker {@link reduceForeignUnionContributor} stamps, applied to a SECOND
 * entry shape: `identity` was NEVER a `contributorRepoPaths` member of `entry` at all (no union, no
 * absorption ever folded them together) — `identity` merely held its own, fully independent record that
 * happened to COLLAPSE onto `entry`'s own key once `identity`'s own `.git` disappeared (card 3b1944b6's
 * own "shape A"). `clearMergeQuarantine`'s `freshIsForeign` branch already clears that independent record
 * correctly, the first time, via `tryClearMergeQuarantineByOwnIdentity` — but once it's gone, nothing
 * records that `identity` was ever here, so a SECOND `/clear(identity)` would otherwise look identical to
 * "never had a record here at all" and wrongly fall through to the ancestor-collapse clear, lifting
 * `entry` too. This call site's own marking closes that exact reopening, mirroring
 * `reduceForeignUnionContributor`'s write discipline (one tmp+rename, only ever at a key that already has
 * a real file on disk).
 *
 * @decision 3b1944b6 (Round 5) — Lead ruling, CR3 item 4: the SAME `reducedContributorRepoPaths` field
 * covers this shape too — never a second, parallel marker field.
 *
 * Returns `true` only once the marker is GENUINELY durable (every owned, on-disk key's write succeeded).
 * On a write FAILURE, the in-memory mutation is ROLLED BACK (re-pointed to the ORIGINAL `entry`, never
 * left pointing at `updated`) before returning `false` — or a same-process retry would see
 * `reducedContributorRepoPaths.includes(identity)` already true (the idempotent-no-op check above) and
 * skip the write attempt entirely, stranding the marker in-memory-only forever with nothing durable
 * backing it across the exact crash/reboot this marker exists to survive.
 *
 * @decision 3b1944b6 (Round 6, CR4 finding 1) — every caller MUST call this BEFORE touching `identity`'s
 * own record, and REFUSE its own clear outright on `false` (never proceed unmarked).
 */
function markIdentityAsReducedOnForeignKey(entry: MergeQuarantineEntry, identity: string): boolean {
  if (entry.reducedContributorRepoPaths?.includes(identity)) return true; // already marked — idempotent no-op
  let updated: MergeQuarantineEntry = {
    ...entry,
    reducedContributorRepoPaths: [...new Set([...(entry.reducedContributorRepoPaths ?? []), identity])],
  };
  replaceEntryEverywhere(activeQuarantines, entry, updated);
  const ownedKeys = liveArmedKeysOf(updated).filter((k) => entryStillOwnsKey(k, updated) && fs.existsSync(quarantinePathForKey(k)));
  // @decision 4e987303 — thread the ADOPTED entry forward each iteration; on a FAILURE, roll back from
  // whatever `updated` currently is (possibly already adopted from an earlier key in this same loop) to
  // the ORIGINAL `entry` — preserving this function's own pre-existing rollback-on-failure contract.
  for (const k of ownedKeys) {
    const result = writeLatchAndAdopt(activeQuarantines, updated, NO_DROPS, false, k, false, false);
    if (result === false) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist the reduced-contributor marker for ${updated.repoPath}'s own entry at key ${k} after clearing ${identity}'s own record off its stale key — refusing rather than leaving an unpersisted marker in memory.`);
      replaceEntryEverywhere(activeQuarantines, updated, entry);
      return false;
    }
    updated = result;
  }
  return true;
}

/**
 * THE single chokepoint every route that is about to clear `repoPath`'s OWN record must call FIRST —
 * `/clear`, clear-by-path, clear-by-id, and clear-by-token (card 3b1944b6, Round 6, CR4 finding 2 —
 * "rule on the CLASS, not one site," lesson 251). If `repoPath`'s fresh key is genuinely occupied by a
 * FOREIGN entry (never `repoPath`'s own identity), durably stamps `repoPath`'s own identity into that
 * foreign entry's `reducedContributorRepoPaths` marker — via {@link markIdentityAsReducedOnForeignKey} —
 * BEFORE the caller may touch `repoPath`'s own record at all (CR4 finding 1's own atomicity ruling): a
 * marker on the foreign entry while `repoPath`'s own record still exists is harmless (a later call's own
 * non-empty match already wins over the ancestor-collapse clear), so stamping first and refusing on
 * failure costs nothing but a retry, while stamping AFTER risks a crash/write-failure window where
 * `repoPath`'s record is gone and the foreign entry is unmarked.
 *
 * Returns `{ok:true}` as a NO-OP when the fresh key is not foreign at all (empty, or already `repoPath`'s
 * own identity) — nothing to mark. On a genuine durable-write failure, returns `{ok:false, reason}` — the
 * caller MUST refuse its own clear entirely, never proceed unmarked.
 *
 * Deliberately a NO-OP for a currently-UNRESOLVABLE `repoPath`: `canonicalRepoLockKey` degrades to a
 * walked-up ancestor fallback for an unresolvable path, never a trustworthy "this used to be my own key"
 * signal — this shape only ever needs this while `repoPath` is still resolvable (its own `.git` merely
 * gone), mirroring `clearMergeQuarantine`'s own existing resolvability gate.
 *
 * Also deliberately a NO-OP when `identity` has no own record (active OR pending) about to be cleared at
 * all — never merely because the fresh key happens to be foreign. Without this, a route that calls this
 * chokepoint UNCONDITIONALLY (clear-by-path, at its own top, before any match is even looked for) or for
 * an identity that was NEVER independently recorded (a token-route contributor whose token is purely
 * folded into a foreign union's own token set, with no own record of its own) would durably mark the
 * foreign entry as having "reduced" an identity it was never actually clearing — a plain dir with no
 * record, or a pure token-union contributor, is not "repoPath's own record being cleared."
 *
 * @decision 3b1944b6 (Round 6, CR4 finding 2) — call this from EVERY route that clears `repoPath`'s own
 * record, never just `/clear` — a per-site fix regresses the moment a new route is added.
 *
 * @decision 3b1944b6 (Round 7, finding 1) — mirror `clearMergeQuarantine`'s own `matched.length > 0 ||
 * hasOwnPendingMatch` gate HERE, inside the shared chokepoint — see the decision record's "Round 7"
 * section (scenarios D/D2) for the two real over-stamping repros this closes.
 *
 * @decision 3b1944b6 (Round 8, finding 1) — "has an own record SOMEWHERE" is NOT "THIS clear is about to
 * clear that record" — see "Round 8" (q2/q2b) for the token-route repro this closes.
 *
 * @decision 3b1944b6 (Round 8/CR7 item 2) — `ownRecordBeingCleared` is REQUIRED, never inferred here:
 * every caller states what IT already knows it's clearing, so a future route can't silently inherit a
 * coarse default. `identityHasOwnRecordAnywhere` below is the named helper for callers needing it.
 */
function preClearForeignKeyStamp(repoPath: string, ownRecordBeingCleared: boolean): { ok: true } | { ok: false; reason: string } {
  const freshEntry = foreignKeyStampNeeded(repoPath, ownRecordBeingCleared);
  if (!freshEntry) return { ok: true };
  const identity = directPathIdentity(repoPath);
  if (!markIdentityAsReducedOnForeignKey(freshEntry, identity)) {
    return {
      ok: false,
      reason: `could not durably mark '${identity}' as reduced on '${freshEntry.repoPath}'s own quarantine before clearing it — refusing to clear '${repoPath}' to avoid losing track of it; retry, or clear '${freshEntry.repoPath}'s own quarantine instead.`,
    };
  }
  return { ok: true };
}

/** The decision half of {@link preClearForeignKeyStamp}: the foreign fresh-key occupant that must be stamped
 *  before clearing `repoPath`'s own record, or `undefined` when no stamp is needed. Mutates nothing (it does
 *  read the filesystem via `canonicalRepoLockKey`/`directPathIdentity`).
 *  @decision 8e8bc0be — split out so "is a stamp needed" has one definition; the stamp WRITE can still fail
 *  at runtime (`refusedBeforeClear`), which no predicate can foresee. */
function foreignKeyStampNeeded(repoPath: string, ownRecordBeingCleared: boolean): MergeQuarantineEntry | undefined {
  if (!isRepoPathCurrentlyResolvable(repoPath)) return undefined;
  const freshKey = canonicalRepoLockKey(repoPath);
  const identity = directPathIdentity(repoPath);
  const freshEntry = activeQuarantines.get(freshKey);
  const freshIsForeign = freshKey !== identity && !!freshEntry && directPathIdentity(freshEntry.repoPath) !== identity;
  return freshIsForeign && ownRecordBeingCleared ? freshEntry : undefined;
}

/**
 * The generic "does `identity` have an own record (active OR pending) anywhere, right now" answer —
 * factored out of {@link preClearForeignKeyStamp} (Round 8/CR7 item 2) so a caller that genuinely needs
 * this general computation (never a per-token or per-match precise answer) has a single, named place to
 * get it from, rather than re-deriving `activeMatchesAndLiftedKeysFor` + a pending scan by hand at each
 * call site. Never called BY the chokepoint itself any more — every caller must pass its own answer
 * explicitly, so a future route can't silently inherit this coarse default by omission.
 */
function identityHasOwnRecordAnywhere(identity: string): boolean {
  const { matched } = activeMatchesAndLiftedKeysFor(identity);
  const hasOwnPendingMatch = pendingUnresolvedQuarantines.some((p) => directPathIdentity(p.entry.repoPath) === identity);
  return matched.length > 0 || hasOwnPendingMatch;
}

/**
 * Every ACTIVE entry sharing `identity`, matched once each (`matched`), plus the full set of keys this
 * identity's own active-side clear will lift (`activeLiftedKeys`) — the `L` seed {@link
 * tryClearMergeQuarantineByOwnIdentity} computes before running any delegated clear. Also called directly
 * by {@link clearMergeQuarantine} (card 3b1944b6) to decide whether repoPath has its own active record
 * elsewhere, before deciding whether to reach for that shared helper at all. Extracted into its own
 * function purely so the test corpus can assert on `activeLiftedKeys` directly; behavior is byte-identical
 * to being inlined.
 *
 * @decision 4b06875f (Round 3, CR be296830 finding 1) — every key this phase's own
 * matched-active clears will unconditionally lift, collected HERE (before any clear runs) so the caller's
 * own matchedPending loop can union it into its own liftedKeysOverride — see the decision record.
 * @decision 3152ec90 — gated through `entryStillOwnsKey` (never `key` itself) — same
 * reason as `clearMergeQuarantineByKey`'s own `keysToLift`.
 * @decision c52b290e — `activeLiftedKeys.add(key)` runs BEFORE the `seen` de-dup gate: `seen` governs
 * `matched`/the `armedKeys` scan, never whether a live key belongs in `activeLiftedKeys` — the old order
 * skipped a re-pointed multi-key twin's second (and later) live key once `seen` held its first.
 */
export function activeMatchesAndLiftedKeysFor(identity: string): { matched: Array<{ key: string; repoPath: string }>; activeLiftedKeys: Set<string> } {
  const matched: Array<{ key: string; repoPath: string }> = [];
  const seen = new Set<MergeQuarantineEntry>();
  const activeLiftedKeys = new Set<string>();
  for (const [key, entry] of activeQuarantines) {
    if (directPathIdentity(entry.repoPath) !== identity) continue;
    activeLiftedKeys.add(key);
    if (seen.has(entry)) continue; // same logical entry armed under >1 key (armedKeys) — clear it once
    seen.add(entry);
    matched.push({ key, repoPath: entry.repoPath });
    for (const k of entry.armedKeys ?? []) { if (entryStillOwnsKey(k, entry)) activeLiftedKeys.add(k); }
  }
  return { matched, activeLiftedKeys };
}

/**
 * Match `repoPath`'s OWN identity — active tier via {@link activeMatchesAndLiftedKeysFor}, pending tier
 * via a direct {@link directPathIdentity} filter, never a freshly-walked `canonicalRepoLockKey` (round 5:
 * two distinct active entries, under two distinct keys, can share one stored repoPath after a raise-time
 * key drift — clearing only the first one found left the other fully armed) — clear every match, and
 * compose the SAME disclosure fields {@link clearMergeQuarantineByRecordedPath} has always composed.
 *
 * Extracted (card 3b1944b6) out of that function's own body so a second caller ({@link
 * clearMergeQuarantine}'s resolvable branch) can share it without duplicating the active+pending matching
 * or the disclosure composition (latchKept/referencingRepoPaths/contentKeptRepoPaths/provenanceUnknown/
 * stillBlockedCoOccupants/stillQuarantined) — byte-identical behavior for `clearMergeQuarantineByRecordedPath`'s
 * own callers.
 *
 * @decision 3b1944b6 — return an EXPLICIT `{ matched: false }` only when BOTH tiers miss — never let a
 * caller infer "nothing happened" from the result's own fields after the fact (drifts the moment a field
 * is added). A PENDING-ONLY match still reports `matched: true`. See each caller's own doc for the divergence.
 *
 * `pendingSweep` (card 3b1944b6) picks which pending-tier pass runs below, after the active-tier loop:
 * `"broad"` — the UNCONDITIONAL "drop every pending entry sharing this identity" pass (d4b25feb round
 * 3's own identity-wide-clear semantic); `clearMergeQuarantineByRecordedPath` always passes this
 * (unchanged). `"none"` — no pending pass at all; `clearMergeQuarantine`'s `!freshIsForeign` branch
 * passes this, since `"broad"` doesn't distinguish "never touched" from "already correctly reduced by an
 * earlier matched active entry's own internal tie" (card 64119847) and would destroy the latter a second
 * time — a real regression this card's own Round 1 worker found via `merge-quarantine-clear-by-path.mjs`'s
 * (AJ) scenario. `"unreduced"` (Round 2) — the SAME identity-wide pass as `"broad"`, minus any pending
 * wrapper the active-tier loop just above already reduced in THIS SAME call (detected via a `.entry`
 * reference change against a pre-loop snapshot — see the snapshot below); `clearMergeQuarantine`'s
 * `freshIsForeign` branch passes this: it needs a real pending pass (its own matched active entries can
 * include a degraded twin with NO fresh-key clear left to defer the reduce to), but the plain `"broad"`
 * pass would still re-sweep an already-reduced twin exactly like the AJ regression above.
 *
 * @decision abccee85 — never recompute `canonicalRepoLockKey` from a human-supplied repoPath string to
 * decide which entry to clear; see the decision record for the key-drift bugs this closes.
 *
 * `matchedOverride` (card 3b1944b6), when given, REPLACES the active-tier `matched` list this function
 * would otherwise compute itself — never widening `L`/`activeLiftedKeys`, which always still come from
 * the FULL, unfiltered scan. Only `clearMergeQuarantine` passes this (excluding a degraded dual-arm twin
 * only in its own `!freshIsForeign` branch — see that function's own doc for why its `freshIsForeign`
 * branch passes every matched entry, twins included); `clearMergeQuarantineByRecordedPath` never does, so
 * its own matching is unchanged. An override entry may carry `mustRun: true` (the fresh key itself, when
 * nothing is currently active there) to force a `clearMergeQuarantineByKey` call even past the
 * vacated-key skip below.
 */
function tryClearMergeQuarantineByOwnIdentity(
  repoPath: string,
  pendingSweep: "broad" | "none" | "unreduced",
  matchedOverride?: Array<{ key: string; repoPath: string; mustRun?: true }>,
): ReturnType<typeof tryClearMergeQuarantineByOwnIdentityBody> {
  // @decision 14bdcb2f — jobs are PUSHED by the body and decided ONCE here, after every phase; a THROW drops
  // them (no tombstone). Never decide mid-call or in a `finally`.
  const writeFailedIdentitiesThisCall = new Set<string>();
  const deferredTombstoneJobs: DeferredTombstoneJob[] = [];
  const out = tryClearMergeQuarantineByOwnIdentityBody(repoPath, pendingSweep, matchedOverride, { writeFailed: writeFailedIdentitiesThisCall, sink: deferredTombstoneJobs, contentKeptFiles: new Map() });
  decideDeferredTombstones(deferredTombstoneJobs, writeFailedIdentitiesThisCall);
  return out;
}

/**
 * Pending claimants of a DIFFERENT identity whose diverted `sourceFile` is the very file an UNRESOLVABLE
 * `repoPath`'s own degraded key names — the shared corrupt latch (card `882d6cff`) `repoPath` would
 * re-divert from at the next boot. Disclosure input only: the graduated-entry clear (remount, then
 * unmount again) removes its own graduated record but never goes through the pending-clear branch's own
 * file sweep, so without this a still-shared latch was kept with nothing said.
 *
 * @decision 882d6cff — disclosure ONLY, never a basis for lifting or deleting anything; no durable
 * per-claimant tombstone (a tombstone masking a genuinely new corrupt-latch event is fail-open) — the
 * latch-id clear is the lift-everything route. See the record's 0dcba62c follow-up section.
 */
function sharedPendingLatchReferencersFor(repoPath: string, identity: string): Array<{ repoPath: string; sourceFile: string }> {
  if (isRepoPathCurrentlyResolvable(repoPath)) return [];
  const hash = path.basename(quarantinePathFor(repoPath)).slice(0, -".json".length);
  const out = new Map<string, { repoPath: string; sourceFile: string }>();
  const name = (rp: string, sourceFile: string): void => {
    if (directPathIdentity(rp) !== identity && !out.has(rp)) out.set(rp, { repoPath: rp, sourceFile });
  };
  // @decision 882d6cff (Follow-up c755eac8) — name only a pending minted BECAUSE its file failed to read/parse
  // (`sharedCorruptLatch`), never one inferred from content shape: a readable placeholder record is another
  // identity's genuine latch, and naming it steers a clear that lifts it.
  const faultedPendings: PendingUnresolvedQuarantine[] = [];
  for (const p of pendingUnresolvedQuarantines) {
    if (p.sharedCorruptLatch !== true || latchHashStemOf(p.sourceFile) !== hash) continue;
    faultedPendings.push(p);
    // The named file must still be on disk: the `.json` final OR a `.json.tmp-*`/`.tmp-safety-*` residue.
    if (fs.existsSync(path.join(MERGE_QUARANTINE_DIR, p.sourceFile))) name(p.entry.repoPath, p.sourceFile);
  }
  if (faultedPendings.length === 0) return [...out.values()];
  // A faulted pending that OWNS a same-hash residue by `orphanLatchFiles` is named too — narrower than the
  // pending path, which also names owners that were never minted from a failed read.
  // @decision 882d6cff (Follow-up c755eac8) — ownership is read off the TAGGED pending's OWN entry, never
  // `orphanLatchFileOwners(f)` filtered by repoPath: that would name an UNTAGGED readable entry of the same
  // repo that owns the residue, on the strength of a tagged pending whose own file may be gone.
  let files: string[] = [];
  try { files = fs.readdirSync(MERGE_QUARANTINE_DIR); } catch { return [...out.values()]; }
  for (const f of files) {
    if (!f.startsWith(`${hash}.json.tmp-`) || !isTmpResidueFilename(f, true)) continue;
    for (const p of faultedPendings) if (p.entry.orphanLatchFiles?.includes(f)) name(p.entry.repoPath, f);
  }
  return [...out.values()];
}
export function sharedPendingLatchReferencersForTestOnly(repoPath: string, identity: string): Array<{ repoPath: string; sourceFile: string }> { return sharedPendingLatchReferencersFor(repoPath, identity); }
function tryClearMergeQuarantineByOwnIdentityBody(
  repoPath: string,
  pendingSweep: "broad" | "none" | "unreduced",
  matchedOverride: Array<{ key: string; repoPath: string; mustRun?: true }> | undefined,
  deferred: DeferredClearContext,
): { matched: true; result: { wasQuarantined: boolean; reason?: string; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[];provenanceUnknown?: true; stillQuarantined?: true; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; unlinkFailedFiles?: string[]; stillBlockedCoOccupants: BlockedCoOccupant[] } } | { matched: false } {
  // @decision 4b6c8d24 (round 2) — CANDIDATES only (never a final answer): a delegated call's own
  // `liftedRepoPaths` is already correctly re-resolved, but is re-verified again here too, since this
  // function's own later pending sweep can still mutate state after a given delegated call returns.
  const candidateIdentities = new Set<string>();
  const provenanceByCandidate = new Map<string, boolean>();
  const identity = directPathIdentity(repoPath);
  const { matched: computedMatched, activeLiftedKeys } = activeMatchesAndLiftedKeysFor(identity);
  const matched = matchedOverride ?? computedMatched;
  // @decision c93e9e7a — the full lifted-key union `L`, computed ONCE before any
  // delegated clear — this function's own pending sweep is unconditional, so every identity-matched
  // pending entry's owned keys belong in it from the start. See the decision record's own section.
  const pendingOwnedArmedKeys = new Map<PendingUnresolvedQuarantine, string[]>();
  const L = new Set<string>(activeLiftedKeys);
  for (const p of pendingUnresolvedQuarantines) {
    if (directPathIdentity(p.entry.repoPath) !== identity) continue;
    // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest NOW, once, so BOTH this pass and the
    // `matchedPending` pass below (the SAME wrapper objects) see the reconciled entry.
    const reconciledPending = reconcileClearedEntryIfPlaceholder(p.entry, path.join(MERGE_QUARANTINE_DIR, p.sourceFile));
    if (reconciledPending !== p.entry) { replaceEntryEverywhere(activeQuarantines, p.entry, reconciledPending); p.entry = reconciledPending; }
    // @decision 1fc3a561 — widened to {@link liveArmedKeysOf}, same reason as the sibling site in
    // `clearMergeQuarantineByKey`. See the decision record.
    const ownedArmedKeys = liveArmedKeysOf(p.entry).filter((k) => entryStillOwnsKey(k, p.entry));
    pendingOwnedArmedKeys.set(p, ownedArmedKeys);
    // @decision 3b1944b6 (Round 2) — never add to `L` for `"none"`: it touches nothing in the pending
    // tier, so including this key would falsely tell another key's protect call "already being lifted."
    // See the decision record's Round 2 section.
    if (pendingSweep !== "none") for (const k of ownedArmedKeys) L.add(k);
  }
  // @decision 3b1944b6 (Round 2) — snapshot each identity-matched pending wrapper's `.entry` ref, taken
  // AFTER the reconcile above (not a "reduce") and BEFORE the active-tier loop below, so `"unreduced"`
  // can tell an already-reduced wrapper (its `.entry` ref changes) from an untouched one.
  const identityPendingSnapshot = pendingSweep === "unreduced"
    ? new Map<PendingUnresolvedQuarantine, MergeQuarantineEntry>(
        pendingUnresolvedQuarantines.filter((p) => directPathIdentity(p.entry.repoPath) === identity).map((p) => [p, p.entry]),
      )
    : undefined;
  // @decision 182c01cc — a Map (repoPath -> BlockedCoOccupant), never a bare Set<string>: every fold-in
  // site below already has (or can cheaply derive) the sourceFile a kept claimant is filed under, so this
  // function's own "latchKept" result can name each one's clear-by-path route, not just its repoPath.
  const keptReferencingRepoPaths = new Map<string, BlockedCoOccupant>();
  // @decision c4f0d786 (round 6) — each delegated ByKey keep with the exact file it kept; re-checked after this body's pending pass.
  const delegatedKept = new Map<string, { co: BlockedCoOccupant; sourceFile: string }>();
  // @decision 182c01cc (round 2, finding 2) — a SEPARATE bucket for a co-occupant relocated to a new
  // latch (never folded into keptReferencingRepoPaths — that one must stay latchKept-eligible only).
  const relocatedCoOccupants = new Map<string, BlockedCoOccupant>();
  // @decision 0a783fb2 — a content-parsed repoPath has no live entry behind it, so
  // it is tracked SEPARATELY, never folded into `keptReferencingRepoPaths`/`stillBlockedCoOccupants`.
  const keptContentRepoPaths = new Set<string>();
  // @decision 25d0d45b (Round 4) — a disclosure for a content-kept repoPath genuinely refused right now
  // by a DIFFERENT identity's own entry — never a working route for the content-kept repoPath itself.
  const keptContentBlockedBy = new Map<string, ContentKeptBlockedBy>();
  // @decision 8596ddfb — the file(s) each content keep above stands on (ByKey fills it for its own keeps; this
  // body notes the pending branch's), so a keep whose file a LATER step of this same call deleted can be dropped.
  const contentKeptFiles = deferred.contentKeptFiles!; // the sole caller (the wrapper) always supplies it
  // @decision sha:5477a9fc (95ea8d3f, Round 2, nitpick) — see the matching note at the matchedPending loop's own
  // sweepOwnLatchFileUnlessOwnedElsewhere call below: an unconfirmed EPERM/EBUSY unlink (or a
  // marked-but-unprovable-coverage keep) still means something was kept, with no repoPath to name.
  let anyKeptUnattributed = false;
  // @decision b11056a9 — basenames whose unlink really failed in THIS call (see liveUnlinkFailedNames).
  const unlinkFailedFileNames = new Set<string>();
  let wasQuarantined = false;
  // @decision 3be11be4 — refuse the WHOLE call, before any mutation, when repoPath won a matched entry's
  // naming race by raise-order (never owns its key) and that entry still carries a separate contributor.
  if (matched.length > 0) {
    for (const m of matched) {
      if (matchedOverride && !("mustRun" in m) && !activeQuarantines.has(m.key)) continue;
      const liveEntry = activeQuarantines.get(m.key);
      if (liveEntry && selfClearRefusesForStaleKeyContributors(liveEntry)) {
        return { matched: true, result: refuseSelfClearStaleKeyContributors(liveEntry, m.key) };
      }
    }
  }
  // @decision c4f0d786 — only "broad" removes every same-identity pending entry afterwards, so only it hands that set to ByKey; "unreduced" / "none" leave them pending (they need the file).
  const outerPendingToRemove: ReadonlySet<PendingUnresolvedQuarantine> | undefined = pendingSweep === "broad"
    ? new Set(pendingUnresolvedQuarantines.filter((p) => directPathIdentity(p.entry.repoPath) === identity))
    : undefined;
  if (matched.length > 0) {
    wasQuarantined = true;
    for (const m of matched) {
      // An EARLIER match's own pending-sweep can already have vacated THIS key (a degraded dual-arm
      // twin, 883e29bc) — re-clearing it hits `clearMergeQuarantineByKey`'s `!entry` branch, destroying
      // an already-reduced twin again. A `mustRun` entry (the fresh key, nothing active there) is exempt.
      // Scoped to a `matchedOverride` call (only `clearMergeQuarantine`) — `clearMergeQuarantineByRecordedPath`
      // never passes an override, so this skip must never touch its own established, pre-card behavior.
      //
      // @decision 3b1944b6 (Round 2) — never drop this skip, never exempt a non-`mustRun` entry from it,
      // and never widen it to a `clearMergeQuarantineByRecordedPath` call (no `matchedOverride`) — see the
      // decision record for why its own broad semantic must stay genuinely byte-identical to before.
      if (matchedOverride && !("mustRun" in m) && !activeQuarantines.has(m.key)) continue;
      // @decision 656fdf39 (CR d1e02886 round 3) — `true`: this is one of the three identity-wide routes.
      // @decision 14bdcb2f — `deferred`: ByKey PUSHES its tombstone job (nonFailureOk computed at its push site,
      // `const nonFailureOk` near the end of ByKey); decided by the wrapper after the pending sweep below.
      const result = clearMergeQuarantineByKey(m.key, m.repoPath, L, true, deferred, outerPendingToRemove);
      // @decision 182c01cc (round 2) — split EVERY result's own stillBlockedCoOccupants by whether it's
      // also named in referencingRepoPaths (kept) or not (relocated) — never assume "has latchKept" means
      // "every entry here is kept"; a single delegated call can carry BOTH kinds at once.
      const { kept, relocated } = splitCoOccupants(result?.stillBlockedCoOccupants, result?.referencingRepoPaths);
      for (const co of kept) keptReferencingRepoPaths.set(co.repoPath, co);
      for (const ks of result?.keptSourceFiles ?? []) { const co = keptReferencingRepoPaths.get(ks.repoPath); if (co !== undefined) delegatedKept.set(ks.repoPath, { co, sourceFile: ks.sourceFile }); }
      for (const co of relocated) relocatedCoOccupants.set(co.repoPath, co);
      // @decision 0a783fb2 (Code Review 47289f8d) — use ByKey's own EXPLICIT
      // `unattributed` flag, never infer it from an empty `referencingRepoPaths`: `latchKept` can ALSO be
      // true purely because `contentKeptRepoPaths` fired, which is NOT the unattributed case.
      if (result?.unattributed) anyKeptUnattributed = true;
      for (const n of result?.unlinkFailedFiles ?? []) unlinkFailedFileNames.add(n);
      for (const rp of result?.contentKeptRepoPaths ?? []) keptContentRepoPaths.add(rp);
      // @decision 25d0d45b (Round 5, MAJOR) — a delegated ByKey result's own `contentKeptBlockedBy` was
      // dropped here, silently losing the blocker disclosure for EVERY caller of this shared helper
      // (ByRecordedPath, and clearMergeQuarantine's own matched-entry branches).
      for (const entry of result?.contentKeptBlockedBy ?? []) keptContentBlockedBy.set(entry.repoPath, entry.blockedBy);
      // @decision 4b6c8d24 (round 2) — the delegated call's own `liftedRepoPaths` are candidates here
      // too (re-verified below, never trusted blindly) — `provenanceUnknown` was already gated on THOSE
      // exact identities by the delegated call itself, so propagate it onto each of them directly.
      // 97516691: candidates are the delegated RELEASED set (a superset of its admitted `liftedRepoPaths`), so
      // a released-but-still-blocked identity is re-partitioned below instead of vanishing here.
      for (const rp of result?.releasedRepoPaths ?? result?.liftedRepoPaths ?? []) {
        candidateIdentities.add(rp);
        if (result?.provenanceUnknown) markProvenanceCandidate(provenanceByCandidate, rp, true);
      }
    }
  }
  // Also sweep every PENDING (boot-unverifiable) entry sharing this exact identity — UNCONDITIONALLY, never
  // only when no active match was found. A pending entry's own path typically can't resolve at all, so a
  // fresh canonicalRepoLockKey recompute of `repoPath` can walk UP to an ENCLOSING repo's key and wrongly
  // lift THAT repo's active quarantine instead of this (unrelated) pending entry — see the decision
  // record, round 5. Drop EVERY matching pending entry (round 6, consistent with clearMergeQuarantineByKey's
  // own identity-matched filter — more than one pending latch can share one identity), never just the first
  // found.
  //
  // @decision d4b25feb (round 3, MAJOR) — NOT merely an `else` to the active branch: this function's own
  // job is a BROAD, identity-wide clear; `clearMergeQuarantineByKey`'s round-2 fix narrowed ITS own sweep.
  //
  // @decision 3b1944b6 — gated on `pendingSweep` — see this function's own doc for why
  // `clearMergeQuarantine`'s `!freshIsForeign` branch passes `"none"` and its `freshIsForeign` branch
  // passes `"unreduced"` (Round 2) rather than `"broad"`.
  const matchedPending = pendingSweep === "broad"
    ? pendingUnresolvedQuarantines.filter((p) => directPathIdentity(p.entry.repoPath) === identity)
    : pendingSweep === "unreduced"
      ? pendingUnresolvedQuarantines.filter((p) => {
          if (directPathIdentity(p.entry.repoPath) !== identity) return false;
          // Untouched by the active-tier loop above (still the pre-loop `.entry`), or newly appeared
          // during this call — never one that loop's own internal reduce logic already handled.
          const before = identityPendingSnapshot!.get(p);
          return before === undefined || before === p.entry;
        })
      : [];
  if (matchedPending.length > 0) {
    wasQuarantined = true;
    // @decision 3b1944b6 (Round 6, CR4 finding 3) — snapshot "was `c` blocked before" BEFORE the filter
    // below removes `matchedPending` — evaluating `ownIdentityEntryFor` AFTER would miss the evidence.
    //
    // @decision 3b1944b6 (Round 7/8, finding 3) — same `reducedCandidateBlockedByEntry` fix as the two
    // active-side seed sites; see that function's own doc.
    const reducedCandidateBlockedBefore = new Map<string, boolean>();
    for (const p of matchedPending) {
      for (const c of p.entry.reducedContributorRepoPaths ?? []) {
        if (!reducedCandidateBlockedBefore.has(c)) reducedCandidateBlockedBefore.set(c, reducedCandidateBlockedByEntry(c, p.entry));
      }
    }
    pendingUnresolvedQuarantines = pendingUnresolvedQuarantines.filter((p) => !matchedPending.includes(p));
    // @decision 6237bef6 — sweep each dropped pending entry's OWN orphanLatchFiles too, not just its
    // sourceFile; see the decision record (site 3 of 3 — abccee85's own trace named only the other two).
    const orphanFilesToSweep = new Set<string>();
    // @decision sha:e5cb5b80 (round 4) — candidates + touched basenames for the ONE tombstone call below,
    // made after every mutation in this block is already applied — see `tombstoneIfNotSurviving`'s doc.
    const pendingCandidateTokens: string[] = [];
    const pendingTouchedBasenames: string[] = [];
    // @decision d2592cd5 (Follow-up) — this branch's own write-success signal for the durable tombstone
    // below, mirroring clearMergeQuarantineByKey's own anyWriteFailed-combined gate.
    let pendingAnyKept = false;
    // @decision 14bdcb2f — WRITE/UNLINK failures only (never a foreign keep); feeds `deferred.writeFailed`.
    let pendingWriteFailed = false;
    // @decision 882d6cff (round 4) — capture whether this claimant's own sourceFile survived because a
    // DIFFERENT, still-pending claimant shares it (never surfaced before this round) — see the decision
    // record for why this is expected, not a bug, and how to lift it durably.
    for (const p of matchedPending) {
      pendingCandidateTokens.push(...p.entry.tokens);
      // @decision 4b6c8d24 (round 2) — every matched pending entry is dropped unconditionally in this
      // branch, so its own known identity (and any of ITS OWN contributors) is a candidate too — still
      // re-resolved below, never trusted unconditionally.
      candidateIdentities.add(p.entry.repoPath);
      markProvenanceCandidate(provenanceByCandidate, p.entry.repoPath, !!p.entry.provenanceUnknown);
      for (const c of p.entry.contributorRepoPaths ?? []) candidateIdentities.add(c);
      // @decision 3b1944b6 (Round 5/6) — same reasoning as clearMergeQuarantineByKey's own seed, gated on
      // the pre-filter `reducedCandidateBlockedBefore` snapshot above.
      for (const c of p.entry.reducedContributorRepoPaths ?? []) {
        if (reducedCandidateBlockedBefore.get(c)) candidateIdentities.add(c);
      }
      for (const f of p.entry.orphanLatchFiles ?? []) orphanFilesToSweep.add(f);
      // @decision c93e9e7a — reuse `pendingOwnedArmedKeys`'s own pre-delegation
      // snapshot value, never a live recompute (a sibling delegated clear, or an earlier entry in THIS
      // loop, may have already mutated `activeQuarantines`). `L` is the complete, precomputed union.
      for (const k of pendingOwnedArmedKeys.get(p) ?? []) {
        activeQuarantines.delete(k);
        pendingTouchedBasenames.push(path.basename(quarantinePathForKey(k)));
        // @decision d163aef5 (round 4) — same ownership + token-overlap protection as clearMergeQuarantineByKey.
        // @decision 656fdf39 (CR d1e02886 round 3) — `true`: this is one of the three identity-wide routes.
        const r = deleteMergeQuarantineLatchByKey(k, undefined, p.entry, identity, L, true);
        if (r.writeFailed) pendingWriteFailed = true;
        // @decision 25d0d45b (Round 4) — classify EACH `r.kept` entry before deciding its disposition,
        // never the bare `blockedCoOccupant` (wrongly assumes `kc.sourceFile` is always its own file).
        for (const kc of r.kept) {
          const classification = classifyKeptRepoPath(kc.repoPath, kc.sourceFile);
          if (classification.live) {
            keptReferencingRepoPaths.set(kc.repoPath, classification.coOccupant);
            if (classification.blockedBy) keptContentBlockedBy.set(kc.repoPath, classification.blockedBy);
          } else {
            keptContentRepoPaths.add(kc.repoPath);
            noteContentKeptFile(contentKeptFiles, kc.repoPath, kc.sourceFile);
            if (classification.blockedBy) keptContentBlockedBy.set(kc.repoPath, classification.blockedBy);
          }
        }
        for (const rc of r.relocated) relocatedCoOccupants.set(rc.repoPath, blockedCoOccupant(rc.repoPath, rc.sourceFile));
        // @decision 1fea8b15 (round 2, Code Review) — same fold as clearMergeQuarantineByKey's own two
        // loops: `contentKept` has no live entry backing it — `keptContentRepoPaths`, never the Map above.
        for (const cc of r.contentKept) { keptContentRepoPaths.add(cc.repoPath); noteContentKeptFile(contentKeptFiles, cc.repoPath, cc.sourceFile); if (cc.blockedBy) keptContentBlockedBy.set(cc.repoPath, cc.blockedBy); }
        // @decision 702b4241 (round 2) — same fold as clearMergeQuarantineByKey's own two loops.
        if (r.unattributed) anyKeptUnattributed = true;
        for (const n of r.unlinkFailedFiles ?? []) unlinkFailedFileNames.add(n);
        // @decision d2592cd5 (Follow-up) — this delete genuinely kept/relocated/content-kept something.
        if (r.kept.length > 0 || r.relocated.length > 0 || r.contentKept.length > 0 || r.unattributed) pendingAnyKept = true;
      }
      pendingTouchedBasenames.push(p.sourceFile);
      // @decision 883e29bc (round 4) — never a bare unlink: `p` is already removed from
      // pendingUnresolvedQuarantines above, so this correctly checks whether a SURVIVING entry (e.g. a
      // fresh raise reusing the freed key) now physically owns this exact filename.
      //
      // @decision 95ea8d3f — `p.entry.tokens` as `candidateTokens`, so a stale mark
      // can't outlive it forever. `p.entry` was already re-ingested above (656fdf39) when still placeholder-shaped.
      const sweepResult = sweepOwnLatchFileUnlessOwnedElsewhere(p.sourceFile, p.entry.tokens);
      if (sweepResult.unlinkFailedFile) unlinkFailedFileNames.add(sweepResult.unlinkFailedFile);
      if (sweepResult.kept) {
        if (sweepResult.referencingRepoPaths.length > 0) {
          // @decision 613e4592 — classify, never the bare blockedCoOccupant: a referencer the oracle says is NOT blocked is content-kept (parity with clearMergeQuarantineByKey's reclassify).
          for (const rp of sweepResult.referencingRepoPaths) {
            const classification = classifyKeptRepoPath(rp, p.sourceFile);
            if (classification.live) {
              keptReferencingRepoPaths.set(rp, classification.coOccupant);
              if (classification.blockedBy) keptContentBlockedBy.set(rp, classification.blockedBy);
            } else {
              keptContentRepoPaths.add(rp);
              noteContentKeptFile(contentKeptFiles, rp, p.sourceFile);
              if (classification.blockedBy) keptContentBlockedBy.set(rp, classification.blockedBy);
            }
          }
        } else anyKeptUnattributed = true;
        if (sweepResult.unlinkFailed) pendingWriteFailed = true;
        // @decision d2592cd5 (Follow-up) — this entry's own sourceFile sweep kept something too.
        pendingAnyKept = true;
      }
    }
    // @decision f2cc5f18 — `pendingCandidateTokens` already holds every matched
    // pending entry's own tokens, captured as each is processed above, before `tombstoneIfNotSurviving`.
    //
    // @decision 0a783fb2 — this sweep's own result used to be discarded entirely —
    // fold it through the shared helper, same as every other orphan-sweep call site.
    //
    // @decision 0a783fb2 (Code Review 47289f8d) — exclude this clear's OWN identity
    // (the MAJOR self-reference fix) — see orphanLatchFileSweepDecision's own doc for why.
    const excludeOwnIdentity = new Set([identity]);
    // @decision 9f387d7e — ONE call over the whole set; see `sweepOrphanLatchFilesUnioned`'s own doc.
    const orphanSweepResult = sweepOrphanLatchFilesUnioned(orphanFilesToSweep, pendingCandidateTokens, excludeOwnIdentity);
    for (const { repoPath, sourceFile } of orphanSweepResult.referencingRepoPaths) keptReferencingRepoPaths.set(repoPath, blockedCoOccupantForReferencer(repoPath, sourceFile));
    for (const { repoPath, sourceFile, blockedBy } of orphanSweepResult.contentKept) {
      noteContentKeptFile(contentKeptFiles, repoPath, sourceFile);
      keptContentRepoPaths.add(repoPath);
      if (blockedBy) keptContentBlockedBy.set(repoPath, blockedBy);
    }
    if (orphanSweepResult.anyUnattributed) anyKeptUnattributed = true;
    for (const n of orphanSweepResult.unlinkFailedFiles) unlinkFailedFileNames.add(n);
    // @decision d2592cd5 (Follow-up) — the orphan sweep ALSO kept/relocated/content-kept something.
    if (orphanSweepResult.referencingRepoPaths.length > 0 || orphanSweepResult.contentKept.length > 0 || orphanSweepResult.anyUnattributed) pendingAnyKept = true;
    // @decision 0d3b64c6 (round 2, S1) — `repoPath` (this function's own RAW parameter), never the
    // already-normalized `identity` local.
    tombstoneIfNotSurviving(pendingCandidateTokens, repoPath, pendingTouchedBasenames);
    // @decision d2592cd5 (Follow-up, AE scenario) — gated on this branch's own write-success signal AND
    // a fresh disk re-verification (never trust sweep tracking alone — see identityHasAnyPhysicalRecordOnDisk's
    // own doc for the wholly-separate-sibling gap it closes).
    //
    // @decision 14bdcb2f — PUSHED, not written: decided once at the end of the public call (see the wrapper).
    if (orphanSweepResult.unlinkFailed) pendingWriteFailed = true;
    if (pendingWriteFailed) deferred.writeFailed.add(identity);
    deferred.sink.push({ identity, tokens: pendingCandidateTokens, repoPath, nonFailureOk: !pendingAnyKept && !identityHasAnyPhysicalRecordOnDisk(identity) });
    // @decision 7aa9c406 — by-id's cross-hash tmp arming, AFTER the tombstones above: a foreign residue's
    // keep must never feed `pendingAnyKept` / this identity's own tombstone decision (by-id parity).
    const tmpSweep = sweepTmpResidueForClearedPendingEntries(matchedPending, pendingCandidateTokens, new Set(matchedPending.map((p) => directPathIdentity(p.entry.repoPath))));
    // @decision 14bdcb2f — a failed tmp unlink withholds this identity's jobs (gated on `unlinkFailed` alone, as 59f4ebe8).
    if (tmpSweep.unlinkFailed) deferred.writeFailed.add(identity);
    for (const ke of tmpSweep.keptEntries) keptReferencingRepoPaths.set(ke.repoPath, blockedCoOccupantForReferencer(ke.repoPath, ke.sourceFile));
    for (const ke of tmpSweep.contentKeptEntries) { keptContentRepoPaths.add(ke.repoPath); noteContentKeptFile(contentKeptFiles, ke.repoPath, ke.sourceFile); if (ke.blockedBy) keptContentBlockedBy.set(ke.repoPath, ke.blockedBy); }
    if (tmpSweep.anyUnattributed) anyKeptUnattributed = true;
    for (const n of tmpSweep.unlinkFailedFiles) unlinkFailedFileNames.add(n);
  }
  // @decision 3b1944b6 — an EXPLICIT no-match signal, never an inferred one: `repoPath` has no
  // identity-matched record in EITHER tier. The caller decides what happens next (see this function's own
  // doc + each caller's own doc) — this helper never guesses on their behalf.
  if (!wasQuarantined) return { matched: false };
  const sharedGraduatedRefs = new Set<string>();
  // @decision 882d6cff — a graduated-entry clear (no pending branch ran) discloses a still-shared latch the
  // same way the pending branch does; disclosure only, never touches what is lifted or deleted.
  if (matched.length > 0 && matchedPending.length === 0) {
    for (const ref of sharedPendingLatchReferencersFor(repoPath, identity)) {
      // @decision 882d6cff (Follow-up c755eac8) — record the shared fact BEFORE the already-kept skip, so a ref
      // another route kept first still drives the reason text (the map entry itself is never overwritten).
      sharedGraduatedRefs.add(ref.repoPath);
      if (keptReferencingRepoPaths.has(ref.repoPath)) continue;
      keptReferencingRepoPaths.set(ref.repoPath, blockedCoOccupant(ref.repoPath, ref.sourceFile));
    }
  }
  // @decision 8596ddfb — ONCE, after the matched loop AND the pending branch: whichever step deleted a file that
  // an earlier step content-kept (a later ByKey call's pending sweep, or this body's own), drop that ghost keep
  // before the result is built. Never inside the pending branch alone. Identity-wide route only.
  dropContentKeepsWhoseFilesAreGone(keptContentRepoPaths, keptContentBlockedBy, contentKeptFiles);
  // @decision c4f0d786 (round 6) — the referencer twin of the ghost drop above, decided from MEMORY by classifyKeptRepoPath (the by-key reclassify's own decision), never by route id or disk. Only removes a disclosure.
  dropDelegatedReferencersNoLongerLive(keptReferencingRepoPaths, relocatedCoOccupants, delegatedKept);
  // @decision 613e4592 (round 4) — a live referencer a sweep classified without its foreign blocker still records it, so the result carries every step.
  for (const rp of keptReferencingRepoPaths.keys()) {
    if (keptContentBlockedBy.has(rp) || keptContentRepoPaths.has(rp)) continue;
    const b = foreignBlockerBehindOwnEntries(rp);
    if (b) keptContentBlockedBy.set(rp, b);
  }
  // @decision 4b6c8d24 (round 2) — ONE final re-resolve, after every mutation above, never a
  // pre-computed guess — see resolveReleasedAndLiftedRepoPaths's own doc. `excludeRepoPaths` is every
  // repoPath this clear already knows is still blocked — the explicit never-in-both guard.
  const excludeRepoPaths = new Set<string>([...keptReferencingRepoPaths.keys(), ...relocatedCoOccupants.keys(), ...keptContentRepoPaths]);
  const { released: releasedRepoPaths, lifted: liftedRepoPaths, releasedStillBlocked: releasedStillBlockedRepoPaths } = resolveReleasedAndLiftedRepoPaths(candidateIdentities, excludeRepoPaths, [repoPath]);
  const provenanceUnknownLifted = anyLiftedCandidateProvenanceUnknown(releasedRepoPaths, provenanceByCandidate);
  const relocated = [...relocatedCoOccupants.values()];
  // @decision 2a169469 (round 2) — `stillBlockedEntryFor` (the ONE shared PURE helper) — never a bare
  // `ownIdentityEntryFor` call (false-positive on a RESOLVABLE contributor, round 2) nor
  // `resolveQuarantineFor` itself (the mutation hazard, round 1).
  const after = stillBlockedEntryFor(repoPath);
  if (after) {
    const relocatedSet = new Set(relocated.map((co) => co.repoPath));
    const combinedRelocated = relocated.map((co) => {
      const keptCo = keptReferencingRepoPaths.get(co.repoPath);
      return keptCo !== undefined && !co.alsoClear ? mergeKeptAndRelocatedCoOccupant(co, keptCo) : co;
    });
    // @decision 2a169469 (round 2, minor 2) — carry the SAME kept-file fields every other branch below
    // would have reported, alongside `stillQuarantined` — never drop them just because this branch now
    // takes precedence (mirrors clearMergeQuarantineLatchFile's own active-match branch).
    const anyKept = keptReferencingRepoPaths.size > 0 || anyKeptUnattributed || keptContentRepoPaths.size > 0;
    // @decision 2a169469 — never report `repoPath` as both lifted AND still quarantined; filter it back
    // out of `liftedRepoPaths` (which never sees the ancestor tier `stillBlockedEntryFor` just matched on).
    // (97516691: now redundant — `resolveReleasedAndLiftedRepoPaths` re-resolves via `stillBlockedEntryFor` itself; kept as a backstop.)
    const queriedIdentity = directPathIdentity(repoPath);
    const liftedExcludingQueried = liftedRepoPaths.filter((rp) => directPathIdentity(rp) !== queriedIdentity);
    // The queried identity is already reported by `stillQuarantined`/`reason`, so it is left out of the
    // released sets here too (it is also the "addressed" identity the REST disclosure excludes).
    const releasedExcludingQueried = releasedRepoPaths.filter((rp) => directPathIdentity(rp) !== queriedIdentity);
    // (97516691/6ac1894a: `releasedStillBlockedRepoPaths` needs no queried-identity filter — the helper took `[repoPath]` as addressed.)
    return { matched: true, result: {
      wasQuarantined: true, stillQuarantined: true,
      reason: withUnlinkFailedClause(composeReasonWithRelocated([stillQuarantinedReason(after, repoPath), liveForeignBlockedOrderClause([...keptReferencingRepoPaths.keys()], keptContentBlockedBy)].filter((s) => s !== "").join(" "), combinedRelocated), unlinkFailedFileNames),
      liftedRepoPaths: liftedExcludingQueried, releasedRepoPaths: releasedExcludingQueried, releasedStillBlockedRepoPaths,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      stillBlockedCoOccupants: [...combinedRelocated, ...[...keptReferencingRepoPaths.values()].filter((co) => !relocatedSet.has(co.repoPath))],
      ...(anyKept ? { latchKept: true as const } : {}),
      // @decision b11056a9 — `clearMergeQuarantineReporting` rebuilds this branch's reason, so the names must ride the result.
      ...((): { unlinkFailedFiles?: string[] } => { const live = liveUnlinkFailedNames(unlinkFailedFileNames); return live.length > 0 ? { unlinkFailedFiles: live } : {}; })(),
      ...(keptReferencingRepoPaths.size > 0 || anyKeptUnattributed ? { referencingRepoPaths: [...keptReferencingRepoPaths.keys()] } : {}),
      ...(keptContentRepoPaths.size > 0 ? { contentKeptRepoPaths: [...keptContentRepoPaths] } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
    } };
  }
  if (keptReferencingRepoPaths.size > 0) {
    const refs = [...keptReferencingRepoPaths.keys()];
    // @decision sha:5477a9fc (95ea8d3f, Round 3) — generalized from "sharing this exact degraded key" (true only for
    // the 882d6cff shared-corrupt-latch shape): a self-referencing protected-copy/safety-tmp keep
    // (4900c365/ef651188) is a DIFFERENT mechanism, and the old wording misdescribed its own keep cause.
    //
    // @decision 182c01cc — dropped "this (and every other) claimant": THIS identity is already fully
    // lifted and will NOT itself re-divert — only `refs` can. `refs` may still be OVER-reported (a known,
    // separately-tracked stale-sourceFile gap, cd5a3cf9/c93e9e7a) — over-warning stays the safe direction.
    // @decision 882d6cff — all-graduated-disclosure referencers: the cleared claimant DOES re-divert, so
    // `keptOnlyReasonFor`'s "will NOT itself re-divert" is false here. Pending-branch wording (182c01cc) untouched.
    // @decision 882d6cff (Follow-up 7d767b90) — a pending ref fanning out from a still-present shared corrupt
    // latch gets the MAY RE-DIVERT text. Disclosure only: what is lifted and deleted is unchanged.
    // @decision c4f0d786 — no ref can name a file this clear removed (the tmp sweep keeps a residue a sibling's sourceFile names).
    // Card c56b4f39 — likewise a ref naming a still-corrupt PASS-2 orphan: a restart re-diverts the cleared claimant too.
    const sharedRefs = new Set<string>([...sharedGraduatedRefs, ...sharedCorruptPendingRefsAmong(refs)]);
    const keptReason = [keptReasonForRefs(refs, sharedRefs, pass2OrphanRefsAmong(refs)), liveForeignBlockedOrderClause(refs, keptContentBlockedBy)].filter((s) => s !== "").join(" ");
    // @decision 182c01cc (round 3, M1) — a repoPath BOTH kept and relocated is named ONCE, with BOTH
    // routes, same fix as clearMergeQuarantineByKey's own dedupe — see the decision record.
    const relocatedSet = new Set(relocated.map((co) => co.repoPath));
    const combinedRelocated = relocated.map((co) => {
      const keptCo = keptReferencingRepoPaths.get(co.repoPath);
      return keptCo !== undefined && !co.alsoClear ? mergeKeptAndRelocatedCoOccupant(co, keptCo) : co;
    });
    return { matched: true, result: {
      wasQuarantined: true,
      latchKept: true, referencingRepoPaths: refs,
      liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      // @decision 0a783fb2 — a content-parsed keep names no live entry, so it never
      // joins `stillBlockedCoOccupants` above — only this field, alongside whatever TRUE referencer fired
      // this branch.
      ...(keptContentRepoPaths.size > 0 ? { contentKeptRepoPaths: [...keptContentRepoPaths] } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
      stillBlockedCoOccupants: [...combinedRelocated, ...[...keptReferencingRepoPaths.values()].filter((co) => !relocatedSet.has(co.repoPath))],
      reason: withUnlinkFailedClause(composeReasonWithRelocated(keptReason, combinedRelocated), unlinkFailedFileNames),
    } };
  }
  // @decision sha:5477a9fc (95ea8d3f, Round 2, nitpick) — kept for an UNATTRIBUTED reason (an unconfirmed EPERM/EBUSY
  // unlink, or a marked-but-unprovable-coverage keep) still reports latchKept:true, never plain success.
  if (anyKeptUnattributed) {
    return { matched: true, result: {
      wasQuarantined: true, latchKept: true, referencingRepoPaths: [],
      liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      ...(keptContentRepoPaths.size > 0 ? { contentKeptRepoPaths: [...keptContentRepoPaths] } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
      stillBlockedCoOccupants: relocated,
      reason: withUnlinkFailedClause(composeReasonWithRelocated(unattributedKeptReasonFor(), relocated), unlinkFailedFileNames),
    } };
  }
  // @decision 182c01cc (round 2, finding 1) — a PURE relocation (nothing kept at all) must still report
  // it, never fall through to a plain, uninformative success.
  if (relocated.length > 0) {
    return { matched: true, result: {
      wasQuarantined: true, stillBlockedCoOccupants: relocated,
      liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      // @decision 0a783fb2 (Code Review 47289f8d) — a content-only keep can ALSO
      // coexist with a pure relocation; compose its own clause on, never silently drop it.
      reason: keptContentRepoPaths.size > 0
        ? `${relocatedCoOccupantsReason(relocated)} ${contentKeptOnlyReasonFor([...keptContentRepoPaths], keptContentBlockedBy)}`
        : relocatedCoOccupantsReason(relocated),
      ...(keptContentRepoPaths.size > 0 ? { latchKept: true as const, contentKeptRepoPaths: [...keptContentRepoPaths] } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
    } };
  }
  // @decision 0a783fb2 — nothing referencing, unattributed, or relocated — but a
  // content-parsed keep can still be the ONLY thing this clear found; report it, with a real reason, rather
  // than a plain, uninformative success (Code Review 47289f8d: this branch gave no reason at all).
  if (keptContentRepoPaths.size > 0) {
    return { matched: true, result: {
      wasQuarantined: true, latchKept: true, contentKeptRepoPaths: [...keptContentRepoPaths], stillBlockedCoOccupants: [],
      liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
      ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
      reason: withUnlinkFailedClause(contentKeptOnlyReasonFor([...keptContentRepoPaths], keptContentBlockedBy), unlinkFailedFileNames),
    } };
  }
  return { matched: true, result: {
    wasQuarantined: true, stillBlockedCoOccupants: [],
    liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths,
    ...(provenanceUnknownLifted ? { provenanceUnknown: true as const } : {}),
  } };
}

/**
 * Clear every quarantine entry addressed by its STORED `repoPath` — matches EACH ACTIVE entry's own
 * recorded `repoPath` field (never a fresh, walking `canonicalRepoLockKey` recompute of the GIVEN string),
 * via the shared {@link tryClearMergeQuarantineByOwnIdentity} helper, and reports NOT FOUND (round 7) when
 * NEITHER tier matches at all — never a recompute (see this function's own `@decision` tag below for why).
 *
 * Used directly by `/clear-by-path`'s `{repoPath}` form, AND (card 883e29bc, round 2) by {@link
 * clearMergeQuarantine} itself whenever its own `repoPath` is not currently resolvable — including,
 * transitively, `/clear` (project-resolved) via {@link clearMergeQuarantineReporting}. No longer the
 * no-project-resolution route's own exclusive caller.
 *
 * @decision abccee85 — never recompute `canonicalRepoLockKey` from a human-supplied repoPath string to
 * decide which entry to clear; see the decision record for the key-drift bugs this closes, including
 * round 7's fix to this function's OWN final fallback (it used to do exactly that).
 *
 * @decision 3b1944b6 — on a no-match from the shared helper, keep reporting NOT FOUND here; never fall
 * through to a fresh-key ancestor clear — that fall-through belongs ONLY to {@link clearMergeQuarantine}'s
 * resolvable branch (see that function's own doc for why the two legitimately diverge).
 */
export function clearMergeQuarantineByRecordedPath(repoPath: string): { wasQuarantined: boolean; reason?: string; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[];provenanceUnknown?: true; stillQuarantined?: true; refusedBeforeClear?: true; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; stillBlockedCoOccupants: BlockedCoOccupant[] } {
  // @decision 3be11be4 (Round 2, item 3) — check this card's own guard on every one of repoPath's own
  // matched entries BEFORE preClearForeignKeyStamp ever runs — see clearMergeQuarantine's own matching
  // comment and the decision record for why a refusal must never let that stamp happen.
  const identity = directPathIdentity(repoPath);
  const { matched } = activeMatchesAndLiftedKeysFor(identity);
  for (const m of matched) {
    const liveEntry = activeQuarantines.get(m.key);
    if (liveEntry && selfClearRefusesForStaleKeyContributors(liveEntry)) {
      return refuseSelfClearStaleKeyContributors(liveEntry, m.key);
    }
  }
  // @decision 3b1944b6 (Round 6, CR4 finding 2) — stamp a foreign fresh-key occupant reduced BEFORE
  // touching repoPath's own record below — see preClearForeignKeyStamp's own doc; refuse on failure.
  //
  // @decision 3b1944b6 (Round 8/CR7 item 2) — compute the generic "has an own record" answer itself via
  // `matched`/a pending scan — the (now-required) parameter can never be inferred by the chokepoint.
  const hasOwnPendingMatchForStamp = pendingUnresolvedQuarantines.some((p) => directPathIdentity(p.entry.repoPath) === identity);
  const preClear = preClearForeignKeyStamp(repoPath, matched.length > 0 || hasOwnPendingMatchForStamp);
  if (!preClear.ok) {
    return { wasQuarantined: true, reason: preClear.reason, liftedRepoPaths: [], stillQuarantined: true, refusedBeforeClear: true, stillBlockedCoOccupants: [] };
  }
  // `"broad"`: this route's own established, broad identity-wide-clear semantic (d4b25feb round 3) — unchanged.
  const own = tryClearMergeQuarantineByOwnIdentity(repoPath, "broad");
  if (own.matched) return own.result;
  // @decision 2a169469 (round 2, minor 3) — `wasQuarantined` stays FALSE (82032b5c round 4's "never
  // cleared by its own path" ruling holds unchanged) — a genuinely blocked PURE contributor still gets
  // named, instead of a silent "not found" lie by omission.
  const hostEntry = stillBlockedEntryFor(repoPath);
  if (hostEntry) {
    return {
      wasQuarantined: false, stillQuarantined: true,
      reason: stillQuarantinedReason(hostEntry, repoPath),
      liftedRepoPaths: [], stillBlockedCoOccupants: [],
    };
  }
  // Nothing active or pending matches this identity at all (round 7) — report NOT FOUND rather than
  // falling through to a recompute: a fresh canonicalRepoLockKey walk of a given string that resolves to
  // NOTHING under this exact repoPath can still walk UP to an ENCLOSING repo's real `.git` and collaterally
  // lift THAT unrelated, genuinely-quarantined repo (the same drift class round 5/6 already closed for the
  // pending-entry case, reached here through the "nothing matches at all" door instead — see the decision
  // record, round 7).
  return {
    wasQuarantined: false,
    reason: `no active or pending quarantine is stored under the exact repoPath '${repoPath}' — see GET /internal/merge-quarantine/list ${INTERNAL_ROUTE_CREDENTIAL_HINT} for the exact recorded repoPath/id to clear by`,
    liftedRepoPaths: [], stillBlockedCoOccupants: [],
  };
}

/**
 * A SCOPED SUBSET of the candidate identities {@link clearMergeQuarantineByKey} can actually lift for an
 * identity-wide human clear — `entry.repoPath` itself, every `contributorRepoPaths` member, and every
 * `reducedContributorRepoPaths` member still genuinely blocked by `entry` (via {@link
 * reducedCandidateBlockedByEntry}) — NEVER the full computation that function performs. It deliberately
 * omits what a TIED PENDING TWIN of the same identity would additionally contribute (that function's own
 * `candidateIdentities.add(p.entry.repoPath)` + its own contributors/reduced-contributors, ~L5755-5765) —
 * {@link clearBroadUnion} REFUSES outright whenever one exists (card 9497bb7e, CR finding 1) rather than
 * re-deriving that plan here, so this function is never asked to answer for a shape it would under-count.
 * Re-derived here, pure and read-only, so {@link clearBroadUnion}'s dry-run preview and its real
 * `confirmPaths` validation share the SAME computation and can never disagree.
 *
 * Deliberately NEVER includes a canonically-colliding PENDING sibling ({@link canonicalSiblingsFor}'s own
 * shape) — that identity is a DIFFERENT `directPathIdentity`, and `clearMergeQuarantineByKey`'s own
 * pending-tie loop only ever matches a pending entry sharing `identityRepoPath`'s own identity; a sibling
 * with a different identity is never touched by the real clear this function previews, so requiring its
 * confirmation would be inaccurate, not merely cautious.
 *
 * @decision 9497bb7e (CR finding 1) — a real probe found `clearMergeQuarantineByKey` can re-ingest a
 * placeholder's now-readable disk record and union in a genuine contributor this function never sees;
 * `clearBroadUnion` refuses outright on that shape instead of predicting it. See the decision record.
 */
export function computeBroadUnionVictimSet(entry: MergeQuarantineEntry): string[] {
  const set = new Set<string>();
  set.add(directPathIdentity(entry.repoPath));
  for (const c of entry.contributorRepoPaths ?? []) set.add(directPathIdentity(c));
  for (const c of entry.reducedContributorRepoPaths ?? []) {
    if (reducedCandidateBlockedByEntry(c, entry)) set.add(directPathIdentity(c));
  }
  return [...set].sort();
}

type BroadUnionRealResult = {
  wasQuarantined: boolean; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[]; stillBlockedCoOccupants: BlockedCoOccupant[];
  provenanceUnknown?: true; latchKept?: true; referencingRepoPaths?: string[];
  contentKeptRepoPaths?: string[]; unattributed?: true; unlinkFailedFiles?: string[];
};

/**
 * Composes {@link clearBroadUnion}'s own real-clear response: passes through every disclosure field
 * {@link clearMergeQuarantineByKey} can return (mirroring `/clear-by-path`'s own composition — decisions
 * `f5c42043`/`182c01cc`), PLUS the POST-CLEAR BACKSTOP — an identity in `liftedRepoPaths` but not in
 * `confirmedSet` is never a bare `ok`. Factored out so {@link composeBroadUnionClearResultTestOnly} can
 * exercise the backstop directly. See the decision record.
 */
function composeBroadUnionClearResult(result: BroadUnionRealResult, confirmedSet: ReadonlySet<string>, addressedRepoPath?: string) {
  const liftedIdentities = [...new Set(result.liftedRepoPaths.map(directPathIdentity))];
  const unconfirmedLifted = liftedIdentities.filter((p) => !confirmedSet.has(p));
  // @decision 97516691 (round 3) — the ADDRESSED identity is never named in `releasedStillBlockedRepoPaths`
  // (the shared helper omits it), so its own still-blocked state MUST ride `stillQuarantined`/`reason` here,
  // in the same shape the other clear routes use — moving it out of that list must not make it vanish.
  const stillBlockedAfter = addressedRepoPath !== undefined ? stillBlockedEntryFor(addressedRepoPath) : undefined;
  // @decision b11056a9 — a kept latch whose unlink failed names the file via the shared clause; with no
  // still-blocked reason to extend, the generic unattributed sentence is the base, so the clause never stands alone.
  const unlinkNames = result.unlinkFailedFiles ?? [];
  const keptBase = stillBlockedAfter ? stillQuarantinedReason(stillBlockedAfter, addressedRepoPath!) : (result.unattributed && liveUnlinkFailedNames(unlinkNames).length > 0 ? unattributedKeptReasonFor() : "");
  const keptReason = withUnlinkFailedClause(keptBase, unlinkNames);
  return {
    ok: true as const, dryRun: false as const,
    wasQuarantined: result.wasQuarantined, liftedRepoPaths: result.liftedRepoPaths,
    ...(stillBlockedAfter ? { stillQuarantined: true as const } : {}),
    ...(keptReason ? { reason: keptReason } : {}),
    // 97516691: same release-vs-admission disclosure as the three other clear routes.
    releasedStillBlockedRepoPaths: result.releasedStillBlockedRepoPaths ?? [],
    stillBlockedCoOccupants: result.stillBlockedCoOccupants,
    ...(result.provenanceUnknown ? { provenanceUnknown: true as const } : {}),
    ...(result.latchKept ? { latchKept: true as const, referencingRepoPaths: result.referencingRepoPaths } : {}),
    ...(result.contentKeptRepoPaths?.length ? { contentKeptRepoPaths: result.contentKeptRepoPaths } : {}),
    ...(result.unattributed ? { unattributed: true as const } : {}),
    ...(unconfirmedLifted.length > 0 ? {
      unconfirmedLifted,
      unconfirmedLiftedWarning: `*** UNCONFIRMED DESTRUCTION *** this clear ALSO lifted ${JSON.stringify(unconfirmedLifted)}, which was NOT in the confirmed set — this is a backstop firing for a shape this route's own pre-checks did not predict; investigate before trusting any other result from this entry's identity.`,
    } : {}),
  };
}

/** Test-only seam for {@link composeBroadUnionClearResult} — lets a test drive the REAL, shared
 *  composition (never a re-implementation) with a fabricated `liftedRepoPaths` that names something
 *  outside `confirmedPaths`, proving the backstop fires, without needing a genuine under-counting bug to
 *  exist. Never imported by `index.ts` or `gateway/server.ts` — the `TestOnly` suffix is load-bearing,
 *  same precedent as {@link reconcileClearedEntryIfPlaceholderTestOnly}. */
export function composeBroadUnionClearResultTestOnly(result: BroadUnionRealResult, confirmedPaths: string[]) {
  return composeBroadUnionClearResult(result, new Set(confirmedPaths.map(directPathIdentity)));
}

/**
 * The human-only, confirm-first escape for the exact stranding card 9497bb7e names: a union whose own
 * self-clear is refused by {@link selfClearRefusesForStaleKeyContributors} (the `6de79dc0`/`3be11be4`
 * stale-key/broad-`genuineContributorKeys` guard) with no contributor reachable through any REST route —
 * see that guard's own doc, and `remediationTextFor`'s `noHonestClearByPathTarget` branch, for why no
 * ordinary route can ever reach this shape. Reached ONLY via `POST /internal/merge-quarantine/clear-broad-
 * union` (loopback + the SAME `isGuardedInternalWrite` bearer tier `/clear`/`/clear-by-path` already use;
 * NO MCP tool anywhere exposes it — gateway/server.ts is the only caller).
 *
 * `dryRun:true` returns the CURRENT, authoritative victim set ({@link computeBroadUnionVictimSet}) and
 * deletes/writes nothing — the supported way for a human to learn exactly what `confirmPaths` must list,
 * never a static/cached answer. The real call (`dryRun:false`) REFUSES unless the given `confirmPaths`,
 * normalized via {@link directPathIdentity}, is an EXACT match (neither a subset nor a superset) of that
 * SAME freshly-recomputed set — an extra, unrecognized path is refused exactly like a missing one, since
 * either shape means the human is confirming against a stale or misunderstood list, not the real one. If
 * the union's own membership genuinely changed between a dry run and the real call, the freshly-recomputed
 * set differs from what was confirmed and this refuses — no caching, no TOCTOU window.
 *
 * On an exact match, deletion reuses {@link clearMergeQuarantineByKey} UNCONDITIONALLY — the SAME
 * unconditional per-key delete every ordinary identity-wide human clear already calls — at any ONE of the
 * entry's own live-armed keys (lifting one lifts every key this entry is armed under; see that function's
 * own `keysToLift` computation). This function never reimplements the delete, and never bypasses the
 * `selfClearRefusesForStaleKeyContributors` guard anywhere else — only THIS one, narrowly-scoped,
 * confirm-first route is permitted to call `clearMergeQuarantineByKey` on an entry the guard refuses.
 *
 * @decision 9497bb7e (CR round 3) — the selection (which entry) and the verdict (accept/refuse) are BOTH
 * owned by {@link broadUnionTargetFor}, never re-stated inline here — see that function's own doc for why.
 */
export function clearBroadUnion(repoPath: string, confirmPaths: string[], dryRun: boolean):
  | { ok: false; reason: string; victimPaths?: string[] }
  | { ok: true; dryRun: true; victimPaths: string[] }
  | ReturnType<typeof composeBroadUnionClearResult> {
  const target = broadUnionTargetFor(repoPath);
  if (!target.accepts) {
    return { ok: false, reason: target.reason };
  }
  const entry = target.entry;
  const victimPaths = computeBroadUnionVictimSet(entry);
  if (dryRun) return { ok: true, dryRun: true, victimPaths };
  const victimSet = new Set(victimPaths);
  const confirmedSet = new Set((confirmPaths ?? []).map(directPathIdentity));
  const missing = victimPaths.filter((p) => !confirmedSet.has(p));
  const extra = [...confirmedSet].filter((p) => !victimSet.has(p));
  if (missing.length > 0 || extra.length > 0) {
    return {
      ok: false,
      reason: `confirmPaths does not EXACTLY match the current victim set — nothing was cleared.` +
        (missing.length ? ` Missing: ${JSON.stringify(missing)}.` : "") +
        (extra.length ? ` Unrecognized (not a genuine victim right now): ${JSON.stringify(extra)}.` : "") +
        ` Call this route with dryRun:true first to read the current, authoritative set, then resend with EXACTLY that set.`,
      victimPaths,
    };
  }
  const anyLiveKey = liveArmedKeysOf(entry)[0]!;
  const result = clearMergeQuarantineByKey(anyLiveKey, entry.repoPath, undefined, true);
  // The addressed identity is `entry.repoPath`, which equals the caller's `repoPath` by `directPathIdentity`
  // BY CONSTRUCTION: `broadUnionTargetFor` selects only an active entry whose own `directPathIdentity(entry.repoPath)`
  // equals the caller's identity (a contributor's path never resolves to the union) — the same identity
  // `clearMergeQuarantineByKey` excludes as addressed, so the two can never differ.
  return composeBroadUnionClearResult(result, confirmedSet, entry.repoPath);
}

/**
 * @decision abccee85 (round 6) — the pending lookup below matches by {@link directPathIdentity}, never a
 * freshly recomputed `canonicalRepoLockKey` — see the decision record for the "clear(outer) reports
 * ok:true while outer stays blocked by an unrelated pending inner, forever" bug this closes.
 *
 * @decision abccee85 (round 7) — identity-only matching still fails OPEN for the R/sub-then-query-R shape
 * (a pending nested-path latch queried later via a different same-repo path, once resolvable again) — see
 * the decision record's "Round 7" section for the repro and the two fallback passes' own safety argument.
 */
/**
 * The shared tier chain `activeMergeQuarantineFor` uses to find a pending entry genuinely matching
 * `repoPath` (never a positional/first-hit guess — card `188b145f`): direct identity, ancestor-alias,
 * resolvable-and-freshly-keyed, then a still-unresolvable entry gated on its OWN trusted `resolvedKey`
 * (card `883e29bc`). Factored out so the `direct`-exists-but-unverified branch (card `d163aef5`) can
 * reuse the EXACT same matcher the no-`direct` branch already uses, rather than inventing a second one.
 */
function findPendingIndicesFor(repoPath: string, key: string, excludedEntries?: ReadonlySet<MergeQuarantineEntry>): number[] {
  const identity = directPathIdentity(repoPath);
  // @decision 613e4592 — `excludedEntries` removes entries from EVERY tier, so a lower tier can still match once the winning one is gone.
  const pend = (pred: (p: PendingUnresolvedQuarantine) => boolean): number[] => collectPendingIndices((p) => !excludedEntries?.has(p.entry) && pred(p));
  // @decision 188b145f — collect EVERY identity-matching index at the winning tier, never just the first
  // (mirrors `clearMergeQuarantineLatchFile`'s/`clearMergeQuarantineByRecordedPath`'s own `.filter(...)`
  // pending match loops) — see the decision record for why "first hit" silently orphaned the rest forever.
  let indices = pend((p) => directPathIdentity(p.entry.repoPath) === identity);
  if (indices.length === 0) {
    const ancestorIdentity = ancestorAwarePathIdentity(repoPath);
    indices = pend((p) => ancestorAwarePathIdentity(p.entry.repoPath) === ancestorIdentity);
  }
  if (indices.length === 0) {
    indices = pend((p) => isRepoPathCurrentlyResolvable(p.entry.repoPath) && canonicalRepoLockKey(p.entry.repoPath) === key);
  }
  if (indices.length === 0) {
    // @decision 883e29bc — match a STILL-unresolvable entry by key, gated on its OWN resolvedKey (PASS
    // 1/1b's divert); never a bare never-resolved no-resolvedKey latch (abccee85/r7's "nothing to walk").
    // @decision 43cf3b26 (CR 46c5c492) — gate on informativeKeysFor (scalar ∪
    // resolvedKeys), never the scalar alone, or a plural-only pending entry never matches here.
    indices = pend((p) => !isRepoPathCurrentlyResolvable(p.entry.repoPath) && informativeKeysFor(p.entry).length > 0 && canonicalRepoLockKey(p.entry.repoPath) === key);
  }
  return indices;
}

/** Process-local: the op that minted each raise token. An entry's own `opId` stays the FIRST raiser's across
 *  folds and token clears, so "who still holds this latch" must be answered per token. */
const raiseTokenOpIds = new Map<string, string>();

/** True iff `repoPath` is quarantined AND at least one outstanding token on its entry was raised by `opId`.
 *  False once that op's own token(s) cleared, even if the entry (carrying a later raiser's token) still stands.
 *  @decision 6f5a5505 — never answer this from `entry.opId` alone. */
export function quarantineHeldByOp(repoPath: string, opId: string): boolean {
  const entry = activeMergeQuarantineFor(repoPath);
  return !!entry && entry.tokens.some((t) => raiseTokenOpIds.get(t) === opId);
}

export function activeMergeQuarantineFor(repoPath: string): MergeQuarantineEntry | undefined {
  const key = canonicalRepoLockKey(repoPath);
  const direct = activeQuarantines.get(key);
  if (pendingUnresolvedQuarantines.length === 0) return direct;
  if (direct) {
    // @decision 8a1bc2ef (round 2, Code Review) — only absorb into `direct` when IT is genuinely
    // key-verified, never when it merely occupies `key` via PASS 1's degraded dual-arm fallback — see the
    // decision record for the nested-repo repro this guard closes.
    if (!isKeyVerifiedFor(direct.repoPath, key)) {
      // `direct` occupying `key` only via a SECOND/stale arm is not proof it's the right answer for THIS
      // repoPath — but ONLY when `repoPath` ITSELF is not currently resolvable: a resolvable `repoPath`
      // whose own fresh key genuinely IS `key` (e.g. a subdir of a real enclosing repo that `direct`
      // coincidentally also shares the key with) is EXACTLY the shape `direct-verified-guard`'s own test
      // requires `direct` to keep answering for, unsubstituted — that query's own resolvability, by
      // itself, says nothing about whether `direct`'s presence is legitimate. Restricting to an
      // UNRESOLVABLE `repoPath` is what makes this safe: only then can a genuinely-matching PENDING
      // entry (the SAME tier chain findPendingIndicesFor's own doc describes) answer more precisely.
      //
      // @decision d163aef5 — changes WHICH entry is returned, never WHETHER one is; no match (or a
      // resolvable `repoPath`) still returns `direct` exactly as before, and the verified-`direct`
      // branch below stays untouched.
      //
      // @decision 43cf3b26 (CR 46c5c492, CRITICAL) — skip the pending search entirely
      // when `direct` is ALREADY the query's own identity — tier 4 matches purely by KEY, so an unrelated
      // sibling sharing this key could otherwise shadow an already-correct `direct` with its own content.
      if (!isRepoPathCurrentlyResolvable(repoPath) && directPathIdentity(direct.repoPath) !== directPathIdentity(repoPath)) {
        const matchIndices = findPendingIndicesFor(repoPath, key);
        if (matchIndices.length > 0) {
          return (pendingUnresolvedQuarantines[matchIndices[0]!] as PendingUnresolvedQuarantine).entry;
        }
      }
      return direct;
    }
    // @decision 8a1bc2ef — a sibling pending entry (card 7673d096) can share this exact key without ever
    // matching the identity that originally armed `direct` — absorb it now, or this fast path never
    // looks at `pendingUnresolvedQuarantines` again for this key. See the decision record for the repro.
    const siblingIndices = collectCrossTierSiblingIndices(key, []);
    if (siblingIndices.length === 0) return direct;
    // @decision 8db913e2 (round 3) — this call's own `writeSucceeded` used to be discarded silently; log
    // the same way activeMergeQuarantineFor's OTHER consume call site (below) already does on a failure.
    const { armed, matched: consumed, writeSucceeded } = consumeMatchedPendingsIntoArmedEntry(siblingIndices, key, direct);
    if (!writeSucceeded) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] absorbed ${consumed.length} sibling pending quarantine entr${consumed.length === 1 ? "y" : "ies"} into ${armed.repoPath}'s own already-armed key but could NOT durably persist the result — still enforced in THIS process, but the ORIGINAL sibling source file(s) (${consumed.map((p) => p.sourceFile).join(", ")}) are now tracked as owned by this entry's own orphanLatchFiles rather than deleted; a later boot can still recover it.`);
    }
    return armed;
  }
  const indices = findPendingIndicesFor(repoPath, key);
  if (indices.length === 0) return undefined;
  const matched = indices.map((i) => pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine); // indices are verified hits above
  const first = matched[0] as PendingUnresolvedQuarantine;
  if (!isRepoPathCurrentlyResolvable(first.entry.repoPath)) {
    // STILL can't be verified — report it active for THIS query, but leave EVERY matched entry in
    // `pendingUnresolvedQuarantines` rather than pinning any of them to a key that may not hold once the
    // path genuinely resolves. Pinning here would reopen the exact bug this pending mechanism exists to
    // close: a LATER remount recomputes a DIFFERENT (real) key, and an already-graduated entry sitting
    // under the degraded key would miss it exactly like the original one-boot fail-open did, just later.
    // Tiers 1/2/4 (direct identity, ancestor-alias, resolvedKey) only ever match entries sharing
    // `first`'s identity, so its resolvability speaks for all of them. Tier 3 (cross-tier sibling) never
    // reaches this branch at all — its own predicate requires every match to already be resolvable.
    return first.entry;
  }
  // Genuinely resolvable now — graduate EVERY identity-matching pending entry in ONE step via the shared
  // {@link consumeMatchedPendingsIntoArmedEntry} helper (card 188b145f, round 3): splicing only the first
  // used to leave the rest stuck in `pendingUnresolvedQuarantines` forever (a later query for the same
  // repo always hits `direct` above and never looks at `pendingUnresolvedQuarantines` again). This happens
  // UNCONDITIONALLY, in-memory, regardless of whether the durable write succeeds — mirroring PASS 1's own
  // migrate branch, enforcement for THIS process must not wait on disk I/O succeeding.
  //
  // @decision 8a1bc2ef — ALSO absorb any OTHER pending entry sharing this exact canonical key, even one
  // that never matched at the winning tier's own identity (e.g. a toplevel-bound sibling's own pending
  // entry when THIS query graduated via a subdir's identity instead) — see the decision record.
  const siblingIndices = collectCrossTierSiblingIndices(key, indices);
  const allIndices = siblingIndices.length > 0 ? [...indices, ...siblingIndices] : indices;
  const { armed, matched: consumed, writeSucceeded } = consumeMatchedPendingsIntoArmedEntry(allIndices, key);
  if (!writeSucceeded) {
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] lazily re-resolved ${consumed.length} pending unverifiable quarantine entr${consumed.length === 1 ? "y" : "ies"} for ${armed.repoPath} but could NOT durably persist it under its now-known key — still enforced in THIS process, but the ORIGINAL file(s) (${consumed.map((p) => p.sourceFile).join(", ")}) are now tracked as owned by this entry's own orphanLatchFiles rather than deleted; a later boot can still recover it.`);
  }
  return armed;
}

/**
 * A PURE, read-only mirror of {@link activeMergeQuarantineFor}'s own lookup order — same tier chain, but
 * never absorbs a cross-tier sibling or graduates a pending entry (both durable mutations the real
 * function performs). Either omission CAN change WHICH entry the query resolves to, not just whether it
 * does — {@link unionQuarantineEntries} keeps the OLDER side's own identity fields, so an older sibling
 * can outrank `direct`/the first pending match. Both branches below compute that same would-be winner via
 * the SAME pure `unionQuarantineEntries` calls, in the SAME fold order, as the real function's own union
 * chain — never via `consumeMatchedPendingsIntoArmedEntry` itself, which also splices
 * `pendingUnresolvedQuarantines` and writes to disk.
 *
 * @decision 2a169469 (round 3) — neither omission changes WHETHER a query resolves to SOME entry; see the
 * paragraph above for what it DOES change and how this function compensates.
 */
function activeMergeQuarantineForPeek(repoPath: string, excludedEntries?: ReadonlySet<MergeQuarantineEntry>): MergeQuarantineEntry | undefined {
  const key = canonicalRepoLockKey(repoPath);
  const armed = activeQuarantines.get(key);
  const direct = armed && !excludedEntries?.has(armed) ? armed : undefined;
  if (pendingUnresolvedQuarantines.length === 0) return direct;
  if (direct) {
    if (!isKeyVerifiedFor(direct.repoPath, key)) {
      if (!isRepoPathCurrentlyResolvable(repoPath) && directPathIdentity(direct.repoPath) !== directPathIdentity(repoPath)) {
        const matchIndices = findPendingIndicesFor(repoPath, key, excludedEntries);
        if (matchIndices.length > 0) {
          return (pendingUnresolvedQuarantines[matchIndices[0]!] as PendingUnresolvedQuarantine).entry;
        }
      }
      return direct;
    }
    // The real function would absorb any cross-tier sibling into `direct` here (a durable union write).
    // Peek never writes, but must still compute WHICH identity would WIN that union — mirrors
    // `consumeMatchedPendingsIntoArmedEntry(siblingIndices, key, direct)`'s own fold: reduce the siblings
    // together first, then union the result with `direct` as the trailing `extra`.
    const siblingIndices = collectCrossTierSiblingIndices(key, [], excludedEntries);
    if (siblingIndices.length === 0) return direct;
    const siblingEntries = siblingIndices.map((i) => (pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine).entry);
    const unionedSiblings = siblingEntries.slice(1).reduce((acc, e) => unionQuarantineEntries(acc, e), siblingEntries[0] as MergeQuarantineEntry);
    return unionQuarantineEntries(unionedSiblings, direct);
  }
  const indices = findPendingIndicesFor(repoPath, key, excludedEntries);
  if (indices.length === 0) return undefined;
  const matched = indices.map((i) => (pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine).entry);
  const first = matched[0] as MergeQuarantineEntry;
  if (!isRepoPathCurrentlyResolvable(first.repoPath)) {
    // STILL can't be verified — the real function returns `first.entry` unchanged here too; no union to
    // mirror.
    return first;
  }
  // The real function would graduate this match (plus any cross-tier sibling) into `activeQuarantines`
  // here once resolvable — mirrors `consumeMatchedPendingsIntoArmedEntry(allIndices, key)`'s own fold:
  // `indices`' own matches first, then any cross-tier siblings, reduced together with no trailing `extra`.
  const siblingIndices = collectCrossTierSiblingIndices(key, indices, excludedEntries);
  const allEntries = siblingIndices.length > 0
    ? [...matched, ...siblingIndices.map((i) => (pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine).entry)]
    : matched;
  return allEntries.slice(1).reduce((acc, e) => unionQuarantineEntries(acc, e), allEntries[0] as MergeQuarantineEntry);
}

/**
 * The ONE shared, PURE answer to "is `repoPath` still blocked right now, and by which entry" — used by
 * all three human clear routes so they can never drift on the same queried state. Mirrors {@link
 * resolveQuarantineFor}'s own lookup order exactly, via {@link activeMergeQuarantineForPeek} instead of
 * the mutating {@link activeMergeQuarantineFor}.
 *
 * @decision 2a169469 — NOT a drop-in for `resolveQuarantineFor` at an ENFORCEMENT site —
 * `assertRepoNotQuarantined` keeps calling the real, mutating one; this is for a read-only check only.
 *
 * Exported (unlike its siblings `ownIdentityEntryFor`/`resolveQuarantineFor`) so the test corpus can
 * directly assert the mirror-of-enforcement invariant this card's own Code Review required: for every
 * probed shape, `!!stillBlockedEntryFor(identity) === !assertRepoNotQuarantined(identity).ok`.
 */
export function stillBlockedEntryFor(repoPath: string, excludedEntries?: ReadonlySet<MergeQuarantineEntry>): MergeQuarantineEntry | undefined {
  if (!isRepoPathCurrentlyResolvable(repoPath)) {
    const own = ownIdentityEntryFor(repoPath, excludedEntries);
    if (own) return own;
  }
  return activeMergeQuarantineForPeek(repoPath, excludedEntries);
}

/** Diagnostic snapshot only (e.g. a status endpoint) — never used to decide anything itself. Includes
 *  PENDING (boot-unverifiable) entries too, so a human reading this never sees a blind spot that
 *  `activeMergeQuarantineFor` itself would resolve the moment it's actually queried for that repo.
 *  De-duped by entry IDENTITY (reference) ACROSS BOTH sources in ONE Set — an entry armed under two keys
 *  (see `armedKeys`) sits twice in `activeQuarantines.values()` (once per key), and (card 883e29bc) PASS
 *  1/1b's degraded-arm diversion can ALSO push the SAME object into `pendingUnresolvedQuarantines` (it is
 *  armed at its own resolvedKey while its degraded walked-up key's signal is deferred to pending) — either
 *  way, it must be reported once, never twice. */
export function listActiveMergeQuarantines(): MergeQuarantineEntry[] {
  return [...new Set([...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)])];
}

/**
 * A STRUCTURAL invariant this module WANTS every boot's final state to satisfy: for each distinct repo
 * IDENTITY (never a key, which can be shared/degraded), at most ONE object represents it, OR EXACTLY TWO
 * forming one genuinely-active entry plus one independent, genuinely-pending entry (card `d4b25feb`'s own
 * "one identity, two raise-groups" shape — a repoPath raised once while resolvable, then again later while
 * unresolvable) — and in that two-object case, their token SETS must be completely DISJOINT (no token in
 * both; a shared token would mean a stale, un-synced copy, the exact staleness `d4b25feb` round 3 fixed).
 * "Active" here includes an 883e29bc boot-diverted TWIN (the same object ALSO present in
 * `pendingUnresolvedQuarantines` by reference) — see the `64283e06` decision below for why excluding it
 * was itself a bug, not an extra safeguard.
 * `listActiveMergeQuarantines`'s own reported count must equal the total number of distinct OBJECTS (never
 * identities — one identity can now legitimately own two). TEST-ONLY (never a production call site — this
 * module's own guard, `no-src-testonly-import-guard.mjs`, keeps a `packages/daemon/src/**` file from ever
 * importing it).
 *
 * ⚠️ NOT actually true of every reachable fixture: a degraded X at Kx with an OLDER stale-named sibling S
 * migrating to Kx is a KNOWN, pre-existing, by-design counter-example where S is reported twice and X
 * zero times. Calling this on such a fixture correctly reports a violation; that is NOT a sign this check
 * is broken, it is the check doing its job against a case no current fix reaches.
 *
 * @decision a2f381dc — the counter-example above (M-2) is accepted and documented, not fixed. See the
 * decision record.
 *
 * @decision fd189d91 — catches the NEXT spread-replace site that forgets to route through
 * {@link replaceEntryEverywhere}, not just the two this card already found. See the decision record.
 *
 * @decision d4b25feb (round 3) — the ORIGINAL "at most one object per identity, always" invariant this
 * function asserted is now TOO STRICT (it would flag this card's own legitimate new shape as a violation);
 * see this function's own updated doc above for the replacement rule.
 *
 * @decision 64283e06 — a twin (active AND pending, by reference) must still count as the "active" side
 * of the 2-object rule — requiring it be pending-FREE wrongly rejected the real post-reboot shape.
 */
export function assertQuarantineIdentityInvariantTestOnly(): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const byIdentity = new Map<string, MergeQuarantineEntry[]>();
  const activeEntrySet = new Set(activeQuarantines.values());
  const pendingEntrySet = new Set(pendingUnresolvedQuarantines.map((p) => p.entry));
  const allRaw: MergeQuarantineEntry[] = [...activeQuarantines.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)];
  for (const e of allRaw) {
    const identity = directPathIdentity(e.repoPath);
    const list = byIdentity.get(identity) ?? [];
    if (!list.includes(e)) list.push(e); // reference-dedup within the same identity bucket
    byIdentity.set(identity, list);
  }
  for (const [identity, list] of byIdentity) {
    if (list.length <= 1) continue;
    // @decision d4b25feb (round 3) — exactly TWO is legitimate when one is genuinely active-only, the
    // other genuinely pending-only, and their token sets are completely disjoint (card's own new shape).
    if (list.length === 2) {
      const [a, b] = list as [MergeQuarantineEntry, MergeQuarantineEntry];
      const aActive = activeEntrySet.has(a), bActive = activeEntrySet.has(b);
      const aPending = pendingEntrySet.has(a), bPending = pendingEntrySet.has(b);
      // @decision 64283e06 — a twin (active AND pending, by reference — 883e29bc's own boot-diverted
      // shape) still counts as the "active" side here; only the OTHER object must be pending-ONLY.
      const oneActiveOnePending = (aActive && bPending && !bActive) || (bActive && aPending && !aActive);
      const tokensOverlap = a.tokens.some((t) => b.tokens.includes(t));
      if (oneActiveOnePending && !tokensOverlap) continue; // legitimate
    }
    violations.push(`identity ${identity} (repoPath '${list[0]?.repoPath}') has ${list.length} DISTINCT (non-reference-equal) objects representing it — expected exactly 1, or exactly 2 forming one active + one independent pending entry with disjoint tokens`);
  }
  const reportedCount = listActiveMergeQuarantines().length;
  // @decision d4b25feb (round 3) — compare against the total distinct OBJECT count, never the identity
  // count: one identity can now legitimately own two distinct objects, so `byIdentity.size` under-counts.
  const distinctObjectCount = new Set(allRaw).size;
  if (reportedCount !== distinctObjectCount) {
    violations.push(`listActiveMergeQuarantines() reported ${reportedCount} entries but there are ${distinctObjectCount} distinct objects`);
  }
  return { ok: violations.length === 0, violations };
}

/** The bare 24-hex-character latch FILE id (never a repoPath) `repoPath`'s own canonical key currently
 *  hashes to. TEST/DIAGNOSTIC HELPER ONLY (round 3, card c0be9bf9) — no production call site hands this to
 *  a human; `GET /internal/merge-quarantine/list` hands out {@link quarantineLatchFileIdsFor}'s own id
 *  list instead. Kept for a caller (today, only tests) that already holds a bare repoPath and wants the
 *  exact id a FRESH recompute would produce for it, without duplicating this module's hashing by hand.
 *
 *  ⚠️ Do not reach for this in new production code — for an entry armed under more than one key (a
 *  dual-armed `resolvedKey`-vs-current-key entry, decision 54054c01) it can name a DIFFERENT file than the
 *  one that is actually durable on disk, or miss one entirely. */
export function quarantineLatchIdFor(repoPath: string): string {
  return quarantineHashFor(repoPath);
}

/**
 * THE single id-derivation chokepoint for a PENDING entry's `sourceFile` — used by BOTH
 * {@link quarantineLatchFileIdsFor} (the forward, entry→id direction) and
 * {@link clearMergeQuarantineLatchFile}'s own reverse, id→entries match, so the two can never compute a
 * DIFFERENT id for the same `sourceFile`.
 *
 * @decision fd189d91 — a `.tmp-safety-` shaped sourceFile's embedded hash prefix is the COLLIDING
 * SIBLING's own real key hash, never this entry's own identity — hand out a hash of the FULL basename
 * instead, or this id collides with the sibling's real one. See the decision record for the repro.
 */
function pendingLatchIdFor(sourceFile: string): string {
  if (SAFETY_TMP_RE.test(sourceFile)) {
    return createHash("sha256").update(sourceFile).digest("hex").slice(0, 24);
  }
  // @decision d4b25feb — a pending-divert basename (clean final OR a crash-left tmp residue) is NOT
  // itself a valid 24-hex id — hash the FULL basename, mirroring the SAFETY_TMP_RE branch above.
  //
  // @decision 8a79dd31 — a collision-suffixed fresh mint (clean, OR its own
  // crash-left tmp residue) is the SAME shape: its own basename is not a valid 24-hex id either.
  if (
    PENDING_DIVERT_RE.test(sourceFile) || PENDING_DIVERT_TMP_RE.test(sourceFile)
    || PENDING_DIVERT_COLLISION_RE.test(sourceFile) || PENDING_DIVERT_COLLISION_TMP_RE.test(sourceFile)
  ) {
    return createHash("sha256").update(sourceFile).digest("hex").slice(0, 24);
  }
  // @decision 6237bef6 — sourceFile is `<hash>.json` for a PASS-1-sourced pending entry but
  // `<hash>.json.tmp-<pid>` for a PASS-1b tmp-residue one — cut at the first `.json`, not a fixed
  // trailing-length slice, so both shapes recover the bare hash (never a literal `.json` substring).
  const jsonIdx = sourceFile.indexOf(".json");
  return jsonIdx === -1 ? sourceFile : sourceFile.slice(0, jsonIdx);
}

/** The on-disk latch file id(s) for `entry` — one per key it is armed under
 *  ({@link MergeQuarantineEntry.armedKeys}), or, for a PENDING (boot-unverifiable) entry with no
 *  `armedKeys` of its own, the id {@link pendingLatchIdFor} derives from its own recorded `sourceFile`
 *  name. Exported so a human-facing listing route can hand out id(s) usable with
 *  {@link clearMergeQuarantineLatchFile}.
 *
 * @decision c0be9bf9 — not every id in the array has its own physical file; `ids[0]` names a real one
 * whenever any armed key has one (sorted real-file-first), but not when a failed durable write leaves
 * none with a file at all — see the decision record.
 */
export function quarantineLatchFileIdsFor(entry: MergeQuarantineEntry): string[] {
  // @decision 3152ec90 — gate every member through `entryStillOwnsKey` first — a
  // stale `armedKeys` member would otherwise hand out a FOREIGN entry's own latch id as if it belonged
  // to `entry`.
  // @decision 1fc3a561 — widened to {@link liveArmedKeysOf}, never `entry.armedKeys` alone — a
  // re-pointed twin could otherwise hand out a pending-sourceFile-derived or fresh-hash id instead of
  // its own real live-armed key ids. See the decision record.
  const ownedArmedKeys = liveArmedKeysOf(entry).filter((k) => entryStillOwnsKey(k, entry));
  if (ownedArmedKeys.length) {
    const ids = [...new Set(ownedArmedKeys.map(quarantineHashForKey))];
    return ids.sort((a, b) => {
      const aExists = fs.existsSync(path.join(MERGE_QUARANTINE_DIR, `${a}.json`));
      const bExists = fs.existsSync(path.join(MERGE_QUARANTINE_DIR, `${b}.json`));
      return aExists === bExists ? 0 : aExists ? -1 : 1;
    });
  }
  const pending = pendingUnresolvedQuarantines.find((p) => p.entry === entry);
  if (pending) return [pendingLatchIdFor(pending.sourceFile)];
  // `entry` can be a SYNTHETIC, not-yet-graduated union (`activeMergeQuarantineForPeek`'s own pure winner
  // computation) with no real backing — a bare hash of its own future key would offer an id with no file
  // behind it yet. Recover the REAL pending entries that fed it instead (same tier match Peek used).
  // @decision 2a169469 (round 4) — every offered id below is backed by a real on-disk `sourceFile`.
  const key = canonicalRepoLockKey(entry.repoPath);
  const matchedIndices = findPendingIndicesFor(entry.repoPath, key);
  const siblingIndices = collectCrossTierSiblingIndices(key, matchedIndices);
  const contributingIndices = [...matchedIndices, ...siblingIndices];
  if (contributingIndices.length > 0) {
    return [...new Set(contributingIndices.map((i) => pendingLatchIdFor((pendingUnresolvedQuarantines[i] as PendingUnresolvedQuarantine).sourceFile)))];
  }
  return [quarantineHashFor(entry.repoPath)];
}

/**
 * The reason text for a clear that ran but left `after`'s own identity still quarantined — names WHICH
 * blocker remains (the SAME one `before` already was, or a DIFFERENT repo's own separate quarantine) and
 * the clear-by-path/clear-by-id remedy. Shared by {@link clearMergeQuarantineReporting} and {@link
 * clearMergeQuarantineLatchFile} so the two can never disagree about how this is worded.
 *
 * @decision 64283e06 — factored out of `clearMergeQuarantineReporting` so `clearMergeQuarantineLatchFile`
 * can report the SAME truthful "still quarantined" shape instead of claiming unqualified success while an
 * independent record (card d4b25feb's own "two independent raise-groups") still blocks.
 */
function stillQuarantinedReason(after: MergeQuarantineEntry, queriedRepoPath: string): string {
  const latchId = quarantineLatchFileIdsFor(after)[0];
  // @decision 2a169469 — do not derive this wording from a pre-clear `before` entry compared to `after`:
  // both can already be the same contributor-matched host, making "same" true even though neither is
  // the queried repoPath's own entry. Compare `after` against the QUERIED identity directly instead.
  const queriedIdentity = directPathIdentity(queriedRepoPath);
  const isOwnEntry = directPathIdentity(after.repoPath) === queriedIdentity;
  // @decision 2a169469 (round 3) — gate the PLAIN `contributorRepoPaths` wording on `queriedRepoPath`
  // being UNRESOLVABLE: a RESOLVABLE plain contributor is blocked via the key-collapse/ancestor tier, not
  // this one.
  // @decision 8d775613 (round 2) — a `reducedContributorRepoPaths` match is NOT resolvability-gated and
  // carries NO exclusion: the marker is written by two mechanisms the data cannot tell apart (see the
  // record), so its own text must stay neutral — never claim token membership or "never lifts".
  const isReducedContributorOfAfter = after.reducedContributorRepoPaths?.includes(queriedIdentity) ?? false;
  const isUnresolvedPlainContributorOfAfter = !isRepoPathCurrentlyResolvable(queriedRepoPath) &&
    (after.contributorRepoPaths?.some((c) => directPathIdentity(c) === queriedIdentity) ?? false);
  const isHostOfContributor = !isOwnEntry && (isReducedContributorOfAfter || isUnresolvedPlainContributorOfAfter);
  const reason = isOwnEntry
    ? `repoPath is still quarantined by its own recorded entry (repoPath '${after.repoPath}', latch id '${latchId}') — this clear did not lift it`
    : isReducedContributorOfAfter
      ? `repoPath's identity is recorded as reduced under another, still-quarantined entry (host repoPath '${after.repoPath}', latch id '${latchId}') — repoPath's own clear cannot resolve this further; clearing '${after.repoPath}'s own quarantine (see below) is what lifts it`
      : isUnresolvedPlainContributorOfAfter
        ? `repoPath is quarantined because it is a recorded CONTRIBUTOR folded into another, still-quarantined entry's own token set (host repoPath '${after.repoPath}', latch id '${latchId}') — clearing repoPath directly never lifts a contributor; the HOST must be cleared`
        : `repoPath is quarantined by ANOTHER repo's own, separate quarantine (repoPath '${after.repoPath}', latch id '${latchId}') that this clear never addressed`;
  // @decision 9a55fb90 — route the bare-id suggestion through the SAME collision check as
  // assertRepoNotQuarantined, never offer it unconditionally — a collision at this key makes it
  // ambiguous here too.
  const ambiguousIdentities = ambiguousIdentitiesForLatchId(after, latchId);
  // @decision 9497bb7e — the plain clear-by-path suggestion below is a dead end whenever `after`'s own
  // self-clear would itself refuse (6de79dc0's guard) — route to the SAME honest text instead. See record.
  if (selfClearRefusesForStaleKeyContributors(after)) {
    return `${reason} — clearing by ${JSON.stringify({ repoPath: after.repoPath })} directly would itself refuse right now (a separately-raised contributor is still folded in): ${remediationTextFor([after.repoPath], ambiguousIdentities, false, entryGenuinelyOwnsALiveArmedKeyOfItsOwn(after), broadUnionTargetFor(after.repoPath).accepts)}.`;
  }
  // @decision 8e8bc0be — name `{id}` only when the by-id clear would follow it (the shared core), never on the ambiguity count alone.
  // @decision 613e4592 — and only when that id releases exactly `after`'s identity (the shared guard); the descriptive "latch id" text above is unaffected.
  const clearByIdSuggestion = totalAmbiguousCount(ambiguousIdentities) > 0 || followableIdFor(after.repoPath, latchId) === undefined ? "" : ` or ${JSON.stringify({ id: latchId })}`;
  return `${reason} — use POST /internal/merge-quarantine/clear-by-path with ${JSON.stringify({ repoPath: after.repoPath })}${clearByIdSuggestion} to clear it directly.`;
}

/**
 * Which identities in `liftedRepoPaths` were released as a SIDE EFFECT of addressing `addressedRepoPaths`
 * — never one of the identity/identities the human actually named, and never one sharing the SAME
 * canonical key (an ordinary same-key bare-subdirectory contributor, `3be11be4`'s own CASE 1/2
 * ancestor-collapse shape, is not a separately-outstanding quarantine worth a confirm-no-process warning —
 * only a genuinely SEPARATE repo, with a genuinely different key, is).
 *
 * @decision 1872935d (CR round 2, MAJOR) — compares by {@link canonicalRepoLockKey}, NEVER path nesting
 * (Round 1's `isNestedUnderKey` check hid a genuinely separate repo's release whenever it was nested
 * inside, or enclosed, the addressed path). See the decision record's "Round 2" section for the full fix.
 *
 * @decision 1872935d (Lead review after CR round 2) — an exact {@link directPathIdentity} match against
 * `addressedRepoPaths` is ALSO excluded, independent of key resolution (otherwise a failed ADDRESSED key
 * walk reports the addressed path as "also released" against itself). `keyFn` is a TEST SEAM only.
 */
export function alsoReleasedRepoPaths(liftedRepoPaths: string[], addressedRepoPaths: string[], keyFn: (repoPath: string) => string = canonicalRepoLockKey): string[] {
  const safeKey = (p: string): string | undefined => {
    try { return keyFn(p); } catch { return undefined; }
  };
  const addressedKeys = addressedRepoPaths.map(safeKey);
  const addressedIdentities = addressedRepoPaths.map(directPathIdentity);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rp of liftedRepoPaths) {
    const identity = directPathIdentity(rp);
    if (addressedIdentities.includes(identity)) continue;
    const liftedKey = safeKey(rp);
    const sameKeyAsAddressed = liftedKey !== undefined && addressedKeys.some((k) => k !== undefined && k === liftedKey);
    if (sameKeyAsAddressed || seen.has(identity)) continue;
    seen.add(identity);
    result.push(rp);
  }
  return result;
}

/**
 * Human-readable, POST-HOC disclosure for a non-empty {@link alsoReleasedRepoPaths} result — same
 * confirm-no-process voice `remediationTextFor`'s own `ownKeyAlsoReleasedClause` (card 6de79dc0) uses for
 * its PRE-action warning. This is the AFTER-the-fact twin: the clear has already run, so this never asks a
 * human to confirm anything before acting — only after, honestly labeled as such. Returns `undefined` for
 * an empty input so a caller can `...(warning ? { alsoReleasedWarning: warning } : {})`.
 *
 * @decision 1872935d — see {@link alsoReleasedRepoPaths}'s own doc for why this exists.
 */
export function alsoReleasedWarningFor(alsoReleased: string[]): string | undefined {
  if (alsoReleased.length === 0) return undefined;
  return `This clear ALSO released ${alsoReleased.length} other, separately-outstanding unconfirmed-kill ` +
    `quarantine${alsoReleased.length === 1 ? "" : "s"} (${alsoReleased.map((p) => `'${p}'`).join(", ")}) that ` +
    `had been folded into the same union — this already happened (a POST-HOC report, never a pre-action ` +
    `prompt), so confirm no process is still running under ${JSON.stringify(alsoReleased)} too.`;
}

/** Thin wrapper over {@link clearMergeQuarantine} for the project-resolved `/internal/merge-quarantine/clear`
 *  route (card c0be9bf9) — that route's own job ends at resolving projectId/repoKey down to a `repoPath`
 *  and calling this.
 *
 * A clear can run and lift NOTHING belonging to `repoPath`'s own entry: `repoPath` may be resolvable
 * (its own key addressed, unchanged) while what makes it read quarantined is a DIFFERENT repo's diverted
 * entry merely occupying that same key (PASS 1's degraded-divert; the 4th `activeMergeQuarantineFor`
 * tier). Plain `wasQuarantined:true` there would falsely imply success.
 *
 * @decision 883e29bc — judge by RE-RESOLVING repoPath fresh AFTER the clear, never by whether the
 * PRE-clear object still exists: a lifted blocker can unmask a different one; a stale pending remnant
 * of an already-lifted blocker can look like "still quarantined" when it is not.
 *
 * @decision 882d6cff (round 4) — ALSO surfaces `clearMergeQuarantine`'s own `latchKept`/
 * `referencingRepoPaths`; re-resolving `repoPath` afterward finds nothing (a diverted entry never
 * blocks via the degraded-key tier), so without this the caller sees a plain, uninformative success.
 */
export function clearMergeQuarantineReporting(repoPath: string): { wasQuarantined: boolean; reason?: string; liftedRepoPaths: string[]; releasedRepoPaths: string[]; releasedStillBlockedRepoPaths: ReleasedStillBlockedEntry[];provenanceUnknown?: true; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; stillBlockedCoOccupants: BlockedCoOccupant[] } {
  // @decision 2a169469 (round 2) — `after` uses the shared PURE helper; `before` DELIBERATELY KEEPS the
  // real, mutating `resolveQuarantineFor` — see the decision record's "before stays impure" section: its
  // lazy GRADUATION side effect is, here, load-bearing for the real clear that follows (confirmed via a
  // real regression, never reasoned about in the abstract). Both forms agree on the boolean either way.
  const before = resolveQuarantineFor(repoPath);
  const wasQuarantined = !!before;
  const clearResult = clearMergeQuarantine(repoPath);
  const after = stillBlockedEntryFor(repoPath);
  // @decision 182c01cc (round 2, item 3) — field consistency: every branch below carries
  // stillBlockedCoOccupants (empty when none), never omits it just because this branch has nothing NEW
  // to say about it.
  const stillBlocked = clearResult?.stillBlockedCoOccupants ?? [];
  // @decision 4b6c8d24 — forward the shared helper's own disclosure unconditionally, same field-
  // consistency rule `stillBlocked` above already follows — see the decision record.
  const liftedRepoPaths = clearResult?.liftedRepoPaths ?? [];
  // 97516691: the RELEASED set (tokens discarded) and which of those a different entry still blocks; a
  // result that carries neither (a refusal / reduce) released nothing beyond what it lifted.
  const releasedRepoPaths = clearResult?.releasedRepoPaths ?? liftedRepoPaths;
  const releasedStillBlockedRepoPaths = clearResult?.releasedStillBlockedRepoPaths ?? [];
  const provenanceUnknownFields = {
    ...(clearResult?.provenanceUnknown ? { provenanceUnknown: true as const } : {}),
    releasedRepoPaths, releasedStillBlockedRepoPaths,
  };
  if (after) {
    // @decision 3b1944b6 (Round 8, finding 2) — forward a preClear REFUSAL's own reason verbatim.
    // `stillQuarantined` alone double-composed the relocated clause (q4.mjs) — `refusedBeforeClear`
    // discriminates a refusal from the ordinary still-blocked case below, whose reason is pre-composed.
    if (clearResult?.refusedBeforeClear && clearResult.reason) {
      return { wasQuarantined: true, reason: clearResult.reason, liftedRepoPaths, ...provenanceUnknownFields, stillBlockedCoOccupants: stillBlocked };
    }
    // @decision 182c01cc (round 3, m4) — compose the relocated clause here too, consistent with
    // clearMergeQuarantineLatchFile's own still-quarantined branch — this used to drop it silently.
    return {
      wasQuarantined: true,
      reason: withUnlinkFailedClause(composeReasonWithRelocated([stillQuarantinedReason(after, repoPath), liveForeignBlockedOrderClause(clearResult?.referencingRepoPaths ?? [], new Map(clearResult?.contentKeptBlockedBy?.map((e) => [e.repoPath, e.blockedBy])))].filter((s) => s !== "").join(" "), splitCoOccupants(stillBlocked, clearResult?.referencingRepoPaths).relocated), clearResult?.unlinkFailedFiles ?? []),
      ...(clearResult?.referencingRepoPaths?.length ? { referencingRepoPaths: clearResult.referencingRepoPaths } : {}),
      ...(clearResult?.contentKeptBlockedBy?.length ? { contentKeptBlockedBy: clearResult.contentKeptBlockedBy } : {}),
      liftedRepoPaths, ...provenanceUnknownFields,
      stillBlockedCoOccupants: stillBlocked,
    };
  }
  if (clearResult && "latchKept" in clearResult && clearResult.latchKept) {
    return {
      wasQuarantined, latchKept: true, referencingRepoPaths: clearResult.referencingRepoPaths,
      liftedRepoPaths, ...provenanceUnknownFields,
      // @decision 0a783fb2 — forward the content-parsed keep too; it can be the
      // ONLY reason `latchKept` fired here (no true referencer at all).
      ...("contentKeptRepoPaths" in clearResult && clearResult.contentKeptRepoPaths ? { contentKeptRepoPaths: clearResult.contentKeptRepoPaths } : {}),
      ...("contentKeptBlockedBy" in clearResult && clearResult.contentKeptBlockedBy ? { contentKeptBlockedBy: clearResult.contentKeptBlockedBy } : {}),
      stillBlockedCoOccupants: stillBlocked,
      // @decision 182c01cc (round 2) — `clearResult.reason` is undefined for the resolvable/key-addressed
      // path (clearMergeQuarantineByKey has no reason field of its own) — compose ONLY the relocated
      // clause in that case, never drop it just because there was no base reason to append it to.
      //
      // @decision 182c01cc (round 3, m3) — compose fresh ONLY when `clearResult.reason` is absent; when
      // it's already set (the ByRecordedPath/unresolvable dispatch), it ALREADY carries this exact
      // clause — composing again duplicated the text. Idempotent: compose at most once, ever.
      //
      // @decision 182c01cc (round 5, nit) — the base is a REAL reason, never `undefined`: a pure kept-only
      // ByKey result (no relocated co-occupant to compose a clause from either) used to return NO reason
      // text at all, unlike clearMergeQuarantineByRecordedPath's own equivalent branch.
      //
      // @decision 0a783fb2 (Code Review 47289f8d) — `keptOnlyReasonFor` assumes a TRUE
      // referencer and reads as a garbled "0 other claimant(s) … ()" when there is none — pick the base
      // reason by WHICH kind of keep actually fired, never `keptOnlyReasonFor` unconditionally.
      reason: clearResult.reason !== undefined
        ? clearResult.reason
        : withUnlinkFailedClause(composeReasonWithRelocated(
            (clearResult.referencingRepoPaths?.length ?? 0) > 0
              ? [keptReasonForRefs(clearResult.referencingRepoPaths ?? [], sharedCorruptPendingRefsAmong(clearResult.referencingRepoPaths ?? []), pass2OrphanRefsAmong(clearResult.referencingRepoPaths ?? [])), liveForeignBlockedOrderClause(clearResult.referencingRepoPaths ?? [], new Map(clearResult.contentKeptBlockedBy?.map((e) => [e.repoPath, e.blockedBy])))].filter((s) => s !== "").join(" ")
              : (clearResult.contentKeptRepoPaths?.length ?? 0) > 0
                // @decision 25d0d45b (Round 5) — rebuild the repoPath-keyed Map `contentKeptOnlyReasonFor`
                // wants from the array-shaped `contentKeptBlockedBy` this result actually carries.
                ? contentKeptOnlyReasonFor(clearResult.contentKeptRepoPaths ?? [], new Map(clearResult.contentKeptBlockedBy?.map((e) => [e.repoPath, e.blockedBy])))
                : unattributedKeptReasonFor(),
            splitCoOccupants(stillBlocked, clearResult.referencingRepoPaths).relocated,
          ), clearResult.unlinkFailedFiles ?? []),
    };
  }
  if (stillBlocked.length > 0) {
    // @decision 882d6cff (Follow-up 7d767b90) — an upstream reason about a residue this clear REMOVED (no latchKept) must survive; recomputing here would call the blocked siblings "relocated".
    return { wasQuarantined, stillBlockedCoOccupants: stillBlocked, reason: clearResult?.latchKept !== true && clearResult?.reason !== undefined ? clearResult.reason : relocatedCoOccupantsReason(stillBlocked), liftedRepoPaths, ...provenanceUnknownFields };
  }
  return { wasQuarantined, stillBlockedCoOccupants: [], liftedRepoPaths, ...provenanceUnknownFields };
}

const QUARANTINE_LATCH_ID_PATTERN = /^[0-9a-f]{24}$/;

/**
 * Clear a quarantine latch by its bare FILE id (card c0be9bf9). `id` must be EXACTLY the 24-hex-character
 * form {@link quarantineLatchIdFor}/{@link quarantineLatchFileIdsFor} produce — validated BEFORE any
 * filesystem access, so a malformed id can never reach a path join.
 *
 * @decision c0be9bf9 — resolve `id` to the matched entry's own Map KEY and delegate to
 * clearMergeQuarantineByKey — never to its `repoPath` via clearMergeQuarantineReporting/
 * clearMergeQuarantine (round 1, superseded in round 3 — see the decision record for why that drifts).
 *
 * Falls back to a reference-aware sweep of `<id>.json` (+ tmp residue) ONLY when no entry anywhere
 * matches `id` — a genuinely corrupt/unparsable latch with no repoPath to delegate to.
 *
 * @decision 9cabd143 — that fallback, and the pending-match branch's own belt-and-suspenders sweep,
 * route `<id>.json` through a check-1-AND-2 sweep when it is NOT a matched entry's own sourceFile
 * (be79f4d5), never a bare `fs.unlinkSync`. A kept file is reported via `latchKept`, never silent.
 *
 * @decision fd189d91 — the active and pending matches are both found BEFORE either is acted on; when
 * `id` matches an active entry AND a pending entry for a genuinely DIFFERENT repo, this refuses rather
 * than silently picking the active one. See the decision record for the repro.
 *
 * @decision 64283e06 — re-resolves the cleared entry's own identity after the clear; `liftedRepoPaths`
 * names only an identity actually freed, never one still blocked by its own independent (d4b25feb) record
 * — `stillQuarantined`/`reason` name that case instead of a silently-false success.
 */
export function clearMergeQuarantineLatchFile(id: string): { ok: true; wasQuarantined: boolean; liftedRepoPaths: string[]; releasedRepoPaths?: string[]; releasedStillBlockedRepoPaths?: ReleasedStillBlockedEntry[]; addressedRepoPaths?: string[]; stillQuarantined?: true; refusedBeforeClear?: true; reason?: string; latchKept?: true; referencingRepoPaths?: string[]; contentKeptRepoPaths?: string[]; contentKeptBlockedBy?: ContentKeptBlockedByEntry[]; stillBlockedCoOccupants: BlockedCoOccupant[] } | { ok: false; reason: string; code?: typeof PASS2_ORPHAN_CLEAR_BY_ID_REFUSED_CODE } {
  if (!QUARANTINE_LATCH_ID_PATTERN.test(id)) {
    return { ok: false, reason: `invalid latch id '${id}' — expected a 24-hex-character id (see GET /internal/merge-quarantine/list ${INTERNAL_ROUTE_CREDENTIAL_HINT}). If this names a corrupt latch file that matches no registered repo, it cannot be cleared by id: clear each repo that references it by its own repoPath instead (POST /internal/merge-quarantine/clear-by-path with {"repoPath": <repo>}), which deletes the file once none references it.` };
  }
  const resolvedDir = path.resolve(MERGE_QUARANTINE_DIR);
  const finalPath = path.resolve(resolvedDir, `${id}.json`);
  if (path.dirname(finalPath) !== resolvedDir || path.basename(finalPath) !== `${id}.json`) {
    return { ok: false, reason: "resolved path escaped the quarantine directory — refusing" };
  }
  let activeMatch: { key: string; entry: MergeQuarantineEntry } | undefined;
  for (const [key, matchedEntry] of activeQuarantines) {
    if (quarantineHashForKey(key) === id) { activeMatch = { key, entry: matchedEntry }; break; }
  }
  // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest BEFORE the ambiguity checks below ever read
  // `provenanceUnknown`/`contributorRepoPaths`, or a boot placeholder's own blank provenance can let an
  // ambiguous union's refusal never fire (CR 66fad7ed's B2).
  if (activeMatch) {
    const reconciled = reconcileClearedEntryIfPlaceholder(activeMatch.entry, quarantinePathForKey(activeMatch.key));
    if (reconciled !== activeMatch.entry) { replaceEntryEverywhere(activeQuarantines, activeMatch.entry, reconciled); activeMatch = { key: activeMatch.key, entry: reconciled }; }
  }
  // @decision 6237bef6 (round 2, item 1) — collect EVERY pending entry sharing this id, never just the
  // first found — see the decision record for the multi-pending-entries-per-id repro this closes.
  const matchedPending = pendingUnresolvedQuarantines.filter((p) => pendingLatchIdFor(p.sourceFile) === id);
  // @decision 656fdf39 (CR 66fad7ed round 2) — re-ingest EVERY matched pending entry too, same reason.
  for (const p of matchedPending) {
    const reconciled = reconcileClearedEntryIfPlaceholder(p.entry, path.join(MERGE_QUARANTINE_DIR, p.sourceFile));
    if (reconciled !== p.entry) { replaceEntryEverywhere(activeQuarantines, p.entry, reconciled); p.entry = reconciled; }
  }
  // @decision 8e8bc0be — the refusal DECISION is the one shared pure core, evaluated here on the live,
  // already-re-ingested state; every route-id builder asks the same core (see routeIdWouldBeRefused). The
  // blocks below only word the refusal the core returned, so text and action cannot disagree.
  const refusal = byIdClearRefusalFor({ activeMatch, matchedPending });
  if (activeMatch) {
    // @decision 9a55fb90 — a bare id cannot tell "clear the entry armed here" apart from "clear by the
    // id a DIFFERENT, currently-resolvable canonical owner's own refusal happened to name" — both
    // produce this SAME id and the SAME refusal text. FAIL CLOSED: refuse rather than guess.
    // @decision 82032b5c — widened to ALSO cover a RUNTIME union (contributorRepoPaths): canonicalSiblingsFor
    // alone never sees a sibling absorbed directly into this ACTIVE entry via enterMergeQuarantine's own
    // `existing` branch, which is exactly the 9a55fb90 "known residual" this card closes.
    if (refusal?.kind === "ambiguous-active") {
      const { ambiguousIdentities, ambiguousCount } = refusal;
      const namedIdentities = [...ambiguousIdentities.siblingRepoPaths, ...ambiguousIdentities.contributorRepoPaths];
      // @decision db0a9db0 — count only what this clause NAMES (`namedIdentities.length`, never
      // `ambiguousCount`, which now also counts `unknownProvenance`); see the decision record.
      const namedClause = namedIdentities.length > 0
        ? `${namedIdentities.length} other identit${namedIdentities.length === 1 ? "y" : "ies"} (${namedIdentities.map((p) => `'${p}'`).join(", ")}) ` +
          `also canonically collide with this exact key right now, or had their own raise folded into this union's token set at runtime`
        : "";
      const unknownClause = ambiguousIdentities.unknownProvenance
        ? "this union's own provenance is incomplete — it may fold together more than one repo's raise from before provenance tracking existed, and this daemon cannot rule that out"
        : "";
      const collisionClause = [namedClause, unknownClause].filter(Boolean).join("; and ");
      return {
        ok: false,
        reason: `latch id '${id}' is ambiguous: it is currently armed by '${activeMatch.entry.repoPath}', but ${collisionClause} — a bare id cannot tell which identity you mean to clear, and a refusal naming this id reads IDENTICALLY ` +
          // @decision 3be11be4 — name activeMatch.entry.repoPath only when its own clear-by-path route
          // still works (it genuinely owns this key); otherwise this card's new guard now refuses it.
          // @decision 6de79dc0 (CR round 3, MAJOR) — entry-level, never per-`activeMatch.key`: a human
          // addressing this SAME entry by a genuine contributor's own latch id must still see the clause.
          `whichever one you're actually trying to resolve. Nothing was cleared. ${remediationTextFor([activeMatch.entry.repoPath], ambiguousIdentities, !selfClearRefusesForStaleKeyContributors(activeMatch.entry), entryGenuinelyOwnsALiveArmedKeyOfItsOwn(activeMatch.entry), broadUnionTargetFor(activeMatch.entry.repoPath).accepts)}.`,
      };
    }
    if (refusal?.kind === "active-vs-different-pending") {
      const { differentRepoPending } = refusal;
      const candidates = [activeMatch.entry.repoPath, ...differentRepoPending.map((p) => p.entry.repoPath)];
      return {
        ok: false,
        reason: `latch id '${id}' matches BOTH an active quarantine ('${activeMatch.entry.repoPath}') AND ${differentRepoPending.length} ` +
          `pending entr${differentRepoPending.length === 1 ? "y" : "ies"} for a DIFFERENT repo (${differentRepoPending.map((p) => `'${p.entry.repoPath}'`).join(", ")}) — ` +
          `refusing to guess which one you meant. Clear by repoPath instead: POST /internal/merge-quarantine/clear-by-path with one of ${JSON.stringify(candidates)}.`,
      };
    }
    // @decision 3b1944b6 (Round 6, CR4 finding 2) — stamp a foreign fresh-key occupant reduced BEFORE
    // the clear below — same ordering/refusal rule as `/clear`'s own `preClearForeignKeyStamp` call.
    //
    // @decision 3b1944b6 (Round 8/CR7 item 2) — `activeMatch.entry` was found BY this exact identity, so
    // `identityHasOwnRecordAnywhere` always answers `true` here — computed via the named helper anyway,
    // never hardcoded, so this call site stays correct even if the matching logic above it ever changes.
    const preClearActive = preClearForeignKeyStamp(activeMatch.entry.repoPath, identityHasOwnRecordAnywhere(directPathIdentity(activeMatch.entry.repoPath)));
    if (!preClearActive.ok) {
      return { ok: true, wasQuarantined: true, reason: preClearActive.reason, liftedRepoPaths: [], stillQuarantined: true, refusedBeforeClear: true, stillBlockedCoOccupants: [] };
    }
    // @decision 656fdf39 (CR d1e02886 round 3) — `true`: this is one of the three identity-wide routes.
    // @decision 103405e0 — snapshot before the clear deletes anything; names only losers whose files are gone.
    const idLosersBefore = unionedUnresolvableLoserRecords(activeMatch.entry);
    const activeClearResult = clearMergeQuarantineByKey(activeMatch.key, activeMatch.entry.repoPath, undefined, true);
    // @decision 64283e06 (CR 3439677b, item 3) — surface clearMergeQuarantineByKey's OWN latchKept/
    // referencingRepoPaths too, the same way the pending branch below already does, instead of discarding
    // the return value.
    // @decision 182c01cc (round 2, M12) — the OLD fields gated stillBlockedCoOccupants on `latchKept`,
    // silently dropping a pure relocation — split first, carry it unconditionally.
    const activeStillBlocked = activeClearResult?.stillBlockedCoOccupants ?? [];
    const { relocated: activeRelocated } = splitCoOccupants(activeStillBlocked, activeClearResult?.referencingRepoPaths);
    // @decision 0a783fb2 — forward the content-parsed keep too; it can be the ONLY
    // reason `latchKept` fired here.
    const activeLatchKeptFields = activeClearResult && "latchKept" in activeClearResult && activeClearResult.latchKept
      ? {
          latchKept: true as const, referencingRepoPaths: activeClearResult.referencingRepoPaths,
          ...(activeClearResult.contentKeptRepoPaths ? { contentKeptRepoPaths: activeClearResult.contentKeptRepoPaths } : {}),
          ...(activeClearResult.contentKeptBlockedBy ? { contentKeptBlockedBy: activeClearResult.contentKeptBlockedBy } : {}),
        }
      : {};
    // @decision 2a169469 (round 2) — `stillBlockedEntryFor` (the ONE shared PURE helper) — never a bare
    // `ownIdentityEntryFor` (false-positive on a RESOLVABLE contributor) nor `resolveQuarantineFor`
    // itself (the mutation hazard).
    const after = stillBlockedEntryFor(activeMatch.entry.repoPath);
    if (after) {
      return {
        ok: true, wasQuarantined: true, liftedRepoPaths: [], stillQuarantined: true,
        // 97516691: the id's own entry was released but is still blocked — disclosed, never dropped.
        releasedRepoPaths: [activeMatch.entry.repoPath],
        // 6ac1894a: the id's own (addressed) entry is reported via `stillQuarantined`/`reason`, never here.
        releasedStillBlockedRepoPaths: [],
        addressedRepoPaths: [activeMatch.entry.repoPath],
        reason: withUnlinkFailedClause(composeReasonWithRelocated(stillQuarantinedReason(after, activeMatch.entry.repoPath), activeRelocated), activeClearResult?.unlinkFailedFiles ?? []),
        stillBlockedCoOccupants: activeStillBlocked, ...activeLatchKeptFields,
      };
    }
    // @decision 103405e0 — the same shared rule as the by-key site; survivors stay unnamed.
    const idLosersLifted = unionedLosersLifted(idLosersBefore);
    return {
      ok: true, wasQuarantined: true, liftedRepoPaths: [activeMatch.entry.repoPath, ...idLosersLifted],
      releasedRepoPaths: [activeMatch.entry.repoPath, ...idLosersLifted], releasedStillBlockedRepoPaths: [],
      // @decision 1872935d (CR round 2, MINOR) — the identity the id itself resolves to (activeMatch's
      // own key), never `liftedRepoPaths` itself — passing a field against itself made the disclosure dead.
      addressedRepoPaths: [activeMatch.entry.repoPath],
      stillBlockedCoOccupants: activeStillBlocked,
      // @decision b11056a9 — the generic unattributed sentence rides along whenever the unlink clause does
      // and nothing more specific was already said, so the clause can never stand in for another cause.
      ...((): { reason?: string } => {
        const base = activeRelocated.length > 0 ? relocatedCoOccupantsReason(activeRelocated) : (activeClearResult?.unattributed && (activeClearResult.unlinkFailedFiles?.length ?? 0) > 0 ? unattributedKeptReasonFor() : "");
        const reason = withUnlinkFailedClause(base, activeClearResult?.unlinkFailedFiles ?? []);
        return reason ? { reason } : {};
      })(),
      ...activeLatchKeptFields,
    };
  }
  if (matchedPending.length > 0) {
    // @decision 82032b5c (round 2 CR, Minor 5) — a PENDING entry can ALSO carry `contributorRepoPaths`
    // (e.g. carried forward by `protectDegradedOccupantBeforeDelete`) — fail closed here too, on the SAME
    // basis the active-match branch above already does (9a55fb90: text and action must never disagree).
    // (the decision itself — contributors / `provenanceUnknown` incl. the 883e29bc twin's shared-by-reference
    // marks — now lives in {@link byIdClearRefusalFor}; this block only words it.)
    if (refusal?.kind === "pending-contributor-or-unknown") {
      const { pendingContributors, pendingUnknownProvenance } = refusal;
      const matchedRepoPaths = [...new Set(matchedPending.map((p) => p.entry.repoPath))];
      // @decision db0a9db0 (Follow-up 150aed7b) — union EVERY flagged pending entry's own keys, never
      // just the first match's scalar; routinely `[]` for a protect-copy whitelist (strips both fields).
      const unknownKeyPaths = pendingUnknownProvenance
        ? [...new Set(matchedPending.filter((p) => p.entry.provenanceUnknown).flatMap((p) => unknownProvenanceKeyPathsFor(p.entry)))]
        : [];
      // @decision db0a9db0 — each clause is a full standalone "whose own ..." clause so joining them never
      // produces the broken "token set carries this entry's own provenance is incomplete" sentence a bare
      // noun-phrase splice did in round 1.
      const namedClause = pendingContributors.length > 0
        ? `whose own token set carries ${pendingContributors.length} other identit${pendingContributors.length === 1 ? "y" : "ies"} (${pendingContributors.map((p) => `'${p}'`).join(", ")}) folded in at runtime`
        : "";
      const unknownClause = pendingUnknownProvenance
        ? "whose own provenance is incomplete — it may fold together more than one repo's raise from before provenance tracking existed"
        : "";
      const collisionClause = [namedClause, unknownClause].filter(Boolean).join(", and ");
      // @decision 9497bb7e (CR round 4) — computed via `broadUnionTargetFor`, never hardcoded, so every
      // text site shares the SAME selector; it genuinely evaluates to `accepts:false` here since this
      // branch only reaches when no `activeMatch` exists (see the function's own absence-of-entry case).
      const pendingCanUseBroadUnion = matchedRepoPaths.every((p) => broadUnionTargetFor(p).accepts);
      return {
        ok: false,
        reason: `latch id '${id}' matches a PENDING entry ${collisionClause} — a bare id cannot tell which identity you mean to clear. Nothing was cleared. ` +
          `${remediationTextFor(matchedRepoPaths, { siblingRepoPaths: [], contributorRepoPaths: pendingContributors, unknownProvenance: pendingUnknownProvenance, unknownProvenanceKeyPaths: unknownKeyPaths }, true, "not-owned", pendingCanUseBroadUnion)}.`,
      };
    }
    // @decision 3b1944b6 (Round 6, CR4 finding 2) — stamp a foreign fresh-key occupant reduced for EVERY
    // matched pending identity BEFORE dropping any of them below — same ordering/refusal rule as the
    // active-match branch above.
    //
    // @decision 3b1944b6 (Round 8/CR7 item 2) — `p.entry` was found BY this exact identity's own pending
    // match (same reasoning as the active branch above) — pass `true` directly, no need for the generic
    // helper's own recompute.
    for (const p of matchedPending) {
      const preClearPending = preClearForeignKeyStamp(p.entry.repoPath, true);
      if (!preClearPending.ok) {
        return { ok: true, wasQuarantined: true, reason: preClearPending.reason, liftedRepoPaths: [], stillQuarantined: true, refusedBeforeClear: true, stillBlockedCoOccupants: [] };
      }
    }
    // A pending entry isn't armed into activeQuarantines under any key — drop ONLY these exact pending
    // entries and their own sourceFiles directly, never a recomputed-key delegation (which could drift
    // onto an unrelated repo's entry the same way the active-entry path used to — round 3).
    pendingUnresolvedQuarantines = pendingUnresolvedQuarantines.filter((p) => !matchedPending.includes(p));
    const orphanFilesToSweep = new Set<string>();
    const keptRepoPaths = new Set<string>();
    // @decision 182c01cc (round 4, CR3 finding 4) — a proper `{repoPath, sourceFile}` per kept occupant,
    // never just its repoPath, so `stillBlockedCoOccupants` can name a real `{id}` route — see the
    // decision record's "Round 4" section for why this branch used to hard-code `[]`.
    const keptCoOccupants = new Map<string, BlockedCoOccupant>();
    // @decision 0a783fb2 — a content-parsed keep (no live entry) never joins
    // `keptCoOccupants`/`stillBlockedCoOccupants`; `anyKeptUnattributed` closes the gap this branch had —
    // none of ownSweep/finalSweep/tmpSweep tracked a kept-but-unattributed result before this card.
    const keptContentRepoPaths = new Set<string>();
    // @decision 25d0d45b (Round 4) — a disclosure for a content-kept repoPath genuinely refused right
    // now by a DIFFERENT identity's own entry — never a working route for the content-kept repoPath.
    const keptContentBlockedBy = new Map<string, ContentKeptBlockedBy>();
    let anyKeptUnattributed = false;
    // @decision b11056a9 — basenames whose unlink really failed in THIS call (see liveUnlinkFailedNames).
    const unlinkFailedFileNames = new Set<string>();
    // @decision d2592cd5 (Follow-up) — this branch's own write-success signal for the durable tombstone
    // below, mirroring clearMergeQuarantineByKey's own anyWriteFailed-combined gate.
    let pendingAnyKept = false;
    // @decision sha:e5cb5b80 (round 4) — candidates + touched basenames for the ONE tombstone call below,
    // made after every mutation in this block is already applied — see `tombstoneIfNotSurviving`'s doc.
    const pendingCandidateTokens: string[] = [];
    // @decision 0a783fb2 (Code Review 47289f8d) — every identity THIS call is already
    // clearing (882d6cff's multi-claimant shape can span several) — excluded from the orphan-sweep's own
    // true-referencer check below, same reason as ByKey/ByRecordedPath's own single-identity exclusion.
    const matchedIdentities = new Set(matchedPending.map((p) => directPathIdentity(p.entry.repoPath)));
    // @decision 8bc779f0 (round 3) — `matchedPending` can span SEVERAL distinct identities; tombstone
    // each one's OWN tokens under ITS OWN clearingIdentity, never the flat set under one arbitrary identity.
    //
    // @decision 0d3b64c6 (round 2, S1) — each bucket also carries every distinct RAW `repoPath` spelling
    // feeding it (`rawRepoPaths`) — `literalRepoPathKey`, unlike `directPathIdentity`, is NOT spelling-
    // insensitive, so a shared bucket key can still need several distinct literal attributions.
    const byIdentityForTombstone = new Map<string, { tokens: string[]; basenames: string[]; rawRepoPaths: Set<string> }>();
    // @decision 9cabd143 (round 2, item 1) — each pending entry's own sourceFile is OWNED by the entry
    // being cleared, never gated on check (1) — see sweepOwnLatchFileUnlessOwnedElsewhere's own doc.
    for (const pending of matchedPending) {
      pendingCandidateTokens.push(...pending.entry.tokens);
      const pendingIdentity = directPathIdentity(pending.entry.repoPath);
      const bucket = byIdentityForTombstone.get(pendingIdentity);
      if (bucket) { bucket.tokens.push(...pending.entry.tokens); bucket.basenames.push(pending.sourceFile); bucket.rawRepoPaths.add(pending.entry.repoPath); }
      else byIdentityForTombstone.set(pendingIdentity, { tokens: [...pending.entry.tokens], basenames: [pending.sourceFile], rawRepoPaths: new Set([pending.entry.repoPath]) });
      for (const f of pending.entry.orphanLatchFiles ?? []) orphanFilesToSweep.add(f);
      // @decision 656fdf39 (CR 66fad7ed round 2) — `pending.entry` was already re-ingested at the top of
      // this function when still placeholder-shaped, so `.tokens` here is the real, reconciled set.
      const ownSwept = sweepOwnLatchFileUnlessOwnedElsewhere(pending.sourceFile, pending.entry.tokens);
      if (ownSwept.unlinkFailedFile) unlinkFailedFileNames.add(ownSwept.unlinkFailedFile);
      const ownFolded = foldOrphanSweepResult(ownSwept, pending.sourceFile, new Map());
      for (const rp of ownFolded.referencingRepoPaths) { keptRepoPaths.add(rp); keptCoOccupants.set(rp, blockedCoOccupant(rp, pending.sourceFile)); }
      if (ownFolded.unattributed) anyKeptUnattributed = true;
      // @decision d2592cd5 (Follow-up) — this entry's own sourceFile sweep kept something too.
      if (ownFolded.referencingRepoPaths.length > 0 || ownFolded.unattributed) pendingAnyKept = true;
    }
    // @decision f2cc5f18 — `pendingCandidateTokens` already holds every matched
    // pending entry's own tokens, captured as each is processed above, before `tombstoneIfNotSurviving`.
    //
    // Belt-and-suspenders: `${id}.json` is check-2-only (9cabd143 unchanged) ONLY when it's actually one
    // of the entries matched/removed above; otherwise it may be a DIFFERENT surviving entry's own orphan
    // reference sharing this hash prefix — in case something under this exact id sits on disk but was
    // never captured as an in-memory pending entry (e.g. a sibling tmp this process never parsed).
    //
    // @decision 9f387d7e — when it's a mere orphan reference (not itself a matched pending's own
    // sourceFile), fold it into the SAME union-and-arm-once batch as every other orphan ref collected
    // above: a sibling orphan sharing ITS identity must union with it, never arm independently via a
    // separate call. See `sweepOrphanLatchFilesUnioned`'s own doc.
    const matchedSourceFileEntry = matchedPending.find((p) => p.sourceFile === `${id}.json`);
    const idJsonIsMatchedSourceFile = matchedSourceFileEntry !== undefined;
    if (!idJsonIsMatchedSourceFile) orphanFilesToSweep.add(`${id}.json`);
    // @decision 0a783fb2 — this sweep's own result used to be discarded entirely —
    // fold it through the shared helper, same as every other orphan-sweep call site.
    const orphanSweepResult = sweepOrphanLatchFilesUnioned(orphanFilesToSweep, pendingCandidateTokens, matchedIdentities);
    // @decision 182c01cc (round 5, MAJOR) — `blockedCoOccupantForReferencer`, never the bare
    // `blockedCoOccupant`: a repoPath here can be a mere `orphanLatchFiles` cross-reference to
    // `${id}.json` too, for which that id is a fixed point, not a working route. See that function's own doc.
    for (const { repoPath, sourceFile } of orphanSweepResult.referencingRepoPaths) { keptRepoPaths.add(repoPath); keptCoOccupants.set(repoPath, blockedCoOccupantForReferencer(repoPath, sourceFile)); }
    for (const { repoPath, blockedBy } of orphanSweepResult.contentKept) {
      keptContentRepoPaths.add(repoPath);
      if (blockedBy) keptContentBlockedBy.set(repoPath, blockedBy);
    }
    if (orphanSweepResult.anyUnattributed) anyKeptUnattributed = true;
    for (const n of orphanSweepResult.unlinkFailedFiles) unlinkFailedFileNames.add(n);
    // @decision d2592cd5 (Follow-up) — the orphan sweep ALSO kept/content-kept something.
    if (orphanSweepResult.referencingRepoPaths.length > 0 || orphanSweepResult.contentKept.length > 0 || orphanSweepResult.anyUnattributed) pendingAnyKept = true;
    // @decision 9f387d7e — `${id}.json` IS itself one of the matched pending entries' own sourceFile:
    // excluded from the union above (never a mere orphan reference) and instead swept directly via the
    // SAME own-latch path every matched pending entry's own sourceFile already went through above.
    if (idJsonIsMatchedSourceFile) {
      // @decision 656fdf39 (CR 66fad7ed round 2) — the matched entry's OWN (already-reconciled) tokens.
      const finalSwept = sweepOwnLatchFileUnlessOwnedElsewhere(`${id}.json`, matchedSourceFileEntry.entry.tokens);
      if (finalSwept.unlinkFailedFile) unlinkFailedFileNames.add(finalSwept.unlinkFailedFile);
      const finalFolded = foldOrphanSweepResult(finalSwept, `${id}.json`, new Map());
      for (const rp of finalFolded.referencingRepoPaths) { keptRepoPaths.add(rp); keptCoOccupants.set(rp, blockedCoOccupantForReferencer(rp, `${id}.json`)); }
      if (finalFolded.unattributed) anyKeptUnattributed = true;
      // @decision d2592cd5 (Follow-up) — same signal, for this matched-source-file sweep.
      if (finalFolded.referencingRepoPaths.length > 0 || finalFolded.unattributed) pendingAnyKept = true;
    }
    // @decision 0d3b64c6 (round 2, S1) — call once PER raw spelling in the bucket (never the normalized
    // `bucketIdentity` alone), so every distinct literal form actually seen gets its own attribution.
    for (const [bucketIdentity, bucket] of byIdentityForTombstone) {
      for (const raw of bucket.rawRepoPaths) tombstoneIfNotSurviving(bucket.tokens, raw, bucket.basenames);
      // @decision d2592cd5 (Follow-up, AE scenario) — gated on this branch's own write-success signal AND
      // a fresh disk re-verification, PER IDENTITY — see identityHasAnyPhysicalRecordOnDisk's own doc.
      tombstoneDurablyIfConfirmed(!pendingAnyKept && !identityHasAnyPhysicalRecordOnDisk(bucketIdentity), bucket.tokens, [...bucket.rawRepoPaths]);
    }
    // @decision be79f4d5 — ownership-checked (never the unconditional sibling): a DIFFERENT, surviving
    // pending/active entry can own a `.tmp-<pid>` residue sharing THIS exact hash prefix (e.g. its own
    // stale graduation source) even though no entry actually matched/removed above claims it.
    //
    // @decision 21ec39e5 — `content-checked`, `pendingCandidateTokens` as `candidateTokens`, same as the
    // sibling `.json` sweep above.
    // @decision 25d0d45b — `matchedIdentities` (same set already excluded from the `.json` sweep two
    // lines above): every matched pending entry was ALREADY removed, above, before this runs.
    // @decision cdcd55c2 — mirrors `findPendingIndicesFor`'s key tiers 3 and 4 exactly: a resolvable entry
    // blocks its canonical key, and so does an unresolvable one with informative keys (its degraded
    // walked-up key) — never its resolvedKey(s), which no pending tier consults.
    // @decision 7aa9c406 — the computation lives in `freedKeysForClearedPendingEntries`, shared by every pending-tier clear.
    const freedKeys = freedKeysForClearedPendingEntries(matchedPending.map((p) => p.entry));
    const tmpSweep = sweepTmpResidueForHashIfUnreferenced(id, pendingCandidateTokens, undefined, false, [], matchedIdentities, freedKeys);
    // @decision 0a783fb2 (Code Review 47289f8d) — deliberately INLINE, never through
    // `foldOrphanSweepResult`: its multi-entry shape doesn't fit that helper's one-sourceFile-per-call form.
    if (tmpSweep.referencingRepoPaths.length > 0) for (const ke of tmpSweep.keptEntries) { keptRepoPaths.add(ke.repoPath); keptCoOccupants.set(ke.repoPath, blockedCoOccupantForReferencer(ke.repoPath, ke.sourceFile)); }
    // @decision 21ec39e5 — a content-parsed keep never joins `referencingRepoPaths`/`stillBlockedCoOccupants`
    // (no live entry backs it to clear by id) — only `keptContentRepoPaths`, mirroring the `.json` sweep.
    for (const ke of tmpSweep.contentKeptEntries) { keptContentRepoPaths.add(ke.repoPath); if (ke.blockedBy) keptContentBlockedBy.set(ke.repoPath, ke.blockedBy); }
    if (tmpSweep.anyUnattributed) anyKeptUnattributed = true;
    for (const n of tmpSweep.unlinkFailedFiles) unlinkFailedFileNames.add(n);
    // @decision 64283e06 — mirrors the active-match branch's truthful-liftedRepoPaths rule:
    // `matchedPending` can span MULTIPLE DISTINCT identities (882d6cff's multi-claimant shape) — re-resolve
    // EACH one; a repoPath still quarantined elsewhere is left OUT, never assumed fully freed.
    const matchedRepoPaths = [...new Set(matchedPending.map((p) => p.entry.repoPath))];
    const liftedRepoPaths: string[] = [];
    const releasedStillBlockedRepoPaths: ReleasedStillBlockedEntry[] = [];
    const stillBlockedReasons: string[] = [];
    // @decision 2a169469 (round 2) — `stillBlockedEntryFor`, same helper the active-match branch uses.
    for (const repoPath of matchedRepoPaths) {
      const after = stillBlockedEntryFor(repoPath);
      if (after) {
        stillBlockedReasons.push(stillQuarantinedReason(after, repoPath));
        const stillBlockedEntry = releasedStillBlockedEntryFor(repoPath, after.repoPath, matchedRepoPaths.slice(0, 1));
        if (stillBlockedEntry) releasedStillBlockedRepoPaths.push(stillBlockedEntry);
      } else liftedRepoPaths.push(repoPath);
    }
    // @decision 1872935d (CR round 2, MINOR) — `matchedRepoPaths[0]` as the one reference identity "the
    // id resolves to" (never the full set — that would be self-referential, the dead-field bug this
    // closes). See the decision record's "Round 2" section for why there is no better single value.
    //
    // @decision 182c01cc (round 2/4) — this branch's own sweep mechanisms never relocate a foreign
    // occupant to a new latch — there is no relocated-co-occupant mechanism reachable here — but a kept
    // one is real (round 4 fix: `keptCoOccupants`, never a hard-coded `[]`).
    const [firstMatchedRepoPath] = matchedRepoPaths;
    return {
      ok: true, wasQuarantined: true, liftedRepoPaths,
      releasedRepoPaths: matchedRepoPaths, releasedStillBlockedRepoPaths,
      ...(firstMatchedRepoPath !== undefined ? { addressedRepoPaths: [firstMatchedRepoPath] } : {}),
      stillBlockedCoOccupants: [...keptCoOccupants.values()],
      ...(stillBlockedReasons.length > 0 ? { stillQuarantined: true, reason: withUnlinkFailedClause(stillBlockedReasons.join(" "), unlinkFailedFileNames) } : {}),
      // @decision b11056a9 — no still-blocked reason to extend: the generic unattributed sentence rides along
      // with the unlink clause, so the clause can never stand in for another cause.
      ...(stillBlockedReasons.length === 0 ? ((): { reason?: string } => {
        const reason = withUnlinkFailedClause(anyKeptUnattributed && liveUnlinkFailedNames(unlinkFailedFileNames).length > 0 ? unattributedKeptReasonFor() : "", unlinkFailedFileNames);
        return reason ? { reason } : {};
      })() : {}),
      ...(keptRepoPaths.size > 0 || anyKeptUnattributed || keptContentRepoPaths.size > 0 ? { latchKept: true as const } : {}),
      ...(keptRepoPaths.size > 0 || anyKeptUnattributed ? { referencingRepoPaths: [...keptRepoPaths] } : {}),
      // @decision 0a783fb2 — a content-parsed keep names no live entry, so it never
      // joins `stillBlockedCoOccupants` above — only this field.
      ...(keptContentRepoPaths.size > 0 ? { contentKeptRepoPaths: [...keptContentRepoPaths] } : {}),
      ...(keptContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(keptContentBlockedBy) } : {}),
    };
  }
  // No entry matches `id`. If `<id>.json` is a PASS-2 orphan still referenced by registered repos' entries, refuse.
  const orphanRefusal = pass2OrphanClearByIdRefusalFor(id);
  if (orphanRefusal) return orphanRefusal;
  // No in-memory entry anywhere matches this id — a truly corrupt/unparsable latch (or its own tmp
  // residue) with no repoPath to delegate to. Routed through the shared helper (card 9cabd143 — see this
  // function's own doc), never a bare unlink: `<id>.json` can still be a SURVIVING entry's own reference
  // or physical latch even when nothing in-memory matches `id` itself.
  // @decision f2cc5f18 — no in-memory entry matches `id` at all, so nothing is
  // being lifted here: `[]` is correct, never a guess — a real foreign token found on disk is kept.
  //
  // @decision 0a783fb2 — a content-parsed repoPath now reports via
  // `contentKeptRepoPaths`, never folded into `referencingRepoPaths` alongside a true referencer.
  const ownContentKept = new Map<string, string>();
  // @decision 25d0d45b (Round 4) — a disclosure for a content-kept repoPath genuinely refused right now
  // by a DIFFERENT identity's own entry — never a working route for the content-kept repoPath.
  const ownContentBlockedBy = new Map<string, ContentKeptBlockedBy>();
  // @decision 9f387d7e — routed through the shared helper with a single-element file list, for
  // uniformity with every other orphan-sweep call site (no union need: there is only ever one file here).
  const ownSweepResult = sweepOrphanLatchFilesUnioned([`${id}.json`], []);
  // @decision be79f4d5 — the tmp-residue twin of the `.json` sweep just above: ownership-checked, never
  // an unconditional-by-hash delete. `content-checked`, `[]` as `candidateTokens` (same as the sibling
  // `.json` sweep above) — nothing is being lifted here, so nothing is already accounted for.
  const tmpSweep = sweepTmpResidueForHashIfUnreferenced(id, [], undefined, false, []);
  const keptRepoPaths = new Set<string>([...ownSweepResult.referencingRepoPaths.map((r) => r.repoPath), ...tmpSweep.referencingRepoPaths]);
  // @decision 182c01cc (round 4, CR3 finding 4) — a real `BlockedCoOccupant[]`, never a hard-coded `[]`
  // — see the decision record's "Round 4" section.
  const keptCoOccupants = new Map<string, BlockedCoOccupant>();
  // @decision 182c01cc (round 5, MAJOR) — same fix as the active-match branch above: `${id}.json`'s own id
  // is not a working route for a mere `orphanLatchFiles` cross-referencer — see blockedCoOccupantForReferencer's own doc.
  for (const { repoPath, sourceFile } of ownSweepResult.referencingRepoPaths) keptCoOccupants.set(repoPath, blockedCoOccupantForReferencer(repoPath, sourceFile));
  for (const ke of tmpSweep.keptEntries) keptCoOccupants.set(ke.repoPath, blockedCoOccupantForReferencer(ke.repoPath, ke.sourceFile));
  // @decision 21ec39e5 — a content-parsed tmp keep never joins `keptCoOccupants` (no live entry backs it)
  // — fold it into the SAME `ownContentKept` map the `.json` sweep above already feeds.
  for (const { repoPath, sourceFile, blockedBy } of ownSweepResult.contentKept) { ownContentKept.set(repoPath, sourceFile); if (blockedBy) ownContentBlockedBy.set(repoPath, blockedBy); }
  for (const ke of tmpSweep.contentKeptEntries) { ownContentKept.set(ke.repoPath, ke.sourceFile); if (ke.blockedBy) ownContentBlockedBy.set(ke.repoPath, ke.blockedBy); }
  // @decision f2cc5f18 — a KEPT sweep with no attributable repoPath must still
  // surface as `latchKept`, mirroring `clearMergeQuarantineByKey`'s own `anyKeptUnattributed`.
  const anyKeptUnattributed = ownSweepResult.anyUnattributed || tmpSweep.anyUnattributed;
  // @decision b11056a9 — the raw fallback has no base reason, so a failed unlink's clause (still-present
  // basenames only) is the whole reason; the generic unattributed sentence rides along when that keep fired.
  const rawUnlinkFailed = liveUnlinkFailedNames([...ownSweepResult.unlinkFailedFiles, ...tmpSweep.unlinkFailedFiles]);
  const rawReason = withUnlinkFailedClause(anyKeptUnattributed && rawUnlinkFailed.length > 0 ? unattributedKeptReasonFor() : "", rawUnlinkFailed);
  // @decision 182c01cc (round 2/4) — this raw fallback's own sweeps never relocate anything, but a kept
  // one is real (round 4 fix).
  return {
    ...(rawReason ? { reason: rawReason } : {}),
    ok: true, wasQuarantined: false, liftedRepoPaths: [], releasedRepoPaths: [], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [...keptCoOccupants.values()],
    ...(keptRepoPaths.size > 0 || anyKeptUnattributed || ownContentKept.size > 0 ? { latchKept: true as const } : {}),
    ...(keptRepoPaths.size > 0 || anyKeptUnattributed ? { referencingRepoPaths: [...keptRepoPaths] } : {}),
    ...(ownContentKept.size > 0 ? { contentKeptRepoPaths: [...ownContentKept.keys()] } : {}),
    ...(ownContentBlockedBy.size > 0 ? { contentKeptBlockedBy: contentKeptBlockedByEntries(ownContentBlockedBy) } : {}),
  };
}

/**
 * Split `entries` (the shape {@link listActiveMergeQuarantines} / {@link reenterMergeQuarantinesAtBoot}
 * return) by whether each one's repo is a member of `registeredRepoPaths` — i.e. whether any currently-
 * configured project (including an archived one — see the caller's own doc for why that matters) still
 * names this exact repo. Shared by the boot-time summary (card c0be9bf9, collapsing a wall of per-latch
 * warnings for repos that were never registered, or no longer are, into one line) AND the read-only list
 * route's own `registered` flag — the two must use the IDENTICAL criterion, or a human reading the list
 * sees a different answer than what the boot log just told them.
 *
 * Registration is checked by CANONICAL KEY, never a raw string match — a registered repoPath and a
 * quarantine entry's own `repoPath` can be different spellings of the same physical repo (case, trailing
 * slash), and `canonicalRepoLockKey` is the one place this module already trusts for that comparison.
 *
 * @decision abccee85 (round 6) — a PENDING entry (its own path unresolvable) is matched via
 * {@link directPathIdentity} instead, never `canonicalRepoLockKey` — its path can walk UP to an ENCLOSING
 * registered repo's key and get misreported as `registered:true` under that unrelated repo's identity.
 */
export function partitionQuarantinesByRegistration(
  entries: MergeQuarantineEntry[],
  registeredRepoPaths: string[],
): { registered: MergeQuarantineEntry[]; orphaned: MergeQuarantineEntry[] } {
  const registeredKeys = new Set(registeredRepoPaths.map(canonicalRepoLockKey));
  const registeredIdentities = new Set(registeredRepoPaths.map(directPathIdentity));
  const pendingEntries = new Set(pendingUnresolvedQuarantines.map((p) => p.entry));
  const registered: MergeQuarantineEntry[] = [];
  const orphaned: MergeQuarantineEntry[] = [];
  for (const entry of entries) {
    const matches = pendingEntries.has(entry)
      ? registeredIdentities.has(directPathIdentity(entry.repoPath))
      : registeredKeys.has(canonicalRepoLockKey(entry.repoPath));
    (matches ? registered : orphaned).push(entry);
  }
  return { registered, orphaned };
}

/**
 * THE one shared refusal check every canonical-mutating entry point on the merge/batch path calls — never
 * re-derive this by hand at a call site. Read-only; raising/clearing a quarantine is always a SEPARATE,
 * explicit call (this never mutates state itself).
 *
 * @decision abccee85 (round 6) — name the BLOCKING entry's own `repoPath`/latch id and point at
 * `/clear-by-path`, never bare `/clear` — see the decision record for why the blocking repo can differ
 * from the one asked about, and why `/clear` alone can be a dead end.
 *
 * @decision 883e29bc (round 2, finding 1) — resolve via {@link resolveQuarantineFor}, never a bare
 * `activeMergeQuarantineFor`: when repoPath is unresolvable and has its OWN recorded (diverted) entry,
 * name THAT one — never an unrelated repo's entry that merely occupies the same walked-up key.
 */
/** Credential clause for human-facing text that points at a `/internal/merge-quarantine/*` route: every
 *  `/internal/*` route requires the loopback secret (card a31b18fa). */
export const INTERNAL_ROUTE_CREDENTIAL_HINT = "(every /internal route needs the header `Authorization: Bearer <contents of <LOOM_HOME>/gateway-loopback.key>`; a human runs this)";

export function assertRepoNotQuarantined(repoPath: string): { ok: true } | { ok: false; reason: string } {
  const q = resolveQuarantineFor(repoPath);
  if (!q) return { ok: true };
  const latchId = quarantineLatchFileIdsFor(q)[0];
  // @decision 9a55fb90 — a collision at this key makes the bare-id clear option ambiguous; name only
  // the repoPath route (which discriminates correctly) rather than a shortcut that reads equally valid.
  const ambiguousIdentities = ambiguousIdentitiesForLatchId(q, latchId);
  const ambiguousCount = totalAmbiguousCount(ambiguousIdentities);
  // @decision 82032b5c (round 4) — the project-resolved `/clear` route is named ONLY in the ORDINARY
  // (non-ambiguous) branch below, never alongside `remediationTextFor`'s own output — see that
  // function's own doc for why naming it in the ambiguous case too would reopen a text/action mismatch.
  const clearGuidance = ambiguousCount > 0
    ? (() => {
      const namedIdentities = [...ambiguousIdentities.siblingRepoPaths, ...ambiguousIdentities.contributorRepoPaths];
      // @decision db0a9db0 — same namedIdentities.length-not-ambiguousCount fix as clearMergeQuarantineLatchFile's
      // own active-match branch; see the decision record.
      const namedClause = namedIdentities.length > 0
        ? `${namedIdentities.length} other identit${namedIdentities.length === 1 ? "y" : "ies"} — ${namedIdentities.map((p) => `'${p}'`).join(", ")} — also canonically collide with this exact key, or had their own raise folded into this union at runtime`
        : "";
      const unknownClause = ambiguousIdentities.unknownProvenance
        ? "this union's own provenance is incomplete — it may fold together more than one repo's raise from before provenance tracking existed, and this daemon cannot rule that out"
        : "";
      const collisionClause = [namedClause, unknownClause].filter(Boolean).join("; and ");
      // @decision 3be11be4 (Round 3) — ownPathViable is false only when the predicate's own FROZEN-identity
      // check fires; its own defaults (no live-armed key, no contributors) already read as viable.
      const ownPathViable = !selfClearRefusesForStaleKeyContributors(q);
      // @decision 6de79dc0 (CR round 3, MAJOR) — entry-level, never per-`latchId`-resolved-key: which key
      // `quarantineLatchFileIdsFor(q)[0]` happens to pick (armedKeys order) must never change this fact.
      const ownKeyOwnership = entryGenuinelyOwnsALiveArmedKeyOfItsOwn(q);
      return `a human clears it: this latch id is ambiguous right now (${collisionClause}), so ${remediationTextFor([q.repoPath], ambiguousIdentities, ownPathViable, ownKeyOwnership, broadUnionTargetFor(q.repoPath).accepts)}`;
    })()
    // @decision 8e8bc0be — `{id}` only when the by-id clear would follow it (the shared core).
    // @decision 613e4592 — `{id}` is an OFFER only when it releases exactly `q`'s identity (the shared guard).
    : `a human clears it: POST /internal/merge-quarantine/clear-by-path with ${JSON.stringify({ repoPath: q.repoPath })}${followableIdFor(q.repoPath, latchId) === undefined ? "" : ` or ${JSON.stringify({ id: latchId })}`} ` +
      `(the project-resolved POST /internal/merge-quarantine/clear works only if a registered project's repo resolves to this entry)`;
  // Round 5 MAJOR (blocking) — q.reason is embedded verbatim below, and every real unconfirmed-kill raise
  // builds it via unconfirmedKillReason(), which unconditionally names the single-identity `/clear` route.
  // That's correct in the ORDINARY branch above (nothing ambiguous to get wrong), but wrong here: naming
  // `/clear` right next to remediationTextFor's own single-route text reopens the exact text/action
  // mismatch round 4 closed. Strip ONLY in the ambiguous branch — see stripUnconfirmedKillRouteClause's
  // own doc.
  const embeddedReason = ambiguousCount > 0 ? stripUnconfirmedKillRouteClause(q.reason) : q.reason;
  return {
    ok: false,
    reason: `canonical repo is QUARANTINED after an earlier operation's git process tree could not be confirmed dead ` +
      `(blocking repo '${q.repoPath}', latch id '${latchId}', branch '${q.branch}'${q.opId ? `, op ${q.opId}` : ""}, entered ${new Date(q.enteredAt).toISOString()}): ${embeddedReason} — ` +
      `refusing further canonical-repo mutations here until that kill is confirmed dead (auto-clears, same process only) ` +
      `or ${clearGuidance}.`,
  };
}

/** Quarantine EVERY repo in `registeredRepoPaths`, fail-closed, with one loud log line naming why — the
 *  round-6 BLOCKER 2 response to a boot-time latch this process cannot positively rule out as real (here:
 *  the latch DIRECTORY itself couldn't even be listed, so there is no per-orphan-file bookkeeping to do —
 *  see {@link reenterMergeQuarantinesAtBoot}'s own PASS 2 for the unmatched-corrupt-LATCH-FILE case, which
 *  tracks `orphanLatchFiles` instead of calling this). A human must inspect and clear each one that turns
 *  out to be fine: `POST /internal/merge-quarantine/clear`. */
function quarantineAllRegisteredFailClosed(registeredRepoPaths: string[], reason: string): MergeQuarantineEntry[] {
  // eslint-disable-next-line no-console
  console.error(`[merge-quarantine] ${reason} — QUARANTINING EVERY REGISTERED CANONICAL REPO (${registeredRepoPaths.length}) as a fail-closed precaution; a human must clear each one that turns out to be fine: POST /internal/merge-quarantine/clear`);
  const out: MergeQuarantineEntry[] = [];
  for (const repoPath of registeredRepoPaths) {
    const key = canonicalRepoLockKey(repoPath);
    // @decision 3be11be4 (Round 4, MINOR-1) — deliberately no `identityAtRaise`: this is a boot-time
    // fail-closed PLACEHOLDER, never a real raise. Reads as LEGACY and fails closed if it ever needs
    // this card's own guard too — the same posture this whole function already has.
    const entry: MergeQuarantineEntry = {
      repoPath, branch: PLACEHOLDER_BRANCH_UNRESOLVED,
      reason, enteredAt: Date.now(), tokens: [randomUUID()], armedKeys: [key], placeholder: true,
    };
    activeQuarantines.set(key, entry);
    // Round 7 cheap-minor: don't ignore a failed durable write here either.
    // @decision 2dd97aaa (Follow-up 58957b1e) — a brand-new fail-closed placeholder mints a fresh
    // identity; nothing is ever dropped.
    // @decision 4e987303 — adopt whatever was ACTUALLY persisted (this key's own basename can itself
    // already be marked unreadable from an earlier boot pass) — push THAT into `out`, never the stale
    // pre-reconcile placeholder.
    const result = writeLatchAndAdopt(activeQuarantines, entry, NO_DROPS, false, undefined, false, false);
    if (result === false) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] fail-closed quarantine for ${repoPath} could NOT be durably persisted — it will NOT survive another restart until this is fixed.`);
      out.push(entry);
    } else {
      out.push(result);
    }
  }
  return out;
}

/**
 * Load every durable quarantine latch back into the in-memory map — called ONCE, early in boot, BEFORE any
 * merge/batch/worktree-create call (and BEFORE the gateway starts accepting any request at all — see
 * index.ts's own call site) can run. Unlike merge-danger-latch.ts's crash-recovery latch, this is NOT
 * consume-on-read: the file stays on disk — it only ever leaves disk via an explicit
 * {@link clearMergeQuarantine}. Never throws.
 *
 * `registeredRepoPaths` — every canonical repo this daemon knows about (the SAME list index.ts already
 * builds for the merge-danger-residue scan) — is what makes a CORRUPT/unparsable latch fail CLOSED instead
 * of open:
 *  - A latch that parses cleanly re-arms exactly as before.
 *  - A latch that does NOT parse, but whose FILENAME's hash matches one of `registeredRepoPaths`, quarantines
 *    THAT specific repo — SELF-HEALING: the fresh entry is written back to the SAME path
 *    (`quarantinePathFor` is deterministic per repo), so the corrupt file is overwritten immediately, never
 *    left as an orphan.
 *  - A latch that does NOT parse and matches NO registered repo (an ORPHAN — its filename can never be
 *    self-healing-overwritten) — or a `readdirSync`/`mkdirSync` failure that means we can't even ENUMERATE
 *    the latches — quarantines EVERY registered repo, tagging each entry's `orphanLatchFiles` with the
 *    orphan's filename (merged into a repo's own real entry if it already has one, never clobbering it) so
 *    {@link clearMergeQuarantine} can delete the orphan once nothing references it any more.
 *
 * @decision 24c0bdba (round 6 BLOCKER 2, round 7 M2 + its residual) — see the decision record for the
 * fail-open-at-boot incident this closes and the two escalating fixes to its own fail-closed sweep.
 */
/**
 * @decision ef651188 (round 2, nit 3) — NOT exported. The injection seam below must be structurally
 * unreachable from production (`index.ts` only ever imports {@link reenterMergeQuarantinesAtBoot}, whose
 * signature has no second parameter at all) rather than merely unused by it — see the decision record.
 */
function reenterMergeQuarantinesAtBootImpl(
  registeredRepoPaths: string[] = [],
  // @decision ef651188 — TEST-ONLY seam: lets a test push a json-shaped pending entry AFTER Phase 0's
  // own protection has already run, to prove the bootWriteLatch backstop fires when Phase 0 is bypassed
  // — a disk layout no real (post-fix) code path can produce. Always undefined in production.
  testOnlyInjectUnprotectedPending?: PendingUnresolvedQuarantine[],
): MergeQuarantineEntry[] {
  // Seed the durable cleared-tokens tombstone FIRST, before any latch file below is read, so every raw-
  // token-read site's own filterBootTombstonedTokens call sees it. In a real production process this runs
  // once, before `clearedTokens` can hold anything else; the test corpus calls it many times per module
  // instance, by which point `clearedTokens` may already carry real in-process entries — safe either way,
  // since `loadClearedTokensTombstoneFileAtBoot`'s own union is additive-only, never a destructive reseed.
  // @decision d2592cd5
  loadClearedTokensTombstoneFileAtBoot();
  // @decision 7673d096 — index BOTH the fresh AND the legacy hash per registered repo, or a pre-upgrade
  // corrupt/torn latch falls through to the broad every-repo sweep instead of its own one repo.
  //
  // @decision 882d6cff (round 2) — index with PRECEDENCE, never a drop: a resolvable path's own fresh
  // hash claims its slot first; an unresolvable path's fresh hash is indexed only where unclaimed. See
  // the decision record for why a bare drop was wrong.
  // Order is PRECEDENCE, weakest first, so each later loop's unconditional `.set()` can override an
  // earlier one's claim at the same hash: legacy (weakest — a repo at its own git toplevel has a legacy
  // hash IDENTICAL to its own fresh hash, so this alone must never be allowed to win over a resolvable
  // SIBLING's later fresh claim at that same shared hash); resolvable fresh, unconditional (strongest —
  // always has the final say). `hashToRepo` resolves to exactly ONE repo by construction for BOTH of
  // these — a legacy hash is never degraded (always a unique, direct-identity value), and two DIFFERENT
  // resolvable paths sharing one fresh hash is the intentional sibling-collapse case (7673d096).
  //
  // @decision 882d6cff (round 3) — an unresolvable path's own degraded fresh hash is NEVER folded into
  // `hashToRepo` as a single winner (two can genuinely share one degraded key) — keep the FULL SET of
  // claimants instead, each getting its own divert. See the decision record for the fail-open repro.
  // Built by buildLatchOwnerIndex, shared with the clear-path orphan predicate (its own doc has the tiers).
  const { hashToRepo, unresolvedClaimantsByHash, ancestorHashToRepo } = buildLatchOwnerIndex(registeredRepoPaths);

  let files: string[];
  // @decision bde5d1fe (item 5) — a leftover `.json.tmp-<pid>` is a write whose fsync completed but whose
  // rename never ran (a crash in that ms window) — collected below and recovered, not silently dropped.
  let tmpFiles: string[];
  // @decision 97cff6db (round 2, Lead ruling 2) — a SAFETY-TMP residue (writeSafetyTmpResidue) is named
  // with a distinct `.tmp-safety-<pid>-<hex>` infix so recovery can tell it apart from an ORDINARY
  // `.tmp-<pid>(-<hex>)?` residue BY NAME, never by inference — see SAFETY_TMP_RE's own doc comment.
  let safetyTmpFiles: string[];
  try {
    fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
    const all = fs.readdirSync(MERGE_QUARANTINE_DIR);
    files = all.filter((f) => f.endsWith(".json"));
    // @decision 92c645cc — match BOTH the legacy bare-pid suffix (`.tmp-<pid>`) and the current unique
    // one (`.tmp-<pid>-<hex>`) — a pre-upgrade or foreign-pid tmp must still be recovered.
    // @decision 97cff6db — this pattern requires DIGITS immediately after `.tmp-`, so it never matches a
    // safety-tmp's own `.tmp-safety-...` infix; the two sets are disjoint by construction, not by a
    // separately-maintained exclusion.
    tmpFiles = all.filter((f) => isTmpResidueFilename(f));
    safetyTmpFiles = all.filter((f) => SAFETY_TMP_RE.test(f));
  } catch (e) {
    return quarantineAllRegisteredFailClosed(
      registeredRepoPaths,
      `boot-time quarantine-latch directory scan failed (${(e as Error).message}) — cannot rule out a real quarantine we simply couldn't read`,
    );
  }

  const byRepoKey = new Map<string, MergeQuarantineEntry>();
  const orphanFilenames: string[] = [];
  const orphanReasonParts: string[] = [];
  /**
   * @decision 702b4241 — call ONLY for a genuinely UNREADABLE read (a real errno other than
   * ENOENT/EISDIR) — never for ENOENT/EISDIR or a JSON.parse/field-validation failure, which must keep
   * using the existing corrupt-latch cascade, unchanged.
   *
   * Diverts straight to `pendingUnresolvedQuarantines` (self-referencing `f`), never into
   * `deferredCorruptJsons`/`deferredCorruptTmps`/the safety-tmp `resolveAndArm` cascade. This still does
   * NOT make `f` structurally unwritable THIS boot — a SIBLING source (a tmp residue or a stale migrate
   * source) sharing `f`'s own key can ALSO put `f` into `allBootWriteTargets`, and Phase 0's own at-risk
   * protection re-points THIS divert's `sourceFile` off `f` onto a fresh safety-tmp the moment that
   * happens (closing a DIFFERENT gap, ef651188) — which is exactly what disarms the backstop refusal in
   * `bootWriteLatch` (`pendingUnresolvedQuarantines.some((p) => p.sourceFile === targetBasename)`) for
   * that sibling's own write. Confirmed via a real rename-tracing probe during this card's round-2 review
   * (Code Review `12c5623d`): `bootWriteLatch` DOES rename over `f` during the SAME boot in exactly this
   * shape. The ACTUAL protection is `keptUnreadableLatchFiles` plus TWO write-side mechanisms, every
   * writer that could reach a marked basename going through one or the other (round 3, Code Review
   * `b939aead`, closed a THIRD writer — `writePendingDivertFile` — that reached a marked basename through
   * neither): `writeMergeQuarantineLatch` (direct, and via `bootWriteLatch`'s own external pre-call) folds
   * (or, for a placeholder entry, wholesale re-ingests) `final`'s own on-disk content via
   * `reconcileMarkedBasenameBeforeWrite`/`foldInOnDiskTokensIfMarked` before ever writing; every diverting
   * caller of `writePendingDivertFile` — `divertRaiseEntry` foremost — instead REFUSES to rename over a
   * marked basename at all, diverting to a freshly-minted record with the marked file folded into that
   * record's own `orphanLatchFiles`, rather than reading and unioning `final`'s content directly (see that
   * function's own doc for why: the content there may belong to ANOTHER identity entirely, so folding it
   * forward would risk absorbing it). That first mechanism only holds end to end because of two further
   * fixes, also from round 2: `reconcileMarkedBasenameBeforeWrite` re-ingests the REAL record wholesale
   * when the entry being written is itself one of these synthetic placeholders (never just unions its own
   * fake branch/reason over recovered content), and `bootWriteLatch` syncs `byRepoKey` to the reconciled
   * result BEFORE writing (never leaves memory holding a stale, pre-reconcile object once the kept mark
   * clears on a successful write). The no-match fallback (ordinary orphan sweep) writes to each
   * REGISTERED repo's own key, never to `f` itself, so it carries no risk either way.
   */
  const divertUnreadableBootLatch = (f: string, hash: string, code: string, kindLabel: string): void => {
    keptUnreadableLatchFiles.add(f);
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] boot-time ${kindLabel} ${f} is UNREADABLE (${code}), NOT corrupt — leaving it AS WRITTEN; never overwriting/migrating/deleting a file whose content could not be confirmed; retrying enforcement on a later boot.`);
    const matchedRepo = hashToRepo.get(hash);
    const claimants = matchedRepo ? undefined : unresolvedClaimantsByHash.get(hash);
    const ancestorClaimants = (!matchedRepo && !(claimants && claimants.length > 0)) ? ancestorHashToRepo().get(hash) : undefined;
    const owners = matchedRepo
      ? [matchedRepo]
      : (claimants && claimants.length > 0 ? claimants : (ancestorClaimants && ancestorClaimants.length > 0 ? ancestorClaimants : undefined));
    if (owners) {
      for (const owner of owners) {
        // @decision 702b4241 (round 4) — remember this exact synthetic token so a later reconcile can
        // filter it back out of any union, never carrying it forward as if it were a genuine raise.
        const syntheticToken = randomUUID();
        unreadablePlaceholderTokens.add(syntheticToken);
        // @decision 3be11be4 (Round 4, MINOR-1) — deliberately no `identityAtRaise`: a boot-time
        // fail-closed PLACEHOLDER, never a real raise. See the UNRESOLVED placeholder's own matching note.
        pendingUnresolvedQuarantines.push({
          entry: {
            repoPath: owner, branch: PLACEHOLDER_BRANCH_UNREADABLE,
            reason: `boot found an UNREADABLE (${code}) quarantine ${kindLabel} (${f}) matching this repo's hash — fail-closed rather than risk discarding a real quarantine, but never overwriting/migrating/deleting this file since its content could not be confirmed`,
            enteredAt: Date.now(), tokens: [syntheticToken], placeholder: true,
          },
          sourceFile: f,
          sharedCorruptLatch: true,
        });
      }
      return;
    }
    orphanFilenames.push(f);
    orphanReasonParts.push(`${f}: UNREADABLE (${code})`);
  };
  // @decision 92c645cc — PASS 1b's "stale tmp, safe to delete" branch must gate on a key having had a
  // CLEAN parse here, never on `byRepoKey.has(...)` alone (a corrupt-but-hash-matched placeholder also
  // lands in `byRepoKey`, even when its own self-heal write failed).
  const cleanlyParsedKeys = new Set<string>();
  // @decision d163aef5 (round 3) — each record carries the ENTRY OBJECT + its OWN sourceFile, captured
  // AT DIVERT TIME, never a `resolvedKey` re-read against `byRepoKey` at flush time (883e29bc's retired
  // design — see the decision record's "Round 3" section). Never read or mutated by eviction below.
  const degradedDivertsToFlush: { entry: MergeQuarantineEntry; sourceFile: string }[] = [];
  const flushDegradedDiverts = () => {
    for (const { entry, sourceFile } of degradedDivertsToFlush) {
      pendingUnresolvedQuarantines.push({ entry, sourceFile });
    }
    degradedDivertsToFlush.length = 0;
  };
  // @decision e7652e06 (round 3, Lead ruling) — never DECLINE a secondary arm for colliding with a
  // different, registered identity — db0a9db0 already answers this (let the union form, mark it
  // `provenanceUnknown`, rely on clear-by-id's existing refusal). See {@link armKeyUnlessDegradedCollision}.
  // @decision 1de37538 — both predicates now live at module scope, taking `registeredRepoPaths`
  // explicitly (see their own doc there) — removed from this closure; the two call sites below now pass
  // this function's own `registeredRepoPaths` param directly.
  /**
   * Routes EVERY `armQuarantineKey` call in this function's read loops through here instead, never a
   * bare call — covering both a PRIMARY arm (`key` is `entry`'s own just-computed `currentKey` — pass
   * `entryClaimIsTautological: true`) and a SECONDARY arm (`key` is a persisted, trusted-but-unverified
   * `resolvedKey` — either side's — pass `false`).
   *
   * If `key` is unoccupied or occupied by the SAME identity, this is a plain pass-through to
   * `armQuarantineKey`. A cross-identity collision where BOTH sides' own resolvability matches is ALSO a
   * pass-through to union when neither side is `key`'s own fresh, live owner (two degraded entries
   * sharing a manufactured collision, `883e29bc`'s own same-tier shape) — but when exactly one side IS
   * fresh there and the other is merely resolvable-elsewhere (`e7652e06`'s own freshness check, below),
   * that fresh side wins outright: the other's claim is declined or evicted, never unioned, since both
   * sides being genuinely able to prove or disprove ownership makes a union unnecessary. A cross-identity
   * collision where resolvability MISMATCHES is special-cased UNLESS `key` is genuinely backed — by SOME
   * `registeredRepoPaths` entry's own fresh, current identity (checked via {@link isKeyVerifiedFor}, the
   * SAME predicate `activeMergeQuarantineFor`'s own `direct` fast-path guard already uses) — in which
   * case it's `armQuarantineKey`'s own intended same-toplevel-collapse union, unchanged (card `9a55fb90`'s
   * own dual-armed shape: the real owner need not be `prior` or `entry` themselves, so every registered
   * path is checked, not just these two).
   *
   * When NOT backed: a PRIMARY arm's `entry` claim is tautological (the caller computed `key` FROM
   * `entry.repoPath` in this exact call, a fact no persisted field could misrepresent) — it always wins,
   * evicting `prior`. A SECONDARY arm has no such guarantee on EITHER side — whichever side is NOT
   * currently resolvable loses (its own trusted-but-unverifiable claim yields to the other's live one);
   * if that's `entry`, this returns `undefined` and the CALLER must divert `entry` to
   * `pendingUnresolvedQuarantines` itself and `continue` (only the caller knows the right warning text
   * and `sourceFile` for its own call site) — a primary arm never does this (always returns the armed
   * entry), since `entry` itself never loses there.
   *
   * @decision e7652e06 — ANY union this function allows where a SECONDARY arm with no fresh claim of
   * its own at `key` collides with a DIFFERENT, still-standing identity is marked `provenanceUnknown` on
   * `entry` before the union runs (never declined/evicted for it) — see the decision record below.
   *
   * `unionQuarantineEntries`'s own sticky OR carries that mark onto the merged result automatically.
   * This is the ONE place that distrust gets recorded for this shape; everywhere else in this function
   * is unchanged. See the decision record for the two reproduced shapes this closes (a ghost poisoning
   * `degradedOccupiedKeys` ahead of the real collision; a ghost racing the real owner for `key` outright)
   * and why a freshness-only DECLINE instead regressed established precedent.
   */
  const armKeyUnlessDegradedCollision = (
    key: string,
    entry: MergeQuarantineEntry,
    entryClaimIsTautological: boolean,
  ): MergeQuarantineEntry | undefined => {
    const prior = byRepoKey.get(key);
    if (prior && directPathIdentity(prior.repoPath) !== directPathIdentity(entry.repoPath)) {
      const priorResolvable = isRepoPathCurrentlyResolvable(prior.repoPath);
      const entryResolvable = isRepoPathCurrentlyResolvable(entry.repoPath);
      // @decision e7652e06 — the resolvability-MISMATCH path below is UNCHANGED (every ghost/degraded
      // shape, `e1cb7d33`/`9a55fb90`, still goes there). FRESHNESS applies ONLY when BOTH sides are
      // genuinely resolvable now, and never at a key a degraded entity's file exclusively backs.
      if (priorResolvable && entryResolvable && !degradedOccupiedKeys.has(key)) {
        const entryFresh = entryClaimIsTautological; // a PRIMARY arm's `key` IS entry's own live
          // canonical key by construction — always fresh. A SECONDARY arm's candidate keys explicitly
          // exclude `currentKey` (secondaryKeysToAttempt), so a secondary arm's claim is NEVER fresh.
        const priorFresh = isKeyVerifiedFor(prior.repoPath, key);
        if (priorFresh && !entryFresh) {
          // CASE 2 — prior genuinely, freshly owns `key` right now; entry's claim here is purely
          // historical (a stale resolvedKeys/resolvedKey secondary — the e7652e06 bug, forward read
          // order). Decline entry's claim at THIS key only; prior is left COMPLETELY untouched.
          return undefined; // `entry` is the losing side
        } else if (entryFresh && !priorFresh) {
          // CASE 3 — entry's claim is tautologically fresh; prior's occupancy here is NOT (the e7652e06
          // bug, REVERSE read order). Evict `prior` from THIS key only — it may still legitimately hold
          // others, with every token intact there. This is what makes the fix order-independent:
          // whichever side PASS1 reads second still reaches the correct outcome.
          evictPriorFromKey(prior, key);
        }
        // else (both fresh, or neither — unchanged from pre-e7652e06: a same-tier, both-resolvable
        // collision always fell through to union): legitimate same-toplevel union, unchanged below.
      } else if (priorResolvable !== entryResolvable && !registeredRepoPaths.some((p) => isKeyVerifiedFor(p, key))) {
        // Pre-e7652e06 behaviour, UNCHANGED: legitimate only when backed by SOME registered repo's own
        // fresh identity (9a55fb90's own "real owner can be a third, not-yet-processed party");
        // otherwise whichever side is NOT currently resolvable loses. An unprovable key is kept, never
        // guessed.
        if (!entryClaimIsTautological && !entryResolvable) return undefined; // `entry` is the losing side
        evictPriorFromKey(prior, key);
      }
      // else (backed by a registered repo, or same-tier with neither side fresh, or a degraded-protected
      // key): legitimate same-toplevel union, unchanged below.
    }
    // `prior` genuinely still occupies `key` here (never evicted above — eviction already deleted it)
    // whenever we reach this point with it non-empty: a same-identity match, a same-tier union, or a
    // registered-backed collision all fall through without ever deleting it.
    const priorStillAtKey = prior && byRepoKey.get(key) === prior ? prior : undefined;
    // @decision e7652e06 (round 3, widened round 4) — about to union into a DIFFERENT, still-standing
    // identity — mark it when EITHER side's claim at `key` is non-fresh (round 4/B1: order-independent,
    // see the decision record). Never a same-identity re-arm or an evicted prior.
    if (priorStillAtKey && directPathIdentity(priorStillAtKey.repoPath) !== directPathIdentity(entry.repoPath)
      && (secondaryArmClaimsADifferentRegisteredIdentitysKey(entry, key, entryClaimIsTautological, registeredRepoPaths)
        || priorHoldsKeyViaNonFreshClaimOnADifferentRegisteredIdentity(priorStillAtKey, key, registeredRepoPaths))) {
      entry = { ...entry, provenanceUnknown: true };
    }
    const result = armQuarantineKey(byRepoKey, key, entry);
    // @decision d163aef5 (round 3) — rebind a degradedDivertsToFlush record still naming the PRE-union
    // object onto the fresh `result`, on a real union — else its later flush pushes a stale snapshot
    // alongside the real union (97cff6db round 4 minor 1's shape). Never fires for an evicted `prior`.
    if (priorStillAtKey && result !== priorStillAtKey) {
      for (const deferred of degradedDivertsToFlush) {
        if (deferred.entry === priorStillAtKey) deferred.entry = result;
      }
    }
    return result;
  };
  /**
   * @decision d163aef5 — a degraded entry never unions into, nor overwrites, a key no registered repo's
   * own fresh identity backs; EITHER side of this eviction — degraded or genuinely resolvable — can
   * reach the zero-remaining-keys branch, and NEITHER is ever dropped. See the decision record.
   *
   * Evicting `prior` removes it from ONLY `key` — not blindly every key in its own `armedKeys` — so a
   * `prior` that legitimately holds OTHER keys too (e.g. its own real primary key, while `key` here was
   * merely its own stale secondary one) keeps them untouched, via `replaceEntryEverywhere` (which also
   * re-points any EXISTING pending reference to `prior` onto the trimmed survivor). Only when `key` was
   * its LAST key is it diverted to `pendingUnresolvedQuarantines` as its own standalone entry — NEVER
   * discarded, degraded OR genuinely RESOLVABLE alike (round 3 ruling: three prior rounds each tried to
   * keep `degradedDivertsToFlush`'s own bookkeeping re-bound across an eviction instead, and each one
   * opened a new hole — see the decision record's "Round 3" section). Its real sourceFile is recovered
   * from an ALREADY-FLUSHED `pendingUnresolvedQuarantines` reference when one exists (by object
   * identity — this never reads or mutates `degradedDivertsToFlush` itself, which is flushed on its own
   * schedule regardless), else inferred deterministically via `quarantinePathForKey` (correct only when
   * `prior` reached `key` via its own self-consistent primary arm, degraded or resolvable). A push is
   * skipped only when the EXACT (entry, sourceFile) pair is already present — never on entry identity
   * alone, so a second, genuinely different sourceFile for the same entry is never silently swallowed.
   * A duplicate pending reference is an accepted, harmless outcome; a lost one is not.
   */
  // @decision e7652e06 — shared by every caller that decides `prior` must lose `key`, so they can
  // never drift; evicts from THIS key only, never discards `prior`. See the decision record.
  const evictPriorFromKey = (prior: MergeQuarantineEntry, key: string): void => {
    const remainingKeys = (prior.armedKeys ?? [key]).filter((k) => k !== key);
    if (remainingKeys.length > 0) {
      const trimmedPrior: MergeQuarantineEntry = { ...prior, armedKeys: remainingKeys };
      // replaceEntryEverywhere re-points EVERY existing byRepoKey/pendingUnresolvedQuarantines
      // reference to `prior` (including any pending twin an EARLIER flush already pushed) onto
      // `trimmedPrior` — so a prior already-pending entry stays correct without a separate step.
      replaceEntryEverywhere(byRepoKey, prior, trimmedPrior);
      byRepoKey.delete(key); // replaceEntryEverywhere re-points EVERY ref including this one; undo it
    } else {
      // `key` was prior's ONLY key — it's displaced entirely. NEVER discarded (card d163aef5, round
      // 3 ruling: three prior rounds each tried to keep this re-bound across an eviction instead, and
      // each opened a new hole) — always pushed to `pendingUnresolvedQuarantines`, degraded OR
      // genuinely resolvable alike. This never reads or mutates `degradedDivertsToFlush` — that
      // array is flushed on its own, independent schedule, and a duplicate push across the two is an
      // accepted, harmless outcome (a duplicate beats a loss).
      byRepoKey.delete(key);
      degradedOccupiedKeys.delete(key);
      // Recover `prior`'s own real sourceFile from an ALREADY-FLUSHED pending reference, by object
      // identity, before ever falling back to inference.
      const tracked = pendingUnresolvedQuarantines.find((p) => p.entry === prior);
      let priorSourceFile: string;
      if (tracked) {
        priorSourceFile = tracked.sourceFile;
      } else {
        // No tracked reference — `prior` reached `key` via its own self-consistent primary arm
        // (degraded or resolvable), so its real backing file, if it has one at all, is
        // deterministically `quarantinePathForKey(key)`'s own basename.
        priorSourceFile = path.basename(quarantinePathForKey(key));
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] evicting ${prior.repoPath} from ${key} with no tracked pending reference of its own — inferring its real source file as ${priorSourceFile} (card d163aef5, round 3 ruling: never discarding it either way).`);
      }
      // Dedup on the EXACT (entry, sourceFile) pair only, never on entry identity alone — a second,
      // genuinely different sourceFile for the same entry must still get its own reference.
      if (!pendingUnresolvedQuarantines.some((p) => p.entry === prior && p.sourceFile === priorSourceFile)) {
        pendingUnresolvedQuarantines.push({ entry: prior, sourceFile: priorSourceFile });
      }
    }
  };
  /** A PRIMARY arm (`key` freshly computed from `entry.repoPath` in this exact call) — `entry`'s own
   *  claim is tautological, so this never diverts `entry` itself; see {@link armKeyUnlessDegradedCollision}. */
  const armCurrentKeyUnlessDegradedCollision = (key: string, entry: MergeQuarantineEntry): MergeQuarantineEntry =>
    armKeyUnlessDegradedCollision(key, entry, true)!;
  // @decision 4480b077 (round 2) — the .json migrate-write is DEFERRED to one pass after every file is
  // read (never mid-loop), so a not-yet-read sibling's own file can't be clobbered before it's read.
  // Keyed by canonical key; value is the superseded source filenames to delete once that key's write succeeds.
  const migratedSourcesByKey = new Map<string, string[]>();
  // @decision 97cff6db — each source's own STANDALONE entry (never a shared union), by filename — the
  // degraded-occupied fold's own pending reference must use THIS, never `folded`. See the decision record.
  const originalEntryBySource = new Map<string, MergeQuarantineEntry>();
  // @decision 4480b077 (round 2) — every key a DEGRADED entry occupies via its own trusted resolvedKey
  // (883e29bc) — that key's file is that entry's only durable copy; no write pass below may touch it.
  const degradedOccupiedKeys = new Set<string>();
  // @decision 882d6cff (folds in ed74603b) — a matched-corrupt `.json` final is DEFERRED here too, never
  // armed/written inline inside this read loop; see the decision record for why.
  const deferredCorruptJsons: { f: string; matchedRepo: string }[] = [];
  // @decision f5c42043 — a THIRD, distinct deferred collection for an ancestor-tier-only match: resolved
  // by its OWN, simpler loop below that is ALWAYS a pure pending-divert, never the resolvable self-heal
  // branch `deferredCorruptJsons` can take — an ancestor walk is never proof of ownership.
  const deferredAncestorCorruptJsons: { f: string; matchedRepo: string }[] = [];
  // @decision 8bff3cae — collect-then-decide: ANY way this boot can independently
  // arm this stale key (clean parse, corrupt `.json`, or corrupt tmp) gets its own chance FIRST —
  // resolved once, below, only after every one of those has fully settled, never right after PASS 1.
  const staleKeyRetentionCandidates: { currentKey: string; staleKey: string }[] = [];

  // PASS 1 — process EVERY file, never return early.
  for (const f of files) {
    const hash = f.slice(0, -".json".length);
    try {
      const raw = fs.readFileSync(path.join(MERGE_QUARANTINE_DIR, f), "utf8");
      const parsed = parseLatchRecordForBoot(raw);
      // A pre-round-7 latch may carry the OLD singular `token` (or, pre-round-6, none at all) — accept
      // either shape. It can never be auto-cleared this way regardless (every raising process is gone by
      // definition of a restart); only the human REST route (or a fresh in-process raise) ever reaches it.
      const rawTokens = Array.isArray(parsed.tokens) && parsed.tokens.length > 0 && parsed.tokens.every((t): t is string => typeof t === "string")
        ? parsed.tokens
        : [typeof parsed.token === "string" ? parsed.token : randomUUID()];
      // @decision d2592cd5 — subtract any token the durable cleared-tokens tombstone (seeded at this
      // function's top) already proves cleared for this identity — a sibling record (e.g. a stranded tmp
      // recovered elsewhere below) can durably hold a stale copy of an already-cleared token.
      const tokens = filterBootTombstonedTokens(rawTokens, parsed.repoPath);
      if (tokens.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time latch ${f} for ${parsed.repoPath} is fully covered by the durable cleared-tokens tombstone — every token it names was already durably confirmed cleared by an earlier process; deleting it rather than re-arming an already-resolved record.`);
        try { fs.unlinkSync(path.join(MERGE_QUARANTINE_DIR, f)); } catch { /* best-effort — a leftover fully-tombstoned file is harmless, and filters to empty again on the next boot too */ }
        continue;
      }
      // @decision 92c645cc (round 2, item 2) — a LEGACY (field-less) placeholder final, written by
      // round-1/main code before this field existed, is recognized by branch text alone via
      // isPlaceholderEntryShape — never trust a clean JSON.parse by itself to mean "real data".
      const parsedIsPlaceholder = isPlaceholderEntryShape(parsed);
      let entry: MergeQuarantineEntry = {
        repoPath: parsed.repoPath, branch: parsed.branch, reason: parsed.reason,
        opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
        enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
        tokens,
        orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
          ? parsed.orphanLatchFiles : undefined,
        resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
        resolvedKeys: parseResolvedKeysField(parsed),
        // @decision 3be11be4 (Round 3) — carry `identityAtRaise` back in at boot too, same reason as
        // `contributorRepoPaths` below: without this, every entry falls back to the LEGACY posture on
        // every restart, regardless of whether it was raised under the new code.
        identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
        // @decision 6de79dc0 — same reason, carry `genuineContributorKeys` back in at boot too.
        genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
          ? parsed.genuineContributorKeys : undefined,
        placeholder: parsedIsPlaceholder ? true : undefined,
        // @decision 82032b5c — carry a persisted `contributorRepoPaths` back in at boot, or clear-by-id's
        // refusal for a runtime-union entry silently stops working the moment the process restarts.
        contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.contributorRepoPaths : undefined,
        // @decision 3b1944b6 (Round 4) — carry a persisted `reducedContributorRepoPaths` back in at boot
        // too, same reason as `contributorRepoPaths` just above: without this, the second-clear reopening
        // this field closes survives only until the next restart.
        reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.reducedContributorRepoPaths : undefined,
        // @decision db0a9db0 — same carry-forward, same reason: without this, a PERSISTED marker (written
        // by a partial clear's own rewrite) is silently dropped on the very next boot's PRIMARY parse,
        // falling back to re-derivation alone — which can miss it once `tokens.length` drops to 1.
        provenanceUnknown: parsed.provenanceUnknown === true ? true : undefined,
        // @decision db0a9db0 (round 2) — same carry-forward for the precision-guard field.
        provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
      };
      // @decision db0a9db0 (round 2) — detect UNCONDITIONALLY, before any branch/mutation below (in
      // particular, before the migrate branch rewrites `resolvedKey`) — see the decision record's own
      // round-2 section for the fail-open this ordering closes.
      if (detectUnknownProvenance(entry, hash)) {
        entry = { ...entry, provenanceUnknown: true };
      }
      const currentKey = canonicalRepoLockKey(entry.repoPath);
      // A placeholder final must NEVER count as a clean parse for PASS 1b's stale-tmp gate — see that
      // Set's own doc comment and docs/decisions/92c645cc-fresh-tmp-name-and-conditional-sweep.md.
      if (!parsedIsPlaceholder) cleanlyParsedKeys.add(currentKey);
      const freshHash = createHash("sha256").update(currentKey).digest("hex").slice(0, 24);
      const resolvableNow = isRepoPathCurrentlyResolvable(entry.repoPath);
      // @decision 43cf3b26 (CR 46c5c492) — gate on informativeKeysFor (scalar ∪
      // resolvedKeys), never the scalar alone (CR 46c5c492's probe2: a plural-only record, no scalar at
      // all, was wrongly treated as a pre-upgrade no-key latch and never got its own resolvedKeys attempted).
      if (!resolvableNow && informativeKeysFor(entry).length === 0) {
        // A PRE-upgrade latch (no resolvedKey recorded at all) whose path can't be verified AT ALL right
        // now — there is no second, trustworthy key to dual-arm under. This check runs BEFORE the
        // freshHash/hash comparison below, deliberately: when NOTHING in the path's ancestor chain
        // resolves, `canonicalRepoLockKey`'s own fallback degrades to the same "no toplevel walk" value a
        // pre-upgrade (direct-path) key would also produce — so freshHash can coincidentally EQUAL this
        // file's own (stale) hash even though the TRUE key, once the path resolves again, will differ.
        // Trusting that coincidental equality as "already correctly keyed" would arm this entry under the
        // same degraded key a plain fall-through would — see
        // docs/decisions/54054c01-clear-lifts-every-key-an-entry-was-armed-under.md. Keep it PENDING
        // instead and let activeMergeQuarantineFor re-resolve it lazily, against whatever key its own
        // repoPath resolves to at the moment it's actually queried.
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time latch ${f} for ${entry.repoPath} has no recorded resolvedKey and could NOT be verified against its current key — ${entry.repoPath} does not currently resolve on disk — leaving the latch file AS WRITTEN and deferring enforcement to a lazy re-resolve on first query (never guessing a key now that a later remount this boot would not match).`);
        pendingUnresolvedQuarantines.push({ entry, sourceFile: f });
        continue;
      }
      if (freshHash !== hash) {
        if (resolvableNow) {
          // @decision 7673d096 — migrate a stale-key latch ONLY when the path itself currently resolves —
          // never on an unresolvable path, or a transient drive-unmount destroys a genuinely good latch.
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] boot-time latch ${f} was filed under a STALE key for ${entry.repoPath} (its canonical key resolution changed) — migrating to ${freshHash}.json so a future clear can find it.`);
          // @decision 8bff3cae — fold the scalar's OWN already-informative key
          // forward before it is overwritten below; a stale-but-still-live SIBLING key is handled
          // separately, deferred — see the decision record's own "Follow-up 8bff3cae" section.
          if (isInformativeKey(entry, currentKey)) {
            entry = { ...entry, resolvedKeys: unionResolvedKeysRetaining(entry.resolvedKeys, [entry.resolvedKey!], `PASS1-migrate(${entry.repoPath})`) };
          }
          // @decision 8bff3cae — queue `hash` for deferred retention (never fold it
          // in HERE) — see `staleKeyRetentionCandidates`'s own doc comment for why.
          const staleKeyStillOwnedBy = hashToRepo.get(hash);
          if (staleKeyStillOwnedBy !== undefined) {
            const staleKeyStillLive = canonicalRepoLockKey(staleKeyStillOwnedBy);
            // @decision 8bff3cae (CR 0b975d2a) — never trust a LEGACY-tier
            // `hashToRepo` match without this check: it can recompute to an ANCESTOR's key that durably
            // blocks an unrelated repo, never `hash`'s own true owner.
            if (staleKeyStillLive !== currentKey && legacyMatchStillResolvesToHash(staleKeyStillLive, hash)) {
              staleKeyRetentionCandidates.push({ currentKey, staleKey: staleKeyStillLive });
            }
          }
          entry = { ...entry, resolvedKey: currentKey };
          // @decision a6fa60e2 — strip any dangling `f` reference up front: it's about to be collected
          // for a LATER delete/fold, and a persisted/armed entry still naming it would falsely "protect"
          // a future, unrelated file that happens to reuse this name.
          if (entry.orphanLatchFiles?.includes(f)) {
            entry = { ...entry, orphanLatchFiles: entry.orphanLatchFiles.filter((name) => name !== f) };
          }
          // @decision 4480b077 (round 2) — DEFER the write: collect this source under its own target key
          // for the single post-loop write pass below, instead of writing here mid-loop where a
          // not-yet-read sibling's own file (or a degraded entry's own backing file) could be clobbered.
          const migratedList = migratedSourcesByKey.get(currentKey) ?? [];
          migratedList.push(f);
          migratedSourcesByKey.set(currentKey, migratedList);
          originalEntryBySource.set(f, entry);
        } else {
          // informativeKeysFor(entry) is guaranteed non-empty here (the no-informative-key+unresolvable
          // case is handled, and `continue`d past, above) — never just the bare scalar `entry.resolvedKey`.
          //
          // @decision 883e29bc — never arm at the degraded walked-up `currentKey` directly, only at
          // resolvedKey(s); divert the degraded key's signal to pendingUnresolvedQuarantines instead.
          //
          // @decision d163aef5 — but never union at resolvedKey either, if that key is ALREADY occupied
          // by a different, currently-verified entry — see armKeyUnlessDegradedCollision's own doc.
          //
          // @decision 43cf3b26 — generalized from ONE `entry.resolvedKey` attempt to
          // a loop over EVERY candidate in `entry.resolvedKeys` (falling back to the scalar) — see the
          // decision record's own "boot-time re-arm generalization" section.
          const secondaryCandidates = secondaryKeysToAttempt(entry, currentKey);
          let armedAtResolvedKey: MergeQuarantineEntry | undefined;
          for (const k of secondaryCandidates) {
            const attempt = armKeyUnlessDegradedCollision(k, armedAtResolvedKey ?? entry, false);
            if (attempt === undefined) {
              // eslint-disable-next-line no-console
              console.warn(`[merge-quarantine] boot-time latch ${f} for ${entry.repoPath} could NOT be verified against its current key, and one of its own recorded resolvedKeys (${k}) is ALREADY occupied by a different, currently-VERIFIED entry — never unioning a degraded entry into a verified sibling's slot (card d163aef5); that key is skipped, enforcement continues at every other candidate.`);
              continue;
            }
            armedAtResolvedKey = attempt;
          }
          // @decision 43cf3b26 (CR 46c5c492, MINOR) — reached only when every
          // candidate was attempted AND refused; wording no longer fires when there was nothing to try.
          if (secondaryCandidates.length > 0 && armedAtResolvedKey === undefined) {
            // eslint-disable-next-line no-console
            console.warn(`[merge-quarantine] boot-time latch ${f} for ${entry.repoPath} could NOT be verified against its current key, and every one of its own recorded resolvedKey(s) is ALREADY occupied by a different, currently-VERIFIED entry — never unioning a degraded entry into a verified sibling's slot (card d163aef5); leaving ${entry.repoPath} as a standalone, fail-closed pending entry instead.`);
            pendingUnresolvedQuarantines.push({ entry, sourceFile: f });
            continue;
          }
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] boot-time latch ${f} for ${entry.repoPath} could NOT be verified against its current key — ${entry.repoPath} does not currently resolve on disk (an unmounted drive? a not-yet-synced folder?) — leaving the latch file AS WRITTEN rather than risk migrating/deleting it on an unreliable reading; arming enforcement under its recorded original key(s) and deferring the degraded, walked-up key to a lazy re-resolve on first query.`);
          // @decision 4480b077 (round 2) — this entry's own backing file physically lives at
          // sha(resolvedKey); record EVERY successfully-armed key so no write pass below ever writes there.
          for (const k of armedAtResolvedKey?.armedKeys ?? []) {
            if (k === currentKey) continue;
            degradedOccupiedKeys.add(k);
          }
          // @decision 43cf3b26 (CR 46c5c492, CRITICAL) — ALWAYS divert, even when the
          // scalar happens to equal `currentKey` — see the decision record's own CR-46c5c492 section.
          degradedDivertsToFlush.push({ entry: armedAtResolvedKey ?? entry, sourceFile: f });
          continue;
        }
      }
      // Thread the return value through both arms — armQuarantineKey folds `key` into the result's
      // `armedKeys`, so the SECOND call must build on the FIRST's output, not the original `entry`, or the
      // first key's own slot ends up missing the second key from its armedKeys (see PASS 1/1b "Do not" in
      // docs/decisions/54054c01-clear-lifts-every-key-an-entry-was-armed-under.md, round 2 finding 2).
      // @decision d163aef5 — `entry` can ALSO be degraded here (self-consistently named at its own
      // degenerate key) — a primary arm's claim is tautological either way; see the helper's own doc.
      //
      // @decision 43cf3b26 — generalized to a loop over every candidate secondary
      // key, threading the accumulator through each attempt exactly like the single-key case did.
      let armedEntry = armCurrentKeyUnlessDegradedCollision(currentKey, entry);
      for (const k of secondaryKeysToAttempt(armedEntry, currentKey)) {
        // `entry`/`armedEntry` can ALSO be degraded here — self-consistently NAMED (so the degraded-divert
        // branch above never ran) yet still carrying a STALE resolvedKey(s) that differ from its own
        // currentKey (the Code Review's own `X` repro). The helper itself is symmetric either way; this
        // is a plain secondary arm, never the tautological one.
        const secondArm = armKeyUnlessDegradedCollision(k, armedEntry, false);
        if (secondArm !== undefined) {
          armedEntry = secondArm;
          byRepoKey.set(currentKey, armedEntry);
        }
      }
    } catch (e) {
      // @decision 702b4241 — a genuine (non-ENOENT/EISDIR) read failure is UNREADABLE, never corrupt;
      // route it through the dedicated chokepoint BEFORE the corrupt-latch cascade below ever runs.
      const readErrorCode = (e as NodeJS.ErrnoException).code;
      if (readErrorCode && readErrorCode !== "ENOENT" && readErrorCode !== "EISDIR") {
        divertUnreadableBootLatch(f, hash, readErrorCode, "latch");
        continue;
      }
      // BLOCKER 2 fix: an unparsable/corrupt latch must never fail OPEN (a 0-byte file at boot used to
      // re-arm nothing at all).
      const matchedRepo = hashToRepo.get(hash);
      const claimants = matchedRepo ? undefined : unresolvedClaimantsByHash.get(hash);
      if (matchedRepo) {
        // @decision 882d6cff (folds in ed74603b) — DEFER: never arm/write this inline, mid-loop (a
        // not-yet-read sibling's own file, or the union this repo deserves, would be clobbered/skipped).
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches registered repo ${matchedRepo} — deferring fail-closed handling until every file this boot has been read.`);
        deferredCorruptJsons.push({ f, matchedRepo });
      } else if (claimants && claimants.length > 0) {
        // @decision 882d6cff (round 3) — MULTIPLE unresolvable paths can share this degraded hash;
        // divert one deferred entry PER claimant, never just one "winner". See the decision record.
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches ${claimants.length} unresolvable registered repo(s) sharing this degraded key (${claimants.join(", ")}) — deferring fail-closed handling for EACH of them until every file this boot has been read.`);
        for (const claimant of claimants) deferredCorruptJsons.push({ f, matchedRepo: claimant });
      } else if ((ancestorHashToRepo().get(hash)?.length ?? 0) > 0) {
        // @decision f5c42043 — an ANCESTOR-walk-only match is never proof of ownership: divert to
        // pending for EACH claimant, never arm/write at this hash for any of them.
        const ancestorClaimants = ancestorHashToRepo().get(hash)!;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches ${ancestorClaimants.length} registered repo(s)' own ANCESTOR-walk key, never their own verified identity (${ancestorClaimants.join(", ")}) — deferring fail-closed handling for EACH of them until every file this boot has been read.`);
        for (const claimant of ancestorClaimants) deferredAncestorCorruptJsons.push({ f, matchedRepo: claimant });
      } else {
        // No registered repo matches this corrupt latch's hash — collect it; handled in PASS 2, AFTER
        // every file has been read, so a later file's own valid entry is never clobbered (round 7 cheap-minor).
        orphanFilenames.push(f);
        orphanReasonParts.push(`${f}: ${(e as Error).message}`);
      }
    }
  }
  flushDegradedDiverts(); // PASS 1's own degraded diverts, now that byRepoKey holds its FINAL values.

  // Resolve every deferred matched-corrupt `.json` now that every real file this boot has been read.
  // @decision 882d6cff (folds in ed74603b) — gate on resolvability; never write/arm at a degraded,
  // walked-up key. See the decision record for the RESOLVABLE/UNRESOLVABLE split and why.
  for (const { f, matchedRepo } of deferredCorruptJsons) {
    if (!isRepoPathCurrentlyResolvable(matchedRepo)) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable and its filename hash matches registered repo ${matchedRepo}, but ${matchedRepo} does not currently resolve on disk — leaving the corrupt latch file AS WRITTEN rather than risk writing/arming it under a degraded, walked-up key; deferring to a lazy re-resolve on first query.`);
      // @decision 3be11be4 (Round 4, MINOR-1) — deliberately no `identityAtRaise`, here and at every
      // OTHER `PLACEHOLDER_BRANCH_CORRUPT` site in this function: a boot-time fail-closed PLACEHOLDER,
      // never a real raise. See the UNRESOLVED placeholder's own matching note, above in this function.
      const entry: MergeQuarantineEntry = {
        repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
        reason: `boot found a CORRUPT/unparsable quarantine latch (${f}) matching this repo's hash, while ${matchedRepo} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`,
        enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
      };
      pendingUnresolvedQuarantines.push({ entry, sourceFile: f, sharedCorruptLatch: true });
      continue;
    }
    const key = canonicalRepoLockKey(matchedRepo);
    const hash = f.slice(0, -".json".length);
    // @decision 4783df46 — a walked-up LEGACY match still arms at `key` (never diverts); it only gains
    // `provenanceUnknown` below. See `legacyMatchStillResolvesToHash`'s own doc and the decision record.
    const verified = legacyMatchStillResolvesToHash(key, hash);
    if (!verified) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable and matches registered repo ${matchedRepo}'s own LEGACY (direct-path) identity, but ${matchedRepo}'s current canonical key ${key} no longer hashes to this file (walked up, or a pre-7673d096 subdir binding) — fail-closed by arming ${key} anyway rather than risk discarding a real quarantine, but this is NOT a verified match for whatever currently owns ${key}; marking provenanceUnknown.`);
    }
    const entry: MergeQuarantineEntry = {
      repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
      reason: verified
        ? `boot found a CORRUPT/unparsable quarantine latch (${f}) matching this repo's hash — fail-closed rather than risk discarding a real quarantine`
        : `boot found a CORRUPT/unparsable quarantine latch (${f}) matched only by a legacy (direct-path) identity — ${matchedRepo}'s own direct-path identity matches this file's hash, but its current canonical key no longer does (walked up, or a pre-7673d096 subdir binding); fail-closed by arming its current key (${key}) anyway, but this is NOT a verified match for whatever currently owns it`,
      enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
      provenanceUnknown: verified ? undefined : true,
    };
    // @decision d163aef5 — `matchedRepo` is resolvable (gated above), so this placeholder's own primary
    // arm is tautological too — never diverts `entry`, only ever evicts an illegitimate degraded prior.
    armCurrentKeyUnlessDegradedCollision(key, entry);
    const migratedList = migratedSourcesByKey.get(key) ?? [];
    migratedList.push(f);
    migratedSourcesByKey.set(key, migratedList);
    originalEntryBySource.set(f, entry);
  }

  // Resolve every ANCESTOR-TIER deferred corrupt `.json` — ALWAYS a pure pending-divert, regardless of
  // whether matchedRepo is CURRENTLY resolvable (unlike the loop above): an ancestor-walk match is never
  // proof of ownership, so this never self-heals/migrates/writes anywhere. Once matchedRepo is genuinely
  // queried via activeMergeQuarantineFor while resolvable, the EXISTING lazy-graduation path (NOT this
  // loop) arms/migrates it under its own verified key and sweeps this stale source file.
  for (const { f, matchedRepo } of deferredAncestorCorruptJsons) {
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] boot-time latch ${f} is CORRUPT/unparsable and its filename hash matches an ANCESTOR-walk key for registered repo ${matchedRepo} — never a verified identity for ${matchedRepo} itself, so it is NOT armed/written at any key; leaving the corrupt latch file AS WRITTEN and deferring enforcement to a lazy re-resolve on first query.`);
    const entry: MergeQuarantineEntry = {
      repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
      reason: `boot found a CORRUPT/unparsable quarantine latch (${f}) whose hash matches an ancestor-walk key ${matchedRepo}'s own resolution would produce if it (or an intermediate ancestor) were unresolvable — fail-closed rather than risk discarding a real quarantine, but not a verified identity and never armed under any walked-up key`,
      enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
    };
    pendingUnresolvedQuarantines.push({ entry, sourceFile: f, sharedCorruptLatch: true });
  }

  // PASS 1b (item 5) — recover/repair any leftover `.json.tmp-<pid>` latch. Its filename is
  // `<hash>.json.tmp-<pid>`, so the SAME hash-matching logic as a corrupt `.json` applies once the
  // `.json.tmp-` suffix is stripped.
  //
  // @decision 92c645cc (round 2, items 2b/3) — a key can carry MORE THAN ONE tmp. This loop arms every
  // parseable tmp in-memory but DEFERS the disk write/unlink to a single per-key pass below, so the
  // final's own on-disk content is the FULL union, never "whichever tmp was processed last".
  const tmpsToUnlinkByKey = new Map<string, string[]>();
  // @decision 0f58a09a — `byContent`: `matchedRepo` came from the file's own CONTENT, never its filename hash.
  // `misfiled` (with byContent): the named repo's own hash differs from the file's, so "another repo's hash" is true.
  const deferredCorruptTmps: { f: string; matchedRepo: string; byContent?: boolean; misfiled?: boolean }[] = [];
  // @decision f5c42043 — Site C's own twin of `deferredAncestorCorruptJsons`: resolved by its OWN,
  // simpler loop below that always divert-to-pending, never folds into another key's unlink list.
  const deferredAncestorCorruptTmps: { f: string; matchedRepo: string }[] = [];

  for (const f of tmpFiles) {
    const hash = f.slice(0, f.indexOf(".json.tmp-"));
    const tmpPath = path.join(MERGE_QUARANTINE_DIR, f);
    const matchedRepo = hashToRepo.get(hash);
    // @decision 92c645cc — gate on a CLEAN, NON-PLACEHOLDER PASS-1 parse, never on `byRepoKey.has(...)`
    // alone: a corrupt-but-hash-matched (or legacy field-less) placeholder also lands in `byRepoKey`, and
    // this tmp may be the ONLY surviving durable copy of the real entry in that shape.
    // @decision 5b40376c — ALSO gate on `matchedRepo` being currently resolvable, or an unresolvable
    // repo's own tmp residue gets unlinked outright via an unrelated sibling's degraded-key collision.
    if (matchedRepo && isRepoPathCurrentlyResolvable(matchedRepo) && cleanlyParsedKeys.has(canonicalRepoLockKey(matchedRepo))) {
      // A proper final `.json` for this repo already loaded CLEANLY (and non-placeholder) in PASS 1 —
      // this tmp is USUALLY stale residue from an earlier interrupted write, safe to clean up immediately.
      //
      // @decision 97cff6db — investigated whether a safety-tmp residue landing HERE needs a union rather
      // than a blind delete. It does not (a safety-tmp is named disjointly and never reaches this branch).
      //
      // @decision 21ec39e5 — a renameSync failure after a successful fsync can strand the SUPERSEDING
      // write's own tmp, making `final` the stale side — never delete unless every on-disk token is
      // already in `final`'s own tokens; a non-subset falls through to the normal recovery union below.
      const alreadyAccountedFor = byRepoKey.get(canonicalRepoLockKey(matchedRepo))?.tokens ?? [];
      const staleTmpSafety = orphanSweepSafeToDelete(f, alreadyAccountedFor);
      // @decision 0f58a09a — a tokenless record trivially passes the subset test; one naming ANOTHER absolute
      // repo is that repo's misfiled record, not stale residue of this one. Fall through to attribution.
      const namesOtherRepo = staleTmpSafety.parsedRepoPath !== undefined && path.isAbsolute(staleTmpSafety.parsedRepoPath)
        && canonicalRepoLockKey(staleTmpSafety.parsedRepoPath) !== canonicalRepoLockKey(matchedRepo);
      if (staleTmpSafety.safe && !namesOtherRepo) {
        try { fs.unlinkSync(tmpPath); } catch { /* best-effort — a leftover tmp beside a good final write is harmless */ }
        continue;
      }
      // eslint-disable-next-line no-console
      console.warn(namesOtherRepo
        ? `[merge-quarantine] boot-time tmp latch ${f} sits beside an already-clean final for registered repo ${matchedRepo}, but its content names a DIFFERENT repo (${staleTmpSafety.parsedRepoPath}) — not stale residue of ${matchedRepo}; falling through to attribution by content instead of deleting it.`
        : `[merge-quarantine] boot-time tmp latch ${f} sits beside an already-clean final for registered repo ${matchedRepo}, but its own on-disk content is NOT a provable subset of that final's tokens — this may be a torn write stranded by a renameSync failure, not genuinely stale residue; falling through to the standard tmp-recovery union instead of deleting it blind.`);
    }
    // @decision 0f58a09a — set once the content names an absolute repoPath, so an unarmable file is
    // attributed to the repo it NAMES (like an armable one), never to the repo its filename hashes to.
    let contentIdentity: string | undefined;
    try {
      const raw = fs.readFileSync(tmpPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<MergeQuarantineEntry> & { token?: string };
      if (typeof parsed.repoPath !== "string" || typeof parsed.branch !== "string" || typeof parsed.reason !== "string") {
        // @decision 0f58a09a — scoped to THIS throw only: a later throw for an otherwise-armable record keeps
        // the filename cascade.
        const namedRepoPath = namedAbsoluteRepoPathOf(parsed);
        if (namedRepoPath !== undefined) {
          contentIdentity = namedRepoPath;
          // @decision ad66e57e — dispose only when >=1 REAL string token exists and ALL are tombstoned for the
          // named identity; tokenless / non-string / partial / other-identity falls through unchanged.
          const contentTokens = readSurvivingOnDiskTokens(parsed, contentIdentity);
          if (contentTokens.raw.length > 0 && contentTokens.surviving.length === 0) {
            // eslint-disable-next-line no-console
            console.warn(`[merge-quarantine] boot-time tmp latch ${f} is UNARMABLE but every token it names for ${contentIdentity} is already covered by the durable cleared-tokens tombstone — deleting it rather than fail-closing ${contentIdentity} on an already-resolved record.`);
            try { fs.unlinkSync(tmpPath); } catch { /* best-effort — a fully-tombstoned leftover is harmless and filters to empty again next boot */ }
            continue;
          }
        }
        throw new Error("tmp latch JSON is missing repoPath/branch/reason");
      }
      const rawTokens = Array.isArray(parsed.tokens) && parsed.tokens.length > 0 && parsed.tokens.every((t): t is string => typeof t === "string")
        ? parsed.tokens
        : [typeof parsed.token === "string" ? parsed.token : randomUUID()];
      // @decision d2592cd5 — same durable-tombstone subtraction as PASS 1's own primary-latch read above.
      const tokens = filterBootTombstonedTokens(rawTokens, parsed.repoPath);
      if (tokens.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time tmp latch ${f} for ${parsed.repoPath} is fully covered by the durable cleared-tokens tombstone — every token it names was already durably confirmed cleared by an earlier process; deleting it rather than re-arming an already-resolved record.`);
        try { fs.unlinkSync(tmpPath); } catch { /* best-effort — a leftover fully-tombstoned file is harmless, and filters to empty again on the next boot too */ }
        continue;
      }
      let entry: MergeQuarantineEntry = {
        repoPath: parsed.repoPath, branch: parsed.branch, reason: parsed.reason,
        opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
        enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
        tokens,
        orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
          ? parsed.orphanLatchFiles : undefined,
        resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
        resolvedKeys: parseResolvedKeysField(parsed),
        // @decision 3be11be4 (Round 3) — same carry-forward as PASS 1's own parse above, for a
        // tmp-residue recovery.
        identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
        // @decision 6de79dc0 — same carry-forward, for a tmp-residue recovery.
        genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
          ? parsed.genuineContributorKeys : undefined,
        placeholder: isPlaceholderEntryShape(parsed) ? true : undefined,
        // @decision 82032b5c — same carry-forward as PASS 1's own parse above, for a tmp-residue recovery.
        contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.contributorRepoPaths : undefined,
        // @decision 3b1944b6 (Round 4) — same carry-forward as PASS 1's own parse above, for a
        // tmp-residue recovery, for its own sticky history field.
        reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.reducedContributorRepoPaths : undefined,
        // @decision db0a9db0 — same carry-forward, same reason, for a tmp-residue recovery.
        provenanceUnknown: parsed.provenanceUnknown === true ? true : undefined,
        // @decision db0a9db0 (round 2) — same carry-forward for the precision-guard field.
        provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
      };
      // @decision db0a9db0 (round 2) — detect UNCONDITIONALLY, before any branch below, mirroring PASS 1's
      // own ordering fix; see detectUnknownProvenance's own doc.
      if (detectUnknownProvenance(entry, hash)) {
        entry = { ...entry, provenanceUnknown: true };
      }
      const currentKey = canonicalRepoLockKey(entry.repoPath);
      // @decision 6237bef6 — mirror PASS 1's own unresolvable/no-resolvedKey gate (card 369b97be): defer
      // to pendingUnresolvedQuarantines here too, rather than arming a tmp-sourced entry under a possibly-
      // degraded key the way the rest of this loop otherwise would.
      // @decision 43cf3b26 (CR 46c5c492) — gate on informativeKeysFor, never the
      // scalar alone (mirrors PASS 1's own identical fix above).
      if (!isRepoPathCurrentlyResolvable(entry.repoPath) && informativeKeysFor(entry).length === 0) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time tmp latch ${f} for ${entry.repoPath} has no recorded resolvedKey and could NOT be verified against its current key — ${entry.repoPath} does not currently resolve on disk — leaving the tmp file AS WRITTEN and deferring enforcement to a lazy re-resolve on first query.`);
        pendingUnresolvedQuarantines.push({ entry, sourceFile: f });
        continue;
      }
      // @decision 43cf3b26 (CR 46c5c492, CRITICAL) — this branch's own ENTRY gate no
      // longer requires `entry.resolvedKey !== currentKey` to fire — a coincidental match used to skip
      // this branch entirely, arming currentKey directly instead. See the decision record's CR section.
      if (!isRepoPathCurrentlyResolvable(entry.repoPath)) {
        // @decision 883e29bc — mirror PASS 1's own fix above: never arm this tmp-sourced entry at its
        // degraded walked-up `currentKey`, only at resolvedKey(s); divert the degraded signal to pending.
        //
        // @decision d163aef5 — but never union at resolvedKey either, if that key is ALREADY occupied by
        // a different, currently-verified entry — mirrors PASS 1's own fix above.
        const secondaryCandidates = secondaryKeysToAttempt(entry, currentKey);
        let armedAtResolvedKey: MergeQuarantineEntry | undefined;
        for (const k of secondaryCandidates) {
          const attempt = armKeyUnlessDegradedCollision(k, armedAtResolvedKey ?? entry, false);
          if (attempt === undefined) {
            // eslint-disable-next-line no-console
            console.warn(`[merge-quarantine] boot-time tmp latch ${f} for ${entry.repoPath} could NOT be verified against its current key, and one of its own recorded resolvedKeys (${k}) is ALREADY occupied by a different, currently-VERIFIED entry — never unioning a degraded entry into a verified sibling's slot (card d163aef5); that key is skipped, enforcement continues at every other candidate.`);
            continue;
          }
          armedAtResolvedKey = attempt;
        }
        // Reached only when every candidate was attempted AND refused (never when there was nothing to try).
        if (secondaryCandidates.length > 0 && armedAtResolvedKey === undefined) {
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] boot-time tmp latch ${f} for ${entry.repoPath} could NOT be verified against its current key, and every one of its own recorded resolvedKey(s) is ALREADY occupied by a different, currently-VERIFIED entry — never unioning a degraded entry into a verified sibling's slot (card d163aef5); leaving ${entry.repoPath} as a standalone, fail-closed pending entry instead.`);
          pendingUnresolvedQuarantines.push({ entry, sourceFile: f });
          continue;
        }
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time tmp latch ${f} for ${entry.repoPath} could NOT be verified against its current key — ${entry.repoPath} does not currently resolve on disk (an unmounted drive? a not-yet-synced folder?) — leaving the tmp file AS WRITTEN rather than risk promoting/deleting it on an unreliable reading; arming enforcement under its recorded original key(s) and deferring the degraded, walked-up key to a lazy re-resolve on first query.`);
        // @decision 4480b077 (round 2) — same tracking as PASS 1's own degraded branch, shared across
        // both passes so EITHER one's degraded find protects BOTH write passes below.
        for (const k of armedAtResolvedKey?.armedKeys ?? []) {
          if (k === currentKey) continue;
          degradedOccupiedKeys.add(k);
        }
        // ALWAYS divert — see the CRITICAL note on this branch's own entry gate, above.
        degradedDivertsToFlush.push({ entry: armedAtResolvedKey ?? entry, sourceFile: f });
        continue;
      }
      // See PASS 1's identical threading note above — the second call must build on the first's result.
      // @decision d163aef5 — mirrors PASS 1's own primary arm: `entry` can be degraded here too (same
      // no-mismatch, self-consistent shape) — its claim is tautological either way.
      const priorAtCurrentKey = byRepoKey.get(currentKey);
      let armedTmpEntry = armCurrentKeyUnlessDegradedCollision(currentKey, entry);
      // @decision 43cf3b26 — a collision HERE no longer drops either side (both
      // ride `resolvedKeys` now); downgraded to an info-level line — see the decision record.
      if (isInformativeKey(priorAtCurrentKey, currentKey) && isInformativeKey(entry, currentKey) && priorAtCurrentKey!.resolvedKey !== entry.resolvedKey) {
        const priorSourceList = tmpsToUnlinkByKey.get(currentKey);
        const priorSourceFile = priorSourceList?.find((p) => originalEntryBySource.get(path.basename(p))?.resolvedKey === priorAtCurrentKey!.resolvedKey);
        const priorSourceDisplay = priorSourceFile !== undefined ? path.basename(priorSourceFile) : path.basename(quarantinePathForKey(currentKey));
        // eslint-disable-next-line no-console
        console.log(`[merge-quarantine] boot found sibling latches for ${entry.repoPath} with DIFFERENT, equally informative resolvedKeys (${priorAtCurrentKey!.resolvedKey}, ${entry.resolvedKey}) — sources: ${path.basename(tmpPath)} and ${priorSourceDisplay} — both retained via resolvedKeys (card 43cf3b26); no enforcement is lost.`);
      }
      // @decision 43cf3b26 (CR 4c59172f round 2, MAJOR) — thread the accumulator like
      // PASS 1's own loop above: never reassigning broke the identity invariant with >=2 secondaries.
      for (const k of secondaryKeysToAttempt(armedTmpEntry, currentKey)) {
        // `entry` can ALSO be degraded here — mirrors PASS 1's own second-arm note above (a
        // self-consistently-named entry with a stale, diverging `resolvedKey`); the helper is symmetric.
        const dualArmed = armKeyUnlessDegradedCollision(k, armedTmpEntry, false);
        if (dualArmed !== undefined) {
          armedTmpEntry = dualArmed;
          byRepoKey.set(currentKey, armedTmpEntry);
        }
      }
      originalEntryBySource.set(path.basename(tmpPath), entry);
      // Collect this tmp for the single per-key write/unlink pass below, grouped by the entry's OWN
      // canonical key — the same key `writeMergeQuarantineLatch` physically writes to.
      const list = tmpsToUnlinkByKey.get(currentKey) ?? [];
      list.push(tmpPath);
      tmpsToUnlinkByKey.set(currentKey, list);
    } catch (e) {
      // @decision 702b4241 — a genuine (non-ENOENT/EISDIR) read failure is UNREADABLE, never corrupt;
      // route it through the dedicated chokepoint BEFORE the corrupt-tmp cascade below ever runs.
      const readErrorCode = (e as NodeJS.ErrnoException).code;
      if (readErrorCode && readErrorCode !== "ENOENT" && readErrorCode !== "EISDIR") {
        divertUnreadableBootLatch(f, hash, readErrorCode, "tmp latch");
        continue;
      }
      // Genuinely unreadable/unparsable tmp content (a crash mid-write, before fsync even completed).
      // @decision 92c645cc (round 2, item 2b) — DEFER fail-closed handling: a sibling tmp for the SAME
      // key, read earlier or later in this loop, may carry real data an inline placeholder would clobber.
      // Unmatched joins the orphan sweep below, unaffected.
      if (contentIdentity !== undefined) {
        // @decision 0f58a09a — the bytes parse and NAME a repo: fail closed to THAT repo, never to whichever
        // repo the (possibly misfiled) filename hash happens to match.
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] boot-time tmp latch ${f} is UNARMABLE (${(e as Error).message}) but names repo ${contentIdentity} — attributing it by CONTENT to that repo, not to whichever repo its filename hash matches; deferring fail-closed handling until every sibling tmp has been read.`);
        const misfiled = matchedRepo !== contentIdentity
          && path.basename(quarantinePathForKey(canonicalRepoLockKey(contentIdentity))) !== `${hash}.json`;
        deferredCorruptTmps.push({ f, matchedRepo: contentIdentity, byContent: true, misfiled });
      } else if (matchedRepo) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches registered repo ${matchedRepo} — deferring fail-closed handling until every sibling tmp for this repo has been read.`);
        deferredCorruptTmps.push({ f, matchedRepo });
      } else {
        // @decision 882d6cff (round 3) — mirror PASS 1's own fallback: MULTIPLE unresolvable paths can
        // share this exact degraded hash; divert one deferred entry PER claimant, never just one "winner".
        const claimants = unresolvedClaimantsByHash.get(hash);
        if (claimants && claimants.length > 0) {
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches ${claimants.length} unresolvable registered repo(s) sharing this degraded key (${claimants.join(", ")}) — deferring fail-closed handling for EACH of them until every sibling tmp for this repo has been read.`);
          for (const claimant of claimants) deferredCorruptTmps.push({ f, matchedRepo: claimant });
        } else if ((ancestorHashToRepo().get(hash)?.length ?? 0) > 0) {
          // @decision f5c42043 — Site C's own twin: an ANCESTOR-walk-only match is never proof of
          // ownership; divert to pending for EACH claimant, never fold into another key's unlink list.
          const ancestorClaimants = ancestorHashToRepo().get(hash)!;
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable (${(e as Error).message}) but its filename hash matches ${ancestorClaimants.length} registered repo(s)' own ANCESTOR-walk key, never their own verified identity (${ancestorClaimants.join(", ")}) — deferring fail-closed handling for EACH of them until every sibling tmp for this repo has been read.`);
          for (const claimant of ancestorClaimants) deferredAncestorCorruptTmps.push({ f, matchedRepo: claimant });
        } else {
          orphanFilenames.push(f);
          orphanReasonParts.push(`${f}: ${(e as Error).message}`);
        }
      }
    }
  }
  // Declared here (rather than beside their own first USE further below) because the safety-tmp
  // recovery loop immediately below, and the Phase-0 at-risk computation after it, both populate them.
  // @decision 4e987303 (round 3, m3) — `succeeded` ONLY: PHASE 3 now reads `byRepoKey` LIVE for the
  // entry itself (never a stored snapshot, which a later write could make stale) — see that phase's own
  // doc. Carrying an `unionEntry` field here too would be unused, dead data.
  const writeOutcomesByKey = new Map<string, { succeeded: boolean }>();
  const safetyTmpPathByKey = new Map<string, string>();
  const safetyTmpRecoveryByFile = new Map<string, string>();
  // @decision 97cff6db (round 2) — every write-target basename this boot must NOT write to, because
  // securing SOME other key's only copy of that exact filename failed. Consulted by every later write
  // site (the deferred-corrupt-tmp placeholder, phase 1a/2, PASS 2) before it writes anywhere.
  const blockedWriteTargets = new Set<string>();

  // @decision 97cff6db (round 4, minor 1) — recover safety-tmp residue BEFORE flushDegradedDiverts()
  // runs below, never after — PASS 1/1b's own degraded diverts are already fully populated by this
  // point, so byRepoKey holds its POST-recovery-union value by the time that snapshot is taken.
  //
  // @decision 97cff6db (round 2) — recover any SAFETY-TMP residue from a previous boot FIRST, arming it
  // into byRepoKey at its own key. The actual recovery WRITE (always a union) happens once, at the end.
  for (const f of safetyTmpFiles) {
    const tmpPath = path.join(MERGE_QUARANTINE_DIR, f);
    // @decision db0a9db0 (round 2) — feeds detectUnknownProvenance's signature check, called right after
    // parsing below, unconditionally (never gated on this loop's own resolvability branch).
    const hash = f.slice(0, f.indexOf(".json.tmp-safety-"));
    try {
      const raw = fs.readFileSync(tmpPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<MergeQuarantineEntry> & { token?: string };
      if (typeof parsed.repoPath !== "string" || typeof parsed.branch !== "string" || typeof parsed.reason !== "string") {
        throw new Error("safety-tmp latch JSON is missing repoPath/branch/reason");
      }
      const rawTokens = Array.isArray(parsed.tokens) && parsed.tokens.length > 0 && parsed.tokens.every((t): t is string => typeof t === "string")
        ? parsed.tokens
        : [typeof parsed.token === "string" ? parsed.token : randomUUID()];
      // @decision d2592cd5 — same durable-tombstone subtraction as PASS 1's own primary-latch read above.
      const tokens = filterBootTombstonedTokens(rawTokens, parsed.repoPath);
      if (tokens.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time safety-tmp latch ${f} for ${parsed.repoPath} is fully covered by the durable cleared-tokens tombstone — every token it names was already durably confirmed cleared by an earlier process; deleting it rather than recovering an already-resolved record.`);
        try { fs.unlinkSync(tmpPath); } catch { /* best-effort — a leftover fully-tombstoned file is harmless, and filters to empty again on the next boot too */ }
        continue;
      }
      let entry: MergeQuarantineEntry = {
        repoPath: parsed.repoPath, branch: parsed.branch, reason: parsed.reason,
        opId: typeof parsed.opId === "string" ? parsed.opId : undefined,
        enteredAt: typeof parsed.enteredAt === "number" ? parsed.enteredAt : Date.now(),
        tokens,
        orphanLatchFiles: Array.isArray(parsed.orphanLatchFiles) && parsed.orphanLatchFiles.every((s): s is string => typeof s === "string")
          ? parsed.orphanLatchFiles : undefined,
        resolvedKey: typeof parsed.resolvedKey === "string" ? parsed.resolvedKey : undefined,
        resolvedKeys: parseResolvedKeysField(parsed),
        // @decision 3be11be4 (Round 3) — same carry-forward as PASS 1/1b's own parses, for a safety-tmp
        // recovery.
        identityAtRaise: typeof parsed.identityAtRaise === "string" ? parsed.identityAtRaise : undefined,
        // @decision 6de79dc0 — same carry-forward, for a safety-tmp recovery.
        genuineContributorKeys: Array.isArray(parsed.genuineContributorKeys) && parsed.genuineContributorKeys.every((s): s is string => typeof s === "string")
          ? parsed.genuineContributorKeys : undefined,
        // @decision 82032b5c — same carry-forward as PASS 1/1b's own parses, for a safety-tmp recovery.
        contributorRepoPaths: Array.isArray(parsed.contributorRepoPaths) && parsed.contributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.contributorRepoPaths : undefined,
        // @decision 3b1944b6 (Round 4) — same carry-forward as PASS 1/1b's own parses, for a safety-tmp
        // recovery, for its own sticky history field.
        reducedContributorRepoPaths: Array.isArray(parsed.reducedContributorRepoPaths) && parsed.reducedContributorRepoPaths.every((s): s is string => typeof s === "string")
          ? parsed.reducedContributorRepoPaths : undefined,
        // @decision db0a9db0 — same carry-forward, same reason, for a safety-tmp recovery.
        provenanceUnknown: parsed.provenanceUnknown === true ? true : undefined,
        // @decision db0a9db0 (round 2) — same carry-forward for the precision-guard field.
        provenanceTracked: parsed.provenanceTracked === true ? true : undefined,
      };
      // @decision db0a9db0 (round 2) — detect UNCONDITIONALLY, before any branch below, mirroring PASS 1/
      // 1b's own ordering fix; see detectUnknownProvenance's own doc.
      if (detectUnknownProvenance(entry, hash)) {
        entry = { ...entry, provenanceUnknown: true };
      }
      // @decision fd189d91 — strip `f` here up front, or a plain graduation keeps a dangling reference
      // to this soon-deleted tmp forever (mirrors a6fa60e2/be79f4d5); re-added below where still needed.
      if (entry.orphanLatchFiles?.includes(f)) {
        entry = { ...entry, orphanLatchFiles: entry.orphanLatchFiles.filter((name) => name !== f) };
      }
      if (!isRepoPathCurrentlyResolvable(entry.repoPath)) {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] boot-time SAFETY-TMP residue ${f} for ${entry.repoPath} could NOT be verified against its current key — leaving it AS WRITTEN and deferring to a lazy re-resolve on first query.`);
        // @decision ef651188 (round 2, CRITICAL 1) — self-reference `f` here too, at READ time: do not
        // trust that every safety-tmp's own bytes already carry it (an older tmp written before this fix,
        // or another call site's write that never bakes one in) — this is the generic backstop.
        pendingUnresolvedQuarantines.push({
          entry: { ...entry, orphanLatchFiles: [...new Set([...(entry.orphanLatchFiles ?? []), f])] },
          sourceFile: f,
        });
        continue;
      }
      const currentKey = canonicalRepoLockKey(entry.repoPath);
      // @decision d163aef5 — `entry` is always resolvable here (the unresolvable branch above always
      // `continue`s) — this primary arm's own claim is tautological anyway; only a degraded PRIOR
      // sharing `currentKey` only via some unrelated secondary claim could ever be evicted.
      let armedSafety = armCurrentKeyUnlessDegradedCollision(currentKey, entry);
      // @decision 43cf3b26 — generalized to a loop, mirrors PASS 1/1b's own identical
      // generalization.
      for (const k of secondaryKeysToAttempt(armedSafety, currentKey)) {
        // This second arm can only decline-and-evict a DIFFERENT, degraded occupant at this stale key.
        const dualArmed = armKeyUnlessDegradedCollision(k, armedSafety, false);
        if (dualArmed !== undefined) {
          armedSafety = dualArmed;
          byRepoKey.set(currentKey, armedSafety);
        }
      }
      safetyTmpRecoveryByFile.set(f, currentKey);
      // @decision 97cff6db (round 3, finding E) — when degraded-occupied, give this source its OWN
      // pending reference, self-referencing `f`: a clear of the occupant removes the shared union from
      // `activeQuarantines` BEFORE its own sweep runs, so only a surviving reference keeps this safety-tmp.
      if (degradedOccupiedKeys.has(currentKey)) {
        pendingUnresolvedQuarantines.push({
          entry: { ...entry, orphanLatchFiles: [...new Set([...(entry.orphanLatchFiles ?? []), f])] },
          sourceFile: f,
        });
      }
    } catch (e) {
      // @decision 702b4241 — a genuine (non-ENOENT/EISDIR) read failure is UNREADABLE, never corrupt;
      // route it through the dedicated chokepoint BEFORE the corrupt-residue cascade below ever runs.
      const readErrorCode = (e as NodeJS.ErrnoException).code;
      if (readErrorCode && readErrorCode !== "ENOENT" && readErrorCode !== "EISDIR") {
        // `hash` below is block-scoped to this SAME catch (redeclared a few lines down) — recompute
        // from `f` directly rather than reference the identifier, which TDZs for the whole block.
        divertUnreadableBootLatch(f, f.slice(0, f.indexOf(".json.tmp-safety-")), readErrorCode, "SAFETY-TMP residue");
        continue;
      }
      // A corrupt safety-tmp should never normally happen (we write it ourselves) — leave it AS WRITTEN
      // rather than guess at its content; a human can investigate, same posture as any other unreadable
      // residue in this file.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] boot-time SAFETY-TMP residue ${f} is CORRUPT/unreadable (${(e as Error).message}) — leaving it AS WRITTEN; this is unexpected since Loom writes these itself.`);
      // @decision 97cff6db (round 3 minor 3; round 4 minor 2) — mirror deferredCorruptJsons'/
      // deferredCorruptTmps' FULL fallback cascade (hashToRepo, unresolvedClaimantsByHash,
      // ancestorHashToRepo, then orphanFilenames), not just the first tier.
      const hash = f.slice(0, f.indexOf(".json.tmp-safety-"));
      // @decision 4783df46 (card f118b475) — a walked-up LEGACY match still arms at `key`, never diverts
      // (divert only delays the same false positive via lazy graduation). The ancestor-only tier further
      // below is UNCHANGED (f5c42043) — always a pure pending-divert.
      const resolveAndArm = (matchedRepo: string) => {
        if (!isRepoPathCurrentlyResolvable(matchedRepo)) {
          const placeholder: MergeQuarantineEntry = {
            repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
            reason: `boot found a CORRUPT/unreadable SAFETY-TMP residue (${f}) matching this repo's hash, while ${matchedRepo} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`,
            enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
          };
          pendingUnresolvedQuarantines.push({ entry: placeholder, sourceFile: f, sharedCorruptLatch: true });
          return;
        }
        const key = canonicalRepoLockKey(matchedRepo);
        const verified = legacyMatchStillResolvesToHash(key, hash);
        if (!verified) {
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] boot-time SAFETY-TMP residue ${f} is CORRUPT/unreadable and matches registered repo ${matchedRepo}'s own LEGACY (direct-path) identity, but ${matchedRepo}'s current canonical key ${key} no longer hashes to this file (walked up, or a pre-7673d096 subdir binding) — fail-closed by arming ${key} anyway rather than risk discarding a real quarantine, but this is NOT a verified match for whatever currently owns ${key}; marking provenanceUnknown.`);
        }
        const placeholder: MergeQuarantineEntry = {
          repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
          reason: verified
            ? `boot found a CORRUPT/unreadable SAFETY-TMP residue (${f}) matching this repo's hash — fail-closed rather than risk discarding a real quarantine`
            : `boot found a CORRUPT/unreadable SAFETY-TMP residue (${f}) matched only by a legacy (direct-path) identity — ${matchedRepo}'s own direct-path identity matches this file's hash, but its current canonical key no longer does (walked up, or a pre-7673d096 subdir binding); fail-closed by arming its current key (${key}) anyway, but this is NOT a verified match for whatever currently owns it`,
          enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
          provenanceUnknown: verified ? undefined : true,
        };
        // @decision d163aef5 — `matchedRepo` is resolvable (gated above), so this placeholder's own
        // primary arm is tautological too — never diverts `entry`, only ever evicts an illegitimate
        // degraded prior.
        armCurrentKeyUnlessDegradedCollision(key, placeholder);
        // @decision 97cff6db — track this key for the shared end-of-boot write/unlink pass below (never
        // a new inline write, 882d6cff). Keyed by `f`: multiple claimants sharing one `f` would keep
        // only the last resolvable one — unreachable today (unresolvable by construction) unless one turns resolvable mid-boot.
        safetyTmpRecoveryByFile.set(f, key);
        // @decision 97cff6db (round 3, finding E; card f118b475) — mirrors the clean-parse branch above:
        // a degraded-occupied key's own file is some OTHER entry's exclusive backing, so give `f` its
        // OWN self-referencing pending entry — or clearing that occupant durably unblocks `matchedRepo`.
        if (degradedOccupiedKeys.has(key)) {
          pendingUnresolvedQuarantines.push({
            entry: { ...placeholder, orphanLatchFiles: [...new Set([...(placeholder.orphanLatchFiles ?? []), f])] },
            sourceFile: f,
            sharedCorruptLatch: true,
          });
        }
      };
      const matchedRepo = hashToRepo.get(hash);
      const claimants = matchedRepo ? undefined : unresolvedClaimantsByHash.get(hash);
      if (matchedRepo) {
        resolveAndArm(matchedRepo);
      } else if (claimants && claimants.length > 0) {
        for (const claimant of claimants) resolveAndArm(claimant);
      } else if ((ancestorHashToRepo().get(hash)?.length ?? 0) > 0) {
        // @decision f5c42043 — an ancestor-walk-only match is never proof of ownership: divert to
        // pending for EACH claimant, never arm/write at this hash for any of them. UNCHANGED by f118b475.
        for (const claimant of ancestorHashToRepo().get(hash)!) {
          const placeholder: MergeQuarantineEntry = {
            repoPath: claimant, branch: PLACEHOLDER_BRANCH_CORRUPT,
            reason: `boot found a CORRUPT/unreadable SAFETY-TMP residue (${f}) whose hash matches an ANCESTOR-walk key for registered repo ${claimant} — never a verified identity for ${claimant} itself, so it is NOT armed/written at any key`,
            enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
          };
          pendingUnresolvedQuarantines.push({ entry: placeholder, sourceFile: f, sharedCorruptLatch: true });
        }
      } else {
        // No registered repo matches this corrupt safety-tmp's hash at any tier — join the ordinary
        // orphan sweep so PASS 2 gives every registered repo a reference, enabling a human clear route.
        orphanFilenames.push(f);
        orphanReasonParts.push(`${f}: ${(e as Error).message}`);
      }
    }
  }
  flushDegradedDiverts(); // now that byRepoKey holds the POST-safety-tmp-recovery-union value too.

  // @decision 97cff6db (round 2, Lead ruling 1) — ONE phase, BEFORE ANY boot write below, computing the
  // COMPLETE set of paths this ENTIRE boot will write to, then securing every at-risk source first. See
  // the decision record for why (CRITICAL 1's ordering hazard) and what this set must include.
  // @decision 97cff6db (round 5) — register via quarantinePathForKey(key), never quarantinePathFor
  // (e.repoPath), which can recompute a DIFFERENT path than `key`'s own target — see the decision record.
  const allBootWriteTargets = new Set<string>();
  for (const [key] of migratedSourcesByKey) {
    if (degradedOccupiedKeys.has(key)) continue;
    const e = byRepoKey.get(key);
    if (e) allBootWriteTargets.add(path.basename(quarantinePathForKey(key)));
  }
  for (const [key] of tmpsToUnlinkByKey) {
    if (degradedOccupiedKeys.has(key)) continue;
    const e = byRepoKey.get(key);
    if (e && isRepoPathCurrentlyResolvable(e.repoPath)) allBootWriteTargets.add(path.basename(quarantinePathForKey(key)));
  }
  // @decision 97cff6db (round 2, CRITICAL 2) — the deferred-corrupt-tmp "no real sibling data" placeholder
  // write (below) and PASS 2's own orphan-reference writes (at the end of this function) are BOTH ungated
  // boot writes this set must also cover — over-inclusion here (counting a target that ends up taking a
  // no-write branch) is harmless; under-inclusion is the actual hazard (scenarios B and C).
  for (const { matchedRepo } of deferredCorruptTmps) {
    if (isRepoPathCurrentlyResolvable(matchedRepo)) allBootWriteTargets.add(path.basename(quarantinePathFor(matchedRepo)));
  }
  if (orphanFilenames.length > 0) {
    for (const repoPath of registeredRepoPaths) {
      if (isRepoPathCurrentlyResolvable(repoPath)) allBootWriteTargets.add(path.basename(quarantinePathFor(repoPath)));
    }
  }
  // @decision 97cff6db (round 3, finding F) — the end-of-boot safety-tmp recovery write (below) is
  // itself a boot write site this set must cover too, or a colliding migrate source never gets secured.
  for (const [, key] of safetyTmpRecoveryByFile) {
    const e = byRepoKey.get(key);
    if (e && isRepoPathCurrentlyResolvable(e.repoPath)) allBootWriteTargets.add(path.basename(quarantinePathForKey(key)));
  }
  // @decision da716192 — every source migrating anywhere this boot, flattened across every key (never
  // just one key's own `sources`) — the cross-key strip below (right before PHASE 1a) needs it. See the
  // decision record for the dangling cross-key reference this closes.
  const allMigratingSources = new Set<string>();
  for (const sources of migratedSourcesByKey.values()) for (const f of sources) allMigratingSources.add(f);
  // @decision da716192 — this set must ALSO cover every OTHER key that strip will persist to, or
  // `bootWriteLatch`'s own "UNANTICIPATED boot write" refusal blocks it. See the decision record.
  if (allMigratingSources.size > 0) {
    for (const [key, e] of byRepoKey) {
      if (migratedSourcesByKey.has(key) || degradedOccupiedKeys.has(key)) continue;
      if (e.orphanLatchFiles?.some((f) => allMigratingSources.has(f)) && isRepoPathCurrentlyResolvable(e.repoPath)) {
        allBootWriteTargets.add(path.basename(quarantinePathForKey(key)));
      }
    }
  }
  // @decision 97cff6db (round 3, finding E) — a degraded-occupied migrate source is at-risk too; secure
  // the SOURCES' own union (never `byRepoKey.get(key)`, which can carry the occupant's unresolvable
  // `repoPath` as its winning identity) so the safety-tmp's own content stays resolvable.
  const sourcesOnlyUnion = (sources: string[]): MergeQuarantineEntry | undefined => {
    let acc: MergeQuarantineEntry | undefined;
    for (const f of sources) {
      const e = originalEntryBySource.get(f);
      if (!e) continue;
      acc = acc ? unionQuarantineEntries(acc, e) : e;
    }
    return acc;
  };
  for (const [key, sources] of migratedSourcesByKey) {
    const degraded = degradedOccupiedKeys.has(key);
    const unionEntry = byRepoKey.get(key);
    if (!unionEntry) continue;
    const ownTarget = path.basename(quarantinePathForKey(key));
    const collidingSources = sources.filter((f) => f !== ownTarget && allBootWriteTargets.has(f));
    if (collidingSources.length === 0) continue;
    const safetyContent = degraded ? sourcesOnlyUnion(sources) : unionEntry;
    if (!safetyContent) continue; // defensive — every source here came from originalEntryBySource
    const safetyTmpPath = writeSafetyTmpResidue(key, safetyContent);
    if (safetyTmpPath) {
      safetyTmpPathByKey.set(key, safetyTmpPath);
      continue;
    }
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] could not even durably SECURE ${safetyContent.repoPath}'s migrated latch (${sources.length} source(s): ${sources.join(", ")}) before any of this boot's writes run — its real write will be skipped entirely this pass. The old source file(s) are left exactly as written; a later boot can retry.`);
    // @decision 97cff6db (round 3) — never mark a DEGRADED key's own outcome: phase 1a already skips it
    // unconditionally (its own `degradedOccupiedKeys` check), and phase 3's delete pass is not shaped for
    // a degraded key's own write-target derivation (the union's `repoPath` is the occupant's, not `key`'s).
    if (!degraded) writeOutcomesByKey.set(key, { succeeded: false });
    // @decision 97cff6db (round 2) — the safety write itself failing means a colliding sibling write
    // must not be allowed to proceed either, or the only source is destroyed anyway (scenario B).
    for (const f of collidingSources) blockedWriteTargets.add(f);
  }
  // @decision ef651188 (round 2, MAJOR) — exclude a degraded-occupied key's own write target from the
  // at-risk set below: bootWriteLatch's degradedOccupiedKeys refusal is unconditional, so it is never
  // actually written this boot. See the decision record.
  const degradedWriteTargetBasenames = new Set<string>();
  for (const key of degradedOccupiedKeys) degradedWriteTargetBasenames.add(path.basename(quarantinePathForKey(key)));
  // @decision ef651188 — a PENDING entry's sourceFile never went through the loop above (it has no
  // byRepoKey entry) but CAN physically be some OTHER key's write target too. See the decision record.
  pendingUnresolvedQuarantines = pendingUnresolvedQuarantines.map((p) => {
    if (!allBootWriteTargets.has(p.sourceFile) || degradedWriteTargetBasenames.has(p.sourceFile)) return p;
    // A genuinely pending entry has no verified key at all (that's why it's pending) — secure it at
    // the hash ALREADY embedded in its own at-risk filename, never a recomputed/trusted key.
    const hash = p.sourceFile.slice(0, -".json".length);
    // @decision ef651188 (round 2, CRITICAL 1) — selfReference:true bakes the self-reference into the
    // tmp's OWN persisted bytes, so a later boot's recovery read carries it from disk alone.
    const safetyTmpPath = writeSafetyTmpResidueAtHash(hash, p.entry, true);
    if (!safetyTmpPath) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not even durably SECURE a PENDING (unresolvable) quarantine's own latch (${p.sourceFile}, for ${p.entry.repoPath}) before a boot write targeting the same filename runs — blocking that colliding write instead; the old source file is left exactly as written, and a later boot can retry.`);
      blockedWriteTargets.add(p.sourceFile);
      return p;
    }
    // @decision ef651188 — mirrors round 4/5's G1/G1a fix: re-point at the safety-tmp's own unique
    // name AND self-reference it in orphanLatchFiles, or a later clear can sweep it (sees it unowned).
    const protectiveSourceFile = path.basename(safetyTmpPath);
    const newEntry = { ...p.entry, orphanLatchFiles: [...new Set([...(p.entry.orphanLatchFiles ?? []), protectiveSourceFile])] };
    // @decision fd189d91 (item d) — a degraded-divert's own pending entry can be reference-equal to
    // byRepoKey's own occupant; replacing `.entry` here without this call orphans that reference.
    replaceEntryEverywhere(byRepoKey, p.entry, newEntry);
    return { entry: newEntry, sourceFile: protectiveSourceFile };
  });
  fsyncQuarantineDir(); // every safety-tmp above is now durable; safe to let any write below proceed.

  // @decision ef651188 — the test-only injection point itself: deliberately AFTER Phase 0's own
  // protection has already run, so an injected entry here is exactly as unprotected as a hypothetical
  // future push site that forgot to route through Phase 0 — see the decision record.
  if (testOnlyInjectUnprotectedPending) pendingUnresolvedQuarantines.push(...testOnlyInjectUnprotectedPending);

  // @decision 97cff6db (round 3, minor 4) — declared HERE, before the deferred-corrupt-tmp placeholder
  // write below, so that write-site's own success is also tracked: phase 3 must never delete a migrate
  // source that physically shares a filename with THIS freshly-written placeholder.
  const writeTargetsThisPass = new Set<string>();

  /**
   * @decision 97cff6db (round 4) — THE ONE chokepoint: every write of a latch FINAL in this function
   * goes through this, never a bare `writeMergeQuarantineLatch` call. See the decision record for the
   * four refusal conditions and why a placeholder is exempt from the resolvability one.
   */
  // @decision 4e987303 (round 3) — `dropped` (REQUIRED): two read loops strip their own just-migrated/
  // recovered sourceFile(s) before the deferred write pass that calls this — a marked target's disk
  // union would otherwise resurrect them. See the decision record.
  const bootWriteLatch = (targetKey: string, entry: MergeQuarantineEntry, dropped: DroppedSets): MergeQuarantineEntry | false => {
    const targetBasename = path.basename(quarantinePathForKey(targetKey));
    // @decision 97cff6db (Follow-up 38032559, item 2) — check degradedOccupiedKeys FIRST, ahead of
    // allBootWriteTargets: this refusal is UNCONDITIONAL, so ordering it first fixes the text at every
    // site without touching Phase 0's own inputs — mirrors ef651188 (nit 4)'s identical precedent.
    if (degradedOccupiedKeys.has(targetKey)) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to write ${targetBasename} for ${entry.repoPath} — this key is occupied by a DIFFERENT, currently-unresolvable entry's own trusted resolvedKey; overwriting it would destroy that entry's only backing file. ${entry.repoPath} stays enforced in-memory only for this process.`);
      return false;
    }
    if (!allBootWriteTargets.has(targetBasename)) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing an UNANTICIPATED boot write to ${targetBasename} for ${entry.repoPath} — its target was never registered in allBootWriteTargets (a bug in the at-risk computation, not a legitimate write); ${entry.repoPath} stays enforced in-memory only for this process.`);
      return false;
    }
    if (blockedWriteTargets.has(targetBasename)) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing to write ${targetBasename} for ${entry.repoPath} — a DIFFERENT key's only copy of this exact filename could not be secured this boot; ${entry.repoPath} stays enforced in-memory only for this process.`);
      return false;
    }
    // @decision ef651188 — STRUCTURAL BACKSTOP, not the primary protection: the Phase 0 loop above
    // already re-points every at-risk pending entry off this exact filename, so this should never fire
    // post-fix. It exists so a FUTURE push site can't silently reopen the gap this card closes.
    if (pendingUnresolvedQuarantines.some((p) => p.sourceFile === targetBasename)) {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] refusing an UNPROTECTED boot write to ${targetBasename} for ${entry.repoPath} — a PENDING (unresolvable) entry's own sourceFile is STILL this exact filename (Phase 0's pending-protection should have already moved it off — this is the backstop, not the primary fix; see the decision record); ${entry.repoPath} stays enforced in-memory only for this process.`);
      return false;
    }
    if (!entry.placeholder && !isRepoPathCurrentlyResolvable(entry.repoPath)) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] refusing to write ${targetBasename} for ${entry.repoPath} — its path does not currently resolve on disk; leaving it as-is rather than durably commit an unverifiable identity to a final.`);
      return false;
    }
    // @decision 97cff6db (round 4) — `targetKey` steers the WRITE PATH only; it never mutates
    // `entry.resolvedKey`. Stamping it here unconditionally regressed PASS 2's own fail-closed
    // placeholder (caught by clear-by-path.mjs's (P)/(P2)) — see the decision record.
    //
    // @decision e1cb7d33 — one of TWO opt-out families (the other: enterMergeQuarantine's 4 write
    // sites). Phase 0's safety-tmp above already secures any at-risk degraded occupant's content before
    // this write runs. See the decision record.
    //
    // @decision 702b4241 (round 2) — reconcile a MARKED target HERE, externally, then sync `byRepoKey`
    // to match — writeMergeQuarantineLatch's own internal reconcile never propagates back to this
    // chokepoint's caller, so memory can otherwise go stale the instant the kept mark clears on success.
    let toWrite = entry;
    let reconciledAlready = false;
    // @decision 2dd97aaa (Follow-up 58957b1e) — a boot write only ever reconciles/arms; it never drops a
    // token on this entry's own behalf.
    if (keptUnreadableLatchFiles.has(targetBasename)) {
      // @decision d69a6744 — pass this boot function's OWN local byRepoKey, never activeQuarantines
      // (structurally stale here, not synced until this whole function's end-of-function loop runs).
      const reconciled = foldInOnDiskTokensIfMarked(quarantinePathForKey(targetKey), entry, dropped, byRepoKey);
      if (reconciled === "unreadable") {
        // eslint-disable-next-line no-console
        console.warn(`[merge-quarantine] refusing to write ${targetBasename} for ${entry.repoPath} — it is STILL unreadable right now; the kept mark and the in-memory entry both stay unchanged, to be retried on a later write/boot.`);
        return false;
      }
      if (reconciled !== entry) replaceEntryEverywhere(byRepoKey, entry, reconciled);
      toWrite = reconciled;
      reconciledAlready = true;
    }
    // @decision d69a6744 — pass `byRepoKey` as the ownership map: `activeQuarantines` isn't synced from
    // it until this whole boot function returns, so the default would see none of this boot's own
    // in-progress arming. See writeMergeQuarantineLatch's own doc.
    const result = writeLatchAndAdopt(byRepoKey, toWrite, dropped, false, targetKey, true, reconciledAlready);
    if (result !== false) writeTargetsThisPass.add(targetBasename);
    return result;
  };

  // Resolve every deferred corrupt tmp now that every real tmp this boot has already been armed.
  // @decision 92c645cc (round 2, item 2b) — a corrupt tmp's matched repo may ALREADY carry real
  // (non-placeholder) data from a sibling tmp read earlier OR later in the loop above; order must never
  // decide whether that real data survives, or whether the corrupt tmp's own placeholder gets written.
  for (const { f, matchedRepo, byContent, misfiled } of deferredCorruptTmps) {
    const tmpPath = path.join(MERGE_QUARANTINE_DIR, f);
    // @decision 0f58a09a — byContent wording: the identity came from the file's CONTENT; only say it sat at
    // ANOTHER repo's hash when `misfiled` is set (R's own branchless record at R's own hash is not misfiled).
    const atOtherHash = misfiled === true ? " (the file sits at another repo's hash)" : "";
    // @decision 882d6cff — never recompute/arm at a degraded walked-up key here; keep the tmp untouched
    // and divert to pending instead. See the decision record for the repro.
    if (!isRepoPathCurrentlyResolvable(matchedRepo)) {
      // eslint-disable-next-line no-console
      console.warn(byContent === true
        ? `[merge-quarantine] boot-time tmp latch ${f} is UNARMABLE but its content names ${matchedRepo}${atOtherHash}, and ${matchedRepo} does not currently resolve on disk — keeping the tmp AS WRITTEN; deferring to a lazy re-resolve on first query.`
        : `[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable and its filename hash matches registered repo ${matchedRepo}, but ${matchedRepo} does not currently resolve on disk — keeping the tmp AS WRITTEN rather than risk folding it into a different, degraded key's own unlink list; deferring to a lazy re-resolve on first query.`);
      const entry: MergeQuarantineEntry = {
        repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
        reason: byContent === true
          ? `boot found an UNARMABLE quarantine latch (${f}) whose content names this repo${atOtherHash}, while ${matchedRepo} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`
          : `boot found a CORRUPT/unparsable torn-write quarantine latch (${f}) matching this repo's hash, while ${matchedRepo} did not currently resolve — fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key`,
        enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
      };
      // @decision 882d6cff (Follow-up c755eac8) — a `byContent` file PARSED and names its repo by content: readable, so
      // never the shared-corrupt-latch class (tagging it would attribute a readable file to a hash-sharer).
      pendingUnresolvedQuarantines.push(byContent === true ? { entry, sourceFile: f } : { entry, sourceFile: f, sharedCorruptLatch: true });
      continue;
    }
    const key = canonicalRepoLockKey(matchedRepo);
    const existing = byRepoKey.get(key);
    const hash = f.slice(0, f.indexOf(".json.tmp-"));
    // @decision 4783df46 — a walked-up LEGACY match still arms at `key` (never diverts); it only gains
    // `provenanceUnknown` below. See `legacyMatchStillResolvesToHash`'s own doc and the decision record.
    // @decision 0f58a09a — a content-attributed file is verified by definition: the hash it sits under is
    // irrelevant to which repo it names.
    const verified = byContent === true || legacyMatchStillResolvesToHash(key, hash);
    if (existing && !isPlaceholderEntryShape(existing)) {
      // Real data already covers this key — the corrupt tmp carries nothing recoverable and is not a
      // fail-closed risk. Fold it into the SAME unlink list so it's swept once that key's real union
      // write (below) durably succeeds — bde5d1fe's rule (a sweep follows a superseding write, never
      // precedes or replaces one) — rather than left behind as permanent, unexplained residue.
      // @decision 97cff6db (Follow-up 38032559, finding 1b) — never leave this residue's own
      // originalEntryBySource slot unset: Phase 2's degraded fold then falls back to the shared
      // occupant, whose identity can be a different, unrelated degraded key's own exclusive backing.
      if (!originalEntryBySource.has(path.basename(tmpPath))) {
        originalEntryBySource.set(path.basename(tmpPath), {
          repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
          reason: byContent === true
            ? `boot found an UNARMABLE quarantine latch (${f}) whose content names this repo${atOtherHash}, with real sibling data already covering the key — this is a standalone protective record for the residue itself, never armed under any key`
            : `boot found a CORRUPT/unparsable torn-write quarantine latch (${f}) matching this repo's hash, with real sibling data already covering the key — this is a standalone protective record for the residue itself, never armed under any key`,
          enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
          provenanceUnknown: verified ? undefined : true,
        });
      }
      const list = tmpsToUnlinkByKey.get(key) ?? [];
      list.push(tmpPath);
      tmpsToUnlinkByKey.set(key, list);
      continue;
    }
    if (!verified) {
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable and matches registered repo ${matchedRepo}'s own LEGACY (direct-path) identity, but ${matchedRepo}'s current canonical key ${key} no longer hashes to this file (walked up, or a pre-7673d096 subdir binding) — fail-closed by arming ${key} anyway rather than risk discarding a real quarantine, but this is NOT a verified match for whatever currently owns ${key}; marking provenanceUnknown.`);
    }
    const entry: MergeQuarantineEntry = {
      repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
      reason: byContent === true
        ? `boot found an UNARMABLE quarantine latch (${f}) whose content names this repo${atOtherHash}, with no real sibling data — fail-closed rather than risk discarding a real quarantine`
        : verified
        ? `boot found a CORRUPT/unparsable torn-write quarantine latch (${f}) matching this repo's hash, with no real sibling data — fail-closed rather than risk discarding a real quarantine`
        : `boot found a CORRUPT/unparsable torn-write quarantine latch (${f}) matched only by a legacy (direct-path) identity — ${matchedRepo}'s own direct-path identity matches this file's hash, but its current canonical key no longer does (walked up, or a pre-7673d096 subdir binding); fail-closed by arming its current key (${key}) anyway, but this is NOT a verified match for whatever currently owns it`,
      enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
      provenanceUnknown: verified ? undefined : true,
    };
    // @decision d163aef5 — `matchedRepo` is resolvable (gated above), so this placeholder's own primary
    // arm is tautological too — never diverts `entry`, only ever evicts an illegitimate degraded prior.
    let armed = armCurrentKeyUnlessDegradedCollision(key, entry);
    byRepoKey.set(key, armed);
    // @decision 97cff6db (Follow-up 38032559, finding 1) — mirrors resolveAndArm's own self-reference:
    // give `f` its OWN pending entry, built from the PRE-union `entry`, self-referencing `f` — or
    // clearing the degraded occupant durably unblocks `matchedRepo`. See the decision record.
    if (degradedOccupiedKeys.has(key)) {
      pendingUnresolvedQuarantines.push({
        entry: { ...entry, orphanLatchFiles: [...new Set([...(entry.orphanLatchFiles ?? []), f])] },
        sourceFile: f,
        ...(byContent === true ? {} : { sharedCorruptLatch: true as const }),
      });
    }
    // eslint-disable-next-line no-console
    console.error(byContent === true
      ? `[merge-quarantine] boot-time tmp latch ${f} is UNARMABLE and its content names ${matchedRepo}${atOtherHash} — quarantining THAT named repo${misfiled === true ? ", never the repo the filename hash matches" : ""} (bootWriteLatch may still refuse — see its own log line above/below for why).`
      : `[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable with no real sibling data recovered for registered repo ${matchedRepo} — quarantining THAT repo rather than risk discarding a real quarantine (bootWriteLatch may still refuse — see its own log line above/below for why).`);
    const bootWriteResult1 = bootWriteLatch(key, armed, NO_DROPS);
    if (bootWriteResult1 !== false) {
      armed = bootWriteResult1; // @decision 4e987303 — thread the ADOPTED entry forward
      // @decision 4783df46 (CR MAJOR) — delete the now-superseded corrupt tmp `f` immediately, never
      // deferred (unlike the json site's stale source, `f`'s pid-suffixed name can't collide with
      // another key's write target this pass) — see the decision record for the leak this closes.
      if (!deleteSourceLatchIfSuperseded(f, armed, key)) {
        const folded: MergeQuarantineEntry = { ...armed, orphanLatchFiles: [...new Set([...(armed.orphanLatchFiles ?? []), f])] };
        replaceEntryEverywhere(byRepoKey, armed, folded);
        const bootWriteResult2 = bootWriteLatch(key, folded, NO_DROPS);
        if (bootWriteResult2 === false) {
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] could not re-persist ${folded.repoPath} after its own superseded corrupt tmp (${f}) failed to unlink — it stays on disk, UNTRACKED by this entry's own bookkeeping in THIS process; a restart may re-arm this quarantine from it.`);
        } else {
          armed = bootWriteResult2;
        }
      }
    } else {
      // @decision 97cff6db (Follow-up 38032559, item 4) — degraded-occupied is NOT the "will not
      // survive" case: finding 1's self-reference means `f` re-derives enforcement next boot regardless.
      // eslint-disable-next-line no-console
      console.error(degradedOccupiedKeys.has(key)
        ? `[merge-quarantine] fail-closed quarantine for ${matchedRepo} (matched-corrupt tmp latch ${f}) could NOT be durably written this boot because its key is degraded-occupied — this is EXPECTED and recoverable: ${f} itself (left untouched, self-referenced) re-derives the same enforcement on the next boot without this process's own in-memory state.`
        : `[merge-quarantine] fail-closed quarantine for ${matchedRepo} (matched-corrupt tmp latch ${f}) could NOT be durably persisted this boot — it will NOT survive another restart until this is fixed.`);
    }
  }

  // Resolve every ANCESTOR-TIER deferred corrupt tmp — Site C's own twin of the `.json` loop above:
  // ALWAYS a pure pending-divert, never folded into another key's unlink list (an ancestor-walk match is
  // never proof of ownership). The tmp is left untouched; a later genuine query graduates it normally.
  for (const { f, matchedRepo } of deferredAncestorCorruptTmps) {
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] boot-time tmp latch ${f} is CORRUPT/unparsable and its filename hash matches an ANCESTOR-walk key for registered repo ${matchedRepo} — never a verified identity for ${matchedRepo} itself; keeping the tmp AS WRITTEN and deferring enforcement to a lazy re-resolve on first query.`);
    const entry: MergeQuarantineEntry = {
      repoPath: matchedRepo, branch: PLACEHOLDER_BRANCH_CORRUPT,
      reason: `boot found a CORRUPT/unparsable torn-write quarantine latch (${f}) whose hash matches an ancestor-walk key ${matchedRepo}'s own resolution would produce — fail-closed rather than risk discarding a real quarantine, but not a verified identity and never armed under any walked-up key`,
      enteredAt: Date.now(), tokens: [randomUUID()], placeholder: true,
    };
    pendingUnresolvedQuarantines.push({ entry, sourceFile: f, sharedCorruptLatch: true });
  }

  // @decision 8bff3cae — resolve every deferred stale-key candidate only NOW, with
  // every OTHER kind of arm already settled and before any migrate-pass write below — see the decision
  // record for why this exact point (an occupied key is left to its own owner; an unclaimed one is armed).
  for (const { currentKey, staleKey } of staleKeyRetentionCandidates) {
    if (byRepoKey.has(staleKey)) continue;
    const occupant = byRepoKey.get(currentKey);
    if (!occupant) continue;
    const armed = armKeyUnlessDegradedCollision(staleKey, occupant, false);
    if (armed !== undefined) byRepoKey.set(currentKey, armed);
  }

  // @decision 4480b077 (round 3) — WRITE-ALL then DELETE-ALL, never interleaved per key: a stale migrate
  // SOURCE for one key can physically be a DIFFERENT key's own write TARGET (`writeTargetsThisPass`
  // itself is now declared earlier, above the deferred-corrupt-tmp loop — round 3, minor 4).

  // @decision da716192 — a NAMED residual (CR round 3, item #7; follow-up 5669cb78): a basename that
  // isn't migrating this boot AND no longer exists on disk is a reference superseded by some EARLIER
  // boot this one never saw. Logged, never stripped — a drop on absence alone is unsafe (card 6a098eb1).
  const warnDanglingOrphanRefsNotMigratingThisBoot = (entry: MergeQuarantineEntry): void => {
    for (const f of entry.orphanLatchFiles ?? []) {
      if (allMigratingSources.has(f)) continue; // the strip below (or 9c3b023a's) already handles this one
      if (fs.existsSync(path.join(MERGE_QUARANTINE_DIR, f))) continue; // still a real, live reference
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] ${entry.repoPath}'s own orphanLatchFiles references ${f}, which does not exist on disk and is not migrating anywhere this boot — a known residual (card 5669cb78): some EARLIER boot superseded it in a way this one never observed, so nothing strips it. If this repeats across boots, investigate.`);
    }
  };

  // @decision da716192 — CROSS-KEY strip, BEFORE PHASE 1a/3 write/delete a single byte: 9c3b023a's own
  // PHASE 1a strip (below) only ever consults the CURRENT key's own `sources`, never a key that isn't
  // itself a migrate target this pass. See the decision record for the dangling-ref repro this closes.
  for (const [key, entry] of byRepoKey) {
    // The residual warning applies to EVERY entry, including an ordinary migrate target (PHASE 1a's own
    // strip only ever subtracts THAT key's own `sources` — a DIFFERENT, already-gone orphan reference
    // embedded in the same JSON is carried forward untouched, same residual as any other entry here).
    warnDanglingOrphanRefsNotMigratingThisBoot(entry);
    // An ORDINARY (non-degraded) migrate-target key is fully handled by PHASE 1a's own 9c3b023a strip
    // below — skip it here. A DEGRADED-OCCUPIED migrate target is NOT: PHASE 1b only ever ADDS sources to
    // the occupant's orphanLatchFiles (never strips), so it must still go through this pass too.
    if (migratedSourcesByKey.has(key) && !degradedOccupiedKeys.has(key)) continue;
    if (!entry.orphanLatchFiles?.some((f) => allMigratingSources.has(f))) continue;
    const stripped: MergeQuarantineEntry = { ...entry, orphanLatchFiles: entry.orphanLatchFiles.filter((f) => !allMigratingSources.has(f)) };
    // @decision da716192 — live occupancy, captured BEFORE replaceEntryEverywhere, never `stripped.armedKeys`
    // alone (8db913e2/6be6c9ff/c52b290e): a re-pointed multi-key twin can carry no armedKeys of its own.
    const liveKeys = liveArmedKeysOf(entry, byRepoKey);
    replaceEntryEverywhere(byRepoKey, entry, stripped);
    // @decision da716192 — thread the ADOPTED value through every key (4e987303's first "Do not"): the
    // SAME pre-loop `stripped` for every key, discarding bootWriteLatch's return, can strand a dual-armed
    // bystander's second key's own merged tokens out of memory.
    let cur: MergeQuarantineEntry = stripped;
    for (const writeKey of liveKeys) {
      // A degraded-occupied key is unconditionally refused by bootWriteLatch itself, a migrate-target key
      // is written by PHASE 1a/1b below, and an UNRESOLVABLE entry's own write is refused too (matches the
      // allBootWriteTargets registration's own gate) — never attempt any of the three here; the in-memory
      // strip above already covers all three (no disk write for any of them, same as bootWriteLatch would
      // refuse, or would never have anticipated in the first place).
      if (migratedSourcesByKey.has(writeKey) || degradedOccupiedKeys.has(writeKey) || !isRepoPathCurrentlyResolvable(cur.repoPath)) continue;
      // @decision da716192 (CR round 3, item #2) — pass `allMigratingSources` as the drop set, not bare
      // NO_DROPS: a MARKED bystander's own reconcile (`reconcileMarkedBasenameBeforeWrite`, 4e987303 M1)
      // unions orphanLatchFiles from whatever is STILL on disk — without this, it would union O right
      // back in from the stale bytes this very write is about to supersede.
      const result = bootWriteLatch(writeKey, cur, { ...NO_DROPS, orphanLatchFiles: allMigratingSources });
      if (result !== false) {
        cur = result;
      } else {
        // @decision da716192 (CR round 3, item #3) — bootWriteLatch's own MARKED reconcile branch already
        // re-points `byRepoKey` to the reconciled entry BEFORE the write itself is attempted (and thus
        // before it can fail) — on a failed write, `cur` must re-sync from the LIVE slot, never stay
        // pinned to the pre-call value, or a later key's own write would silently discard that reconcile.
        cur = byRepoKey.get(writeKey) ?? cur;
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] stripped a now-superseded cross-key migrate-source reference from ${cur.repoPath}'s own orphanLatchFiles but could NOT durably re-persist ${writeKey} — it stays correct in-memory for this process (clear-by-id reads this, never disk), but a future boot may re-read the stale on-disk reference until this entry is next legitimately rewritten.`);
      }
    }
    if (cur !== stripped) replaceEntryEverywhere(byRepoKey, stripped, cur);
  }
  // @decision da716192 (Lead ruling) — a PENDING bystander (unresolvable THIS boot — an unmounted drive,
  // an unsynced folder) can carry the identical dangling cross-reference; strip it IN MEMORY too, never a
  // disk write (a pending entry has no key of its own to write through). Never strip a pending entry's own
  // self-reference (`p.sourceFile`), even if it happens to also be a migrating source elsewhere.
  for (const p of pendingUnresolvedQuarantines) {
    warnDanglingOrphanRefsNotMigratingThisBoot(p.entry);
    if (!p.entry.orphanLatchFiles?.some((f) => f !== p.sourceFile && allMigratingSources.has(f))) continue;
    // @decision da716192 (CR round 3, item #6) — route through replaceEntryEverywhere, never a bare
    // `p.entry = {...}` assignment: it already scans `pendingUnresolvedQuarantines` by VALUE (never just
    // the one wrapper `p`), so a DIFFERENT pending wrapper sharing this exact entry object (the same
    // shared-identity shape `fd189d91`/`97cff6db` round 5 already established for a degraded divert) is
    // kept in sync too, instead of only the one this loop happened to iterate onto.
    const strippedPending: MergeQuarantineEntry = { ...p.entry, orphanLatchFiles: p.entry.orphanLatchFiles.filter((f) => f === p.sourceFile || !allMigratingSources.has(f)) };
    replaceEntryEverywhere(byRepoKey, p.entry, strippedPending);
  }

  // PHASE 1a — migrate-pass WRITES. Every at-risk key's safety-tmp was ALREADY written (and fsync'd,
  // and the directory fsync'd) by the dedicated phase above, BEFORE this loop (or any other write in
  // this function) could run — this loop only attempts the real write and cleans up on success.
  // Degraded-occupied keys are folded, never written, in phase 1b below.
  for (const [key, sources] of migratedSourcesByKey) {
    if (degradedOccupiedKeys.has(key)) continue; // handled in phase 1b below
    if (writeOutcomesByKey.has(key)) continue; // already marked failed above (its own safety-tmp write failed)
    let unionEntry = byRepoKey.get(key);
    if (!unionEntry) continue; // defensive — every key here was armed into byRepoKey above
    // @decision 9c3b023a — strip every `sources` member from the LIVE union's own `orphanLatchFiles`
    // here, caller-side, never relying on `bootWriteLatch`'s own `dropped` param alone — that param is a
    // no-op on an UNMARKED key. See the decision record for the dangling-ref repro this closes.
    if (unionEntry.orphanLatchFiles?.some((f) => sources.includes(f))) {
      const stripped = { ...unionEntry, orphanLatchFiles: unionEntry.orphanLatchFiles.filter((f) => !sources.includes(f)) };
      replaceEntryEverywhere(byRepoKey, unionEntry, stripped);
      unionEntry = stripped;
    }
    // @decision 4e987303 (round 3, M1) — the PASS1-migrate read loop already stripped EVERY one of
    // `sources` from this entry's own `orphanLatchFiles` (a6fa60e2) — drop them here too, or a marked
    // key's own disk union resurrects a dangling self-reference to a file this pass is about to delete.
    const writeResult = bootWriteLatch(key, unionEntry, { ...NO_DROPS, orphanLatchFiles: new Set(sources) });
    const succeeded = writeResult !== false;
    // @decision 4e987303 (round 3, m3) — only `succeeded` is stored; `bootWriteLatch`/`writeLatchAndAdopt`
    // already re-point `byRepoKey` itself on success, and PHASE 3 now reads that LIVE — see its own doc.
    writeOutcomesByKey.set(key, { succeeded });
    if (succeeded) {
      const safetyTmpPath = safetyTmpPathByKey.get(key);
      if (safetyTmpPath) {
        try { fs.unlinkSync(safetyTmpPath); } catch { /* best-effort — a leftover safety tmp beside a good final write is harmless; the recovery pass unions+cleans it up next boot otherwise */ }
        safetyTmpPathByKey.delete(key);
      }
    }
  }

  // PHASE 1b — migrate-pass DEGRADED-OCCUPIED fold (never written). Mirrors 4480b077's own shape, plus
  // card 97cff6db's own addition: each migrating source now ALSO gets its own pendingUnresolvedQuarantines
  // entry, independent of the degraded occupant's own divert.
  for (const [key, sources] of migratedSourcesByKey) {
    if (!degradedOccupiedKeys.has(key)) continue; // handled in phase 1a above
    // @decision 4480b077 (round 3) — fold every migrating source into the shared in-memory union's
    // own orphanLatchFiles (no disk write) so a human's ordinary clear sweeps them too — else a
    // cleared repo's own stale source survives untouched and resurrects its quarantine later.
    const occupant = byRepoKey.get(key);
    if (occupant) {
      const folded: MergeQuarantineEntry = { ...occupant, orphanLatchFiles: [...new Set([...(occupant.orphanLatchFiles ?? []), ...sources])] };
      // @decision 97cff6db (finding 1b + Minor 2) / fd189d91 — ONE call re-points BOTH byRepoKey (every
      // key `occupant` was armed under) AND any earlier pending divert of this same object, never two
      // separate hand-rolled loops. See the decision record for the double-report repros this closes.
      replaceEntryEverywhere(byRepoKey, occupant, folded);
      // @decision 97cff6db (round 4, G1) — if Phase 0 secured this key's sources in a safety-tmp (a
      // collision with a sibling's own write target this pass), protect THAT uniquely-named residue
      // instead of each raw sourceFile, which can be exactly that sibling's own already-overwritten target.
      const safetyTmpPath = safetyTmpPathByKey.get(key);
      if (safetyTmpPath) {
        const protectiveSourceFile = path.basename(safetyTmpPath);
        if (!pendingUnresolvedQuarantines.some((p) => p.sourceFile === protectiveSourceFile)) {
          // @decision 97cff6db (round 5) — self-reference protectiveSourceFile in the pushed entry's own
          // orphanLatchFiles too, mirroring L1896's recovery-loop self-reference — a bare pending
          // reference's sourceFile alone is NOT enough; see the decision record's round-5 repro.
          const protectiveEntry = sourcesOnlyUnion(sources) ?? folded;
          pendingUnresolvedQuarantines.push({
            entry: { ...protectiveEntry, orphanLatchFiles: [...new Set([...(protectiveEntry.orphanLatchFiles ?? []), protectiveSourceFile])] },
            sourceFile: protectiveSourceFile,
          });
        }
      } else {
        // No collision this pass — every raw source is still exclusively this key's own stale data;
        // protect each directly (round 1/round 3's own fix, unchanged for the non-colliding case).
        for (const sourceFile of sources) {
          if (!pendingUnresolvedQuarantines.some((p) => p.sourceFile === sourceFile)) {
            // @decision 97cff6db — the ORIGINAL, standalone entry (never `folded`): `folded`'s own
            // `repoPath` is whichever side's union happened to win, so a clear of THAT side would match
            // and sweep this reference away too — see the decision record for the exact repro this avoids.
            pendingUnresolvedQuarantines.push({ entry: originalEntryBySource.get(sourceFile) ?? folded, sourceFile });
          }
        }
      }
    }
    // eslint-disable-next-line no-console
    console.warn(`[merge-quarantine] boot found ${sources.length} migrating latch(es) (${sources.join(", ")}) resolving to a key that is ALSO occupied by a DIFFERENT, currently-unresolvable entry's own trusted resolvedKey — refusing to write/overwrite that entry's own backing file. Every migrating source is folded into the shared union's own orphanLatchFiles AND given its own pending reference (never deleted, never written) so a human's ordinary clear of EITHER side sweeps/protects correctly; both sides stay enforced in-memory until the collision resolves itself (the degraded entry remounts) or a human clears the shared union.`);
  }

  // PHASE 2 — PASS 1b's own tmp-promotion WRITES, sharing writeTargetsThisPass with phase 1a above (card
  // 97cff6db finding 1a: this write used to consult neither writeTargetsThisPass NOR migratedSourcesByKey
  // at all, so it could silently clobber a migrate source some OTHER key still needed). Runs BEFORE
  // either pass's own DELETE step (phase 3 below), so both passes' writes are fully known before either
  // decides what is safe to delete.
  for (const [key, tmps] of tmpsToUnlinkByKey) {
    // @decision 4480b077 (round 2) — same guard as the migrate pass above: never write/overwrite a key a
    // degraded entry's own trusted resolvedKey occupies.
    if (degradedOccupiedKeys.has(key)) {
      // @decision 97cff6db — same pending-reference protection as phase 1b's own degraded-occupied fold,
      // and the SAME reason it must be each tmp's own standalone entry, never the shared occupant.
      const occupant = byRepoKey.get(key);
      if (occupant) {
        for (const tmpPath of tmps) {
          const sourceFile = path.basename(tmpPath);
          if (!pendingUnresolvedQuarantines.some((p) => p.sourceFile === sourceFile)) {
            // @decision 97cff6db (Follow-up 38032559, finding 1b) — round 5's own rule, mirrored here:
            // self-reference `sourceFile` into orphanLatchFiles too — sweepTmpResidueForHashIfUnreferenced
            // reads only that field, never a bare pending `sourceFile`.
            const protectiveEntry = originalEntryBySource.get(sourceFile) ?? occupant;
            pendingUnresolvedQuarantines.push({
              entry: { ...protectiveEntry, orphanLatchFiles: [...new Set([...(protectiveEntry.orphanLatchFiles ?? []), sourceFile])] },
              sourceFile,
            });
          }
        }
      }
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] recovered ${tmps.length} torn-write tmp(s) resolving to a key that is ALSO occupied by a DIFFERENT, currently-unresolvable entry's own trusted resolvedKey — refusing to promote/overwrite that entry's own backing file. Every tmp is left AS WRITTEN and given its own pending reference; investigate the collision before this can recover durably.`);
      continue;
    }
    const unionEntry = byRepoKey.get(key);
    if (!unionEntry) continue; // defensive — every key here was armed into byRepoKey above
    if (!isRepoPathCurrentlyResolvable(unionEntry.repoPath)) {
      // @decision 7673d096 — promote a recovered tmp to its FRESH final path only when the path itself
      // currently resolves; leave every tmp AS WRITTEN rather than promote to an unverifiable location.
      // eslint-disable-next-line no-console
      console.warn(`[merge-quarantine] recovered ${tmps.length} torn-write tmp(s) for ${unionEntry.repoPath} but could NOT verify its key — the path does not currently resolve on disk — leaving every tmp AS WRITTEN.`);
      continue;
    }
    // @decision 1e739f4a — never overwrite an ALREADY-INFORMATIVE
    // `unionEntry.resolvedKey` with the self-referential promote key: that durably drops a genuine
    // cross-repo dual-arm the instant any tmp residue for this key is promoted, even when nothing was wrong.
    let armedForWrite: MergeQuarantineEntry = isInformativeKey(unionEntry, key) ? unionEntry : { ...unionEntry, resolvedKey: key };
    // @decision 54054c01 / fd189d91 — replace at EVERY key `unionEntry` was armed under (never just
    // `key`), AND re-point any pending reference to it — a dual-armed (stale-resolvedKey) tmp's other
    // slot double-reports via the identity-keyed de-dupe below otherwise.
    replaceEntryEverywhere(byRepoKey, unionEntry, armedForWrite);
    // @decision 97cff6db — NO safety-tmp here, deliberately: this key's OWN surviving tmp(s) already
    // ARE its durable backup (never deleted until this promote succeeds) — a second copy would be
    // redundant and would cost every ordinary recovery an extra open several existing tests count on.
    // SELF-HEALING: the content was durable (fsync'd) before any crash — promote the union to its proper
    // final name, then drop every contributing tmp — but ONLY once that promote actually succeeds (Code
    // Review of eae23ebe): unlinking unconditionally could delete the only durable copy while leaving NO
    // final behind, if the promote itself fails (EMFILE/EACCES/disk, or bootWriteLatch's own refusal). A
    // failed promote still leaves the recovered union ACTIVE in-process for THIS boot; the surviving tmps
    // (this key's own durable backup regardless — a safety-tmp here would be redundant, see above) are
    // what let the NEXT boot recover it too.
    // @decision 4e987303 (round 3, m2) — thread the result for real, same as every other site, even
    // though `armedForWrite` is only ever read for `.repoPath` afterward (which never changes across a
    // reconcile) — consistency, and so no future edit here can silently copy the discard pattern.
    const tornWriteResult = bootWriteLatch(key, armedForWrite, NO_DROPS);
    if (tornWriteResult !== false) {
      armedForWrite = tornWriteResult;
      for (const tmpPath of tmps) {
        try { fs.unlinkSync(tmpPath); } catch { /* best-effort — a leftover tmp beside a good final write is harmless */ }
      }
      // eslint-disable-next-line no-console
      console.log(`[merge-quarantine] recovered a torn-write quarantine latch (${tmps.length} tmp file(s)) for ${armedForWrite.repoPath} at boot — the crash landed between fsync and rename; re-armed as the full union.`);
    } else {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] recovered torn-write latch(es) for ${armedForWrite.repoPath} but could NOT durably re-persist the union under its final name — every tmp is left IN PLACE so the next boot can still recover it.`);
    }
  }

  // PHASE 3 — migrate-pass DELETES, now that writeTargetsThisPass reflects BOTH write passes above.
  // @decision 4e987303 (round 3, m3) — read `byRepoKey` LIVE here, never `outcome`'s own stored snapshot
  // (a LATER write between PHASE 1a and here can make it stale). See the decision record.
  for (const [key, sources] of migratedSourcesByKey) {
    const outcome = writeOutcomesByKey.get(key);
    if (!outcome) continue; // degraded-occupied (folded above) or missing union — nothing to delete
    const { succeeded } = outcome;
    const unionEntry = byRepoKey.get(key);
    if (!unionEntry) {
      // Defensive — `evictPriorFromKey` DOES delete a `byRepoKey` slot outright, but only from inside
      // `armKeyUnlessDegradedCollision`, which runs during PASS 1 — long before PHASE 1a (where this
      // key first entered `migratedSourcesByKey`) or PHASE 3 (here) ever run. So this should never fire
      // for a key PASS 1 already migrated. If it somehow does, there is no live entry left to fold a
      // delete-failure or a stale filename into — leave every one of `sources` AS WRITTEN (fail-closed,
      // same posture as every other "cannot proceed safely" branch in this function) rather than guess.
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] PHASE 3 found no live byRepoKey entry for migrate key ${key} (sources: ${sources.join(", ")}) — this should be unreachable; leaving every source AS WRITTEN rather than guessing.`);
      continue;
    }
    if (succeeded) {
      // @decision c870618c — fold any per-source unlink failure into orphanLatchFiles and re-persist,
      // mirroring consumeMatchedPendingsIntoArmedEntry's own success-branch fold, now for N sources.
      const failedToDelete: string[] = [];
      for (const sourceFile of sources) {
        // @decision 4480b077 (round 3, CRITICAL) — never delete a source whose basename is ALSO a write
        // target EITHER pass just wrote to this boot for a DIFFERENT key — it is that other key's own
        // freshly written latch now, not stale residue, even though it started this pass as our own leftover.
        if (writeTargetsThisPass.has(sourceFile)) {
          // eslint-disable-next-line no-console
          console.warn(`[merge-quarantine] migrate source ${sourceFile} for key ${key} is ALSO a write target this pass wrote to for a DIFFERENT key — refusing to delete it (would destroy that other key's freshly-written latch). Left AS WRITTEN; this repo's own entry already migrated correctly under its own key.`);
          continue;
        }
        if (!deleteSourceLatchIfSuperseded(sourceFile, unionEntry, key)) failedToDelete.push(sourceFile);
      }
      if (failedToDelete.length > 0) {
        const folded: MergeQuarantineEntry = { ...unionEntry, orphanLatchFiles: [...new Set([...(unionEntry.orphanLatchFiles ?? []), ...failedToDelete])] };
        replaceEntryEverywhere(byRepoKey, unionEntry, folded); // fd189d91 — also re-points any pending reference
        if (bootWriteLatch(key, folded, NO_DROPS) === false) {
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] migrated ${folded.repoPath} but could NOT re-persist it after ${failedToDelete.length} stale source file(s) (${failedToDelete.join(", ")}) failed to unlink — those file(s) stay on disk, UNTRACKED by this entry's own bookkeeping in THIS process; a restart may re-arm this quarantine from them (fail-closed, never open, but investigate the unlink failure).`);
        }
      }
    } else {
      // @decision a6fa60e2 — fold every old filename into orphanLatchFiles, or a raw clear-by-id of any
      // of their stale hashes deletes this entry's only durable copy as an "unowned" orphan.
      //
      // @decision 882d6cff (round 2) — EXCLUDE this key's own write target (mirrors
      // consumeMatchedPendingsIntoArmedEntry's `f !== freshWriteTarget`): Site A can feed a source equal
      // to its own target, and folding that into its own orphanLatchFiles would self-reference.
      const freshWriteTarget = path.basename(quarantinePathFor(unionEntry.repoPath));
      const toFold = sources.filter((f) => f !== freshWriteTarget);
      const folded: MergeQuarantineEntry = { ...unionEntry, orphanLatchFiles: [...new Set([...(unionEntry.orphanLatchFiles ?? []), ...toFold])] };
      replaceEntryEverywhere(byRepoKey, unionEntry, folded); // fd189d91 — also re-points any pending reference
      // @decision 97cff6db — "left in place so nothing is lost" is FALSE if a sibling's write this pass
      // already overwrote one of these filenames; the safety-tmp written BEFORE any such write is what
      // actually survives. See the decision record.
      const safetyTmpPath = safetyTmpPathByKey.get(key);
      const safetyNote = safetyTmpPath
        ? ` A durable safety-tmp residue for this key's own data survives at ${path.basename(safetyTmpPath)} regardless of what happens to those old file(s) next — the next boot's own safety-tmp recovery pass re-persists it.`
        : "";
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] could not durably persist ${folded.repoPath}'s migrated latch under its new key — the OLD file(s) (${toFold.join(", ")}) are left as written, but may already have been overwritten by a DIFFERENT key's own successful write earlier in this same pass.${safetyNote} A later boot can retry the migration.`);
    }
  }

  // PASS 2 — an unmatched-corrupt (orphan) latch must end up referenced by EVERY registered repo's entry,
  // so the human clear route can eventually delete it once nothing references it any more (round 7, M2).
  // A repo with NO entry from PASS 1 gets a fresh fail-closed entry, exactly as before. A repo that ALREADY
  // has its OWN real (valid) entry from PASS 1 keeps that data UNCHANGED (round 7 cheap-minor: never
  // clobber a repo's genuine data) but still gets the orphan filename(s) MERGED into its OWN
  // `orphanLatchFiles` and re-persisted — round 7 M2 RESIDUAL: the first cut of this fix instead `continue`d
  // past any repo with valid data, so if EVERY registered repo already had its own valid latch when an
  // orphan was found, NOTHING ever referenced the orphan, no clear could ever delete it, and the next boot
  // re-quarantined everything all over again — the exact same trap M2 exists to close, reachable through a
  // different door.
  if (orphanFilenames.length > 0) {
    const orphanPaths = orphanFilenames.map((f) => path.join(MERGE_QUARANTINE_DIR, f));
    const reason = `boot found ${orphanFilenames.length} CORRUPT/unparsable quarantine latch(es) matching NO registered repo (${orphanReasonParts.join("; ")})`;
    // eslint-disable-next-line no-console
    console.error(`[merge-quarantine] ${reason} — orphan file(s): ${orphanPaths.join(", ")} — every registered repo's entry now references it (fail-closed for one with no entry of its own, ADDED to the real data of one that already has one) so clearing ALL of them (POST /internal/merge-quarantine/clear) deletes the orphan file(s) once nothing else references them.`);
    for (const repoPath of registeredRepoPaths) {
      const key = canonicalRepoLockKey(repoPath);
      const existing = byRepoKey.get(key);
      if (existing) {
        // Keep this repo's REAL data — only ADD the orphan filename(s) it doesn't already carry.
        const mergedOrphans = [...new Set([...(existing.orphanLatchFiles ?? []), ...orphanFilenames])];
        const updated: MergeQuarantineEntry = { ...existing, orphanLatchFiles: mergedOrphans };
        // @decision fd189d91 — `existing` can be dual-armed AND/OR pending-referenced; replace via the
        // shared chokepoint (re-points both), never a bare byRepoKey.set loop. See the decision record.
        replaceEntryEverywhere(byRepoKey, existing, updated);
        // @decision 97cff6db (round 4) — folds in card d163aef5: this site never had a
        // degradedOccupiedKeys/resolvability check of its own — bootWriteLatch now supplies both.
        if (bootWriteLatch(key, updated, NO_DROPS) === false) {
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] could not durably persist the orphan-file reference on ${repoPath}'s existing quarantine this boot — it will NOT survive another restart until this is fixed (see bootWriteLatch's own refusal log, if any, above).`);
        }
        continue;
      }
      const entry: MergeQuarantineEntry = {
        repoPath, branch: PLACEHOLDER_BRANCH_UNRESOLVED,
        reason, enteredAt: Date.now(), tokens: [randomUUID()], orphanLatchFiles: [...orphanFilenames],
        armedKeys: [key], placeholder: true,
      };
      byRepoKey.set(key, entry);
      // @decision 97cff6db (round 4) — folds in card d163aef5 (repro C): same gap as the branch above.
      if (bootWriteLatch(key, entry, NO_DROPS) === false) {
        // eslint-disable-next-line no-console
        console.error(`[merge-quarantine] fail-closed quarantine for ${repoPath} (orphan latch(es) ${orphanFilenames.join(", ")}) could NOT be durably persisted this boot — it will NOT survive another restart until this is fixed (see bootWriteLatch's own refusal log, if any, above).`);
      }
    }
  }

  // @decision 97cff6db (round 2, Lead ruling 2) — recovered SAFETY-TMP residues are ALWAYS unioned into
  // the final for their own key here (never blind-deleted), deleted only once re-persisted durably.
  //
  // @decision 97cff6db (round 4, finding G2) — this write is a boot write site like any other:
  // bootWriteLatch now ALSO supplies the degradedOccupiedKeys check this site never had (round 3's own
  // blockedWriteTargets/resolvability checks it already did are now subsumed into the same chokepoint).
  for (const [f, key] of safetyTmpRecoveryByFile) {
    let unionEntry = byRepoKey.get(key);
    if (!unionEntry) continue; // diverted to pending instead (unresolvable) — nothing to recover here
    // @decision 4e987303 (round 3, M1) — the safety-tmp read loop already stripped `f` from this entry's
    // own `orphanLatchFiles` (fd189d91) — drop it here too, or a marked key's own disk union resurrects
    // a dangling self-reference to a file this pass is about to delete.
    const safetyWriteResult1 = bootWriteLatch(key, unionEntry, { ...NO_DROPS, orphanLatchFiles: new Set([f]) });
    if (safetyWriteResult1 !== false) {
      unionEntry = safetyWriteResult1; // @decision 4e987303 — thread the ADOPTED entry forward
      // @decision 4783df46 (card f118b475) — route through the same protected delete + fold-on-failure
      // the json/tmp sibling sites use (load-bearing per that record's own CR), not a bare best-effort
      // unlink — a genuine non-ENOENT failure must fold `f` into orphanLatchFiles or lose it silently.
      if (!deleteSourceLatchIfSuperseded(f, unionEntry, key)) {
        const folded: MergeQuarantineEntry = { ...unionEntry, orphanLatchFiles: [...new Set([...(unionEntry.orphanLatchFiles ?? []), f])] };
        replaceEntryEverywhere(byRepoKey, unionEntry, folded);
        const safetyWriteResult2 = bootWriteLatch(key, folded, NO_DROPS);
        if (safetyWriteResult2 === false) {
          // eslint-disable-next-line no-console
          console.error(`[merge-quarantine] could not re-persist ${folded.repoPath} after its own superseded SAFETY-TMP residue (${f}) failed to unlink — it stays on disk, UNTRACKED by this entry's own bookkeeping in THIS process; a restart may re-arm/recover it.`);
        } else {
          unionEntry = safetyWriteResult2;
        }
      }
    } else {
      // eslint-disable-next-line no-console
      console.error(`[merge-quarantine] recovered a SAFETY-TMP residue for ${unionEntry.repoPath} but could NOT durably re-persist its union — the residue is left IN PLACE so the next boot can retry.`);
    }
  }

  // An entry may be armed under TWO keys (its current key AND its recorded `resolvedKey`, when they
  // differ) — set `activeQuarantines` under every key, but de-dupe `out` by entry IDENTITY, across BOTH
  // structures in ONE Set, so a caller never sees the same quarantine reported twice.
  //
  // @decision a2f381dc — dedupe across BOTH structures in one Set, never `byRepoKey` alone then
  // concatenated with pending. See the decision record (m-3).
  for (const [key, entry] of byRepoKey) activeQuarantines.set(key, entry);
  return [...new Set([...byRepoKey.values(), ...pendingUnresolvedQuarantines.map((p) => p.entry)])];
}

/** Production entry point — no injection seam reachable through this signature at all. */
export function reenterMergeQuarantinesAtBoot(registeredRepoPaths: string[] = []): MergeQuarantineEntry[] {
  return reenterMergeQuarantinesAtBootImpl(registeredRepoPaths, undefined);
}

/**
 * @decision ef651188 (round 2, nit 3) — TEST-ONLY entry point for the `testOnlyInjectUnprotectedPending`
 * seam. Never imported by `index.ts`; a test exercising the bootWriteLatch backstop calls this instead of
 * {@link reenterMergeQuarantinesAtBoot}, whose own signature cannot accept the injection at all.
 */
export function reenterMergeQuarantinesAtBootTestOnly(
  registeredRepoPaths: string[],
  testOnlyInjectUnprotectedPending: PendingUnresolvedQuarantine[],
): MergeQuarantineEntry[] {
  return reenterMergeQuarantinesAtBootImpl(registeredRepoPaths, testOnlyInjectUnprotectedPending);
}
