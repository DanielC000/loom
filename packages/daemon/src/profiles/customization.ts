import type { Profile, ProfileFieldMerge, ProfileMergeResult } from "@loom/shared";
import { hasMailGrant } from "@loom/shared";
import type { Db } from "../db.js";
import { bundledProfileByName } from "./seed.js";

/**
 * Bundled-profile customization — the profiles analog of skills/store.ts's customization engine, but
 * FIELD-level (profiles are structured DB rows, not text), so node-diff3 does NOT transfer. The three
 * versions per bundled-by-name profile:
 *   mine    = the user's `profiles` row (what sessions resolve) — db.getProfile(id)
 *   base    = the shipped def at the user's last sync (the `base_snapshot` JSON column) ?? shipped
 *   shipped = Loom's current bundled def — bundledProfileByName(name)
 * `name` is the identity match key and is EXCLUDED from the field set (renaming un-bundles a profile,
 * the documented limitation). See `[[Profile Customization]]` in the vault for the full contract.
 */

/**
 * Every writable Profile field (all 15 non-`id` fields), explicitly marked whether it participates in
 * the bundled-profile merge/diff/adopt-reset path. `false` is a DELIBERATE, ANNOTATED exclusion, never
 * a bare omission — `as const satisfies Record<Exclude<keyof Profile, "id">, boolean>` below forces a
 * field newly added to `Profile` to get a reviewed true/false entry here at compile time, instead of
 * silently landing outside the merge set the way `harness` did until card 1059b3b9 fixed it (see that
 * card, and `profiles/validate.ts`'s matching `satisfies` totality check on the return-literal side of
 * the same class of bug).
 */
const MERGEABLE_INCLUSION = {
  role: true,
  description: true,
  allowDelta: true,
  skills: true,
  model: true,
  icon: true,
  browserTesting: true,
  documentConversion: true,
  restrictedTools: true,
  noCommit: true,
  vaultWrite: true,
  // Identity match key — renaming un-bundles a profile (the documented limitation; see this file's
  // header comment). Merging it makes no sense on its own terms, so this is a permanent exclusion —
  // confirmed deliberate (traced to this file's own header comment) at card 1059b3b9, not merely
  // inferred from its absence.
  name: false,
  // DECIDED true — card 6b4d0b45 (lead gen 286). `harness`'s membership in
  // AGENT_FORBIDDEN_PROFILE_KEYS (validate.ts) governs WHO MAY WRITE it, not WHETHER A BUNDLED RESET
  // RESTORES it — those are independent axes, and three of that list's other four members
  // (connections/vaultWrite/capabilities) already reset here, so exclusion was the odd one out, not
  // the rule. "Revert to bundled" states it restores every shipped field; leaving `harness` out was a
  // silent 13-of-14 asymmetry. Reverting also moves toward the safe shipped default ("claude"), never
  // to an arbitrary or possibly-uninstalled vendor binary, so the blast-radius concern that motivated
  // the original exclusion does not apply in the reset direction.
  harness: true,
  // Card 2ef54430: true, and it MUST track `harness` — a reset that restored harness to "claude" while
  // keeping a codexProvider would leave the invalid codex-only-field-on-claude combination validateProfile
  // refuses. Shipped profiles never carry one, so a reset clears it; the 3-way merge protects a user's own
  // endpoint across an adopt (mine != base, shipped == base).
  codexProvider: true,
  // Card dd0f334b: true — shipped profiles never carry a mail allowlist, so a reset clears it (the safe
  // direction); the 3-way merge protects a user's own folder selection across an adopt.
  mailAccess: true,
} as const satisfies Record<Exclude<keyof Profile, "id">, boolean>;

/** The subset of `MERGEABLE_INCLUSION`'s keys marked `true` — derived, not hand-copied, so this can
 *  never itself drift from the map above. */
type MergeableField = {
  [K in keyof typeof MERGEABLE_INCLUSION]: (typeof MERGEABLE_INCLUSION)[K] extends true ? K : never;
}[keyof typeof MERGEABLE_INCLUSION];

export const MERGEABLE_PROFILE_FIELDS = (Object.keys(MERGEABLE_INCLUSION) as (keyof typeof MERGEABLE_INCLUSION)[])
  .filter((k): k is MergeableField => MERGEABLE_INCLUSION[k]);

// Compile-time check that `MergeableField` hasn't silently drifted from today's known 12-field set — a
// wider or narrower union than expected must be caught by the compiler, never left to be re-derived by
// eye. Asserts type equality (mutual assignability, tuple-wrapped so the union doesn't distribute)
// against a hand-written expected union: if `MergeableField` ever gains or loses a member, this fails
// to compile. Positive-controlled by construction — edit either union and the assignment below breaks.
type _ExpectedMergeableField =
  | "role" | "description" | "allowDelta" | "skills" | "model" | "icon"
  | "browserTesting" | "documentConversion" | "restrictedTools" | "noCommit"
  | "vaultWrite" | "harness" | "codexProvider" | "mailAccess";
type _AssertMergeableFieldUnchanged = [MergeableField] extends [_ExpectedMergeableField]
  ? [_ExpectedMergeableField] extends [MergeableField] ? true : never
  : never;
const _mergeableFieldUnionCheck: _AssertMergeableFieldUnchanged = true;
void _mergeableFieldUnionCheck;

// `allowDelta` / `skills` / `connections` are string[]-valued; everything else (but `capabilities`) is a
// scalar/boolean. `capabilities` is object[]-valued and needs its own canonicalization (see fieldEqual).
const ARRAY_FIELDS = new Set<string>(["allowDelta", "skills", "connections"]);
const OBJECT_ARRAY_FIELDS = new Set<string>(["capabilities"]);

/**
 * Per-field equality (per the design):
 *  - scalars/booleans: strict `===`.
 *  - string[] arrays: ATOMIC — compared as normalized (sorted-copy) JSON; the whole array is one field
 *    value, with NO element-level merge. `null` (skills = "all") is a DISTINCT value from `[]`.
 *  - object[] arrays (capabilities): each grant is canonicalized to a key-sorted JSON string first (so
 *    `{slug,connectionId}` and `{connectionId,slug}` compare equal regardless of key order), THEN the
 *    canonical strings are sorted and compared as one array — same ATOMIC, no-element-merge contract.
 */
function fieldEqual(field: string, a: unknown, b: unknown): boolean {
  if (field === "codexProvider") { // single object | null — key-sorted JSON compare
    if (a == null || b == null) return a === b;
    return JSON.stringify(a, Object.keys(a as object).sort()) === JSON.stringify(b, Object.keys(b as object).sort());
  }
  if (field === "mailAccess") { // { folders: {account,path}[] } | null — order-insensitive set compare of folder keys
    if (a == null || b == null) return a === b;
    const keys = (m: unknown) => ((m as { folders: Array<{ account: string; path: string }> }).folders ?? []).map((f) => `${f.account}\u0000${f.path}`).sort();
    // Card 20eee6b2: the send grant is part of the value (its lists are already sorted by checkSendGrant).
    const send = (m: unknown) => JSON.stringify((m as { send?: unknown }).send ?? null);
    return JSON.stringify(keys(a)) === JSON.stringify(keys(b)) && send(a) === send(b);
  }
  if (OBJECT_ARRAY_FIELDS.has(field)) {
    if (a == null || b == null) return a === b;
    const canon = (arr: unknown[]) => arr.map((o) => JSON.stringify(o, Object.keys(o as object).sort())).sort();
    return JSON.stringify(canon(a as unknown[])) === JSON.stringify(canon(b as unknown[]));
  }
  if (ARRAY_FIELDS.has(field)) {
    if (a == null || b == null) return a === b; // null (all) is distinct from [] and from a populated array
    const na = [...(a as string[])].sort();
    const nb = [...(b as string[])].sort();
    return JSON.stringify(na) === JSON.stringify(nb);
  }
  return a === b;
}

/**
 * Normalize a (possibly partial / JSON-parsed) profile to canonical mergeable-field values so all three
 * versions compare like-for-like — undefined booleans → false, undefined description → "", undefined
 * skills → null ("all"). Matches validateProfile / the db round-trip, so `mine` (a db row) is already
 * canonical and `shipped` (a BUNDLED_PROFILES entry, which may omit optional fields) and `base` (parsed
 * JSON) are brought to the same shape.
 */
function normalizeFields(p: Partial<Profile>): Record<MergeableField, unknown> {
  return {
    role: p.role ?? null,
    description: p.description ?? "",
    allowDelta: p.allowDelta ?? [],
    skills: p.skills === undefined ? null : p.skills,
    model: p.model ?? null,
    icon: p.icon ?? null,
    browserTesting: p.browserTesting ?? false,
    documentConversion: p.documentConversion ?? false,
    restrictedTools: p.restrictedTools ?? false,
    noCommit: p.noCommit ?? false,
    // Off-by-default; no bundled profile seeds vaultWrite, so shipped always normalizes to false — the
    // merge rule protects a user's own grant across an "adopt". (connections/capabilities are no longer
    // profile fields — card afe1bc90 — so there is nothing to protect or merge for them.)
    vaultWrite: p.vaultWrite ?? false,
    // DELIBERATELY not normalized like every sibling above (mirrors validate.ts's return-literal
    // comment on the same field): `Profile.harness` is `?: "claude" | "codex"` with NO null member, so
    // absence — not a null — is how "claude" (the shipped default) is expressed.
    harness: p.harness ?? "claude",
    codexProvider: p.codexProvider ?? null, // null = none (also the shape updateProfile needs to CLEAR it)
    mailAccess: hasMailGrant(p.mailAccess) ? p.mailAccess! : null, // null = none (also the shape updateProfile needs to CLEAR it)
  };
}

/**
 * Field-level 3-way merge — apply Loom's shipped delta onto the user's edits using `base` as the common
 * ancestor. For each mergeable field:
 *  - mine == base   → take shipped  (user didn't touch it → accept the update)
 *  - shipped == base → keep mine    (Loom didn't change it → keep the user's value)
 *  - mine == shipped → that value   (convergent; no conflict even if base differs)
 *  - else            → CONFLICT     (all three differ; merged keeps mine pending the user's pick)
 * `clean` ⇔ no conflicts; `merged` carries every field's auto-resolved value (conflict fields left at mine).
 */
export function mergeProfile(
  base: Partial<Profile>,
  mine: Partial<Profile>,
  shipped: Partial<Profile>,
): ProfileMergeResult {
  const nb = normalizeFields(base);
  const nm = normalizeFields(mine);
  const ns = normalizeFields(shipped);
  const merged: Record<string, unknown> = {};
  const conflicts: ProfileFieldMerge[] = [];
  for (const f of MERGEABLE_PROFILE_FIELDS) {
    const bv = nb[f];
    const mv = nm[f];
    const sv = ns[f];
    if (fieldEqual(f, mv, bv)) merged[f] = sv; // user didn't touch → take shipped
    else if (fieldEqual(f, sv, bv)) merged[f] = mv; // Loom didn't change → keep mine
    else if (fieldEqual(f, mv, sv)) merged[f] = mv; // convergent
    else {
      merged[f] = mv; // conflict: keep mine pending the user's wholesale mine-vs-shipped pick
      conflicts.push({ field: f, mine: mv, base: bv, shipped: sv });
    }
  }
  return { clean: conflicts.length === 0, merged: merged as Partial<Profile>, conflicts };
}

/** The three normalized versions for a bundled-by-name profile; null if the id is unknown or not bundled. */
function threeVersions(
  db: Db,
  id: string,
): { base: Partial<Profile>; mine: Profile; shipped: Omit<Profile, "id"> } | null {
  const mine = db.getProfile(id);
  if (!mine) return null;
  const shipped = bundledProfileByName(mine.name);
  if (!shipped) return null; // user-created / renamed away — not a bundled-by-name profile
  const snap = db.getProfileBaseSnapshot(id);
  const base: Partial<Profile> = snap ? (JSON.parse(snap) as Partial<Profile>) : shipped; // missing → shipped
  return { base, mine, shipped };
}

/**
 * Whether profile `id` still equals its OWN stored seed snapshot on every mergeable field (the same
 * normalize/compare `profileCustomizationState` uses), independent of whether a bundled definition for its
 * name still ships. False when the profile or its snapshot is missing (callers treat that as "customized").
 * Used by the retired-Operator migration (card 7f6c1cbb), whose bundled definition no longer exists.
 */
export function profileEqualsOwnBaseSnapshot(db: Db, id: string): boolean {
  const mine = db.getProfile(id);
  const snap = db.getProfileBaseSnapshot(id);
  if (!mine || !snap) return false;
  const nb = normalizeFields(JSON.parse(snap) as Partial<Profile>);
  const nm = normalizeFields(mine);
  return MERGEABLE_PROFILE_FIELDS.every((f) => fieldEqual(f, nm[f], nb[f]));
}

/**
 * The computed customization state surfaced on list/get for a profile — `bundled` for every profile,
 * `customized`/`updateAvailable` ONLY for bundled-by-name ones (NEVER persisted). A user-created profile
 * returns `{ bundled: false }` (no flags), exactly like a non-bundled skill.
 */
export function profileCustomizationState(
  db: Db,
  id: string,
): { bundled: boolean; customized?: boolean; updateAvailable?: boolean } {
  const v = threeVersions(db, id);
  if (!v) return { bundled: false };
  const nb = normalizeFields(v.base);
  const nm = normalizeFields(v.mine);
  const ns = normalizeFields(v.shipped);
  const customized = MERGEABLE_PROFILE_FIELDS.some((f) => !fieldEqual(f, nm[f], nb[f]));
  const updateAvailable = MERGEABLE_PROFILE_FIELDS.some((f) => !fieldEqual(f, nb[f], ns[f]));
  return { bundled: true, customized, updateAvailable };
}

/** True iff a shipped update is available (base != shipped) for a bundled-by-name profile — the adopt/preview guard. */
export function profileUpdateAvailable(db: Db, id: string): boolean {
  const v = threeVersions(db, id);
  if (!v) return false;
  const nb = normalizeFields(v.base);
  const ns = normalizeFields(v.shipped);
  return MERGEABLE_PROFILE_FIELDS.some((f) => !fieldEqual(f, nb[f], ns[f]));
}

/**
 * The shipped values for every MERGEABLE field, normalized so an optional field a bundled def OMITS
 * still gets a concrete, defined value instead of being absent from the patch — the reset-to-bundled
 * analog of what `adoptProfileUpdate` already gets for free via `mergeProfile`'s own `ns[f]` lookups.
 * Exported for `resetProfileToBundled` (seed.ts, card 11c3dc70) so BOTH bundled-profile write paths
 * derive "what does every shipped field resolve to" from this ONE normalization, instead of reset's
 * former raw `{ ...bundled }` spread (which silently left an omitted optional field's column untouched —
 * `db.updateProfile` treats an absent key as "leave as-is") disagreeing with adopt about what "every
 * shipped field" means.
 */
export function normalizedShippedFields(shipped: Omit<Profile, "id">): Partial<Profile> {
  return normalizeFields(shipped) as Partial<Profile>;
}

/** Preview the field-level adopt-update merge for a bundled-by-name profile. null if not bundled-by-name. */
export function previewProfileMerge(db: Db, id: string): ProfileMergeResult | null {
  const v = threeVersions(db, id);
  if (!v) return null;
  return mergeProfile(v.base, v.mine, v.shipped);
}

/**
 * "What shipped changed" since the user's last sync: the base→shipped field changes (each entry carries
 * mine/base/shipped for the UI). null if not a bundled-by-name profile.
 */
export function profileUpdateDiff(db: Db, id: string): { changed: ProfileFieldMerge[] } | null {
  const v = threeVersions(db, id);
  if (!v) return null;
  const nb = normalizeFields(v.base);
  const nm = normalizeFields(v.mine);
  const ns = normalizeFields(v.shipped);
  const changed: ProfileFieldMerge[] = [];
  for (const f of MERGEABLE_PROFILE_FIELDS) {
    if (!fieldEqual(f, nb[f], ns[f])) changed.push({ field: f, mine: nm[f], base: nb[f], shipped: ns[f] });
  }
  return { changed };
}

/** A per-field resolution for an adopt with conflicts: pick the user's value or the shipped value, wholesale. */
export type ProfileFieldResolution = "mine" | "shipped";

/**
 * Adopt the shipped update NON-DESTRUCTIVELY: apply the field-level merge (auto-resolved fields + the
 * user's per-conflict resolutions) and ADVANCE base := shipped. NEVER auto-applied — the REST layer
 * calls this only on explicit user action, guarded to updateAvailable. Outcomes:
 *  - { ok: true } — applied; base advanced (updateAvailable now clears).
 *  - reason "not-bundled" → 404; "no-update" → 409; "unresolved" (+ the field names) → 409 (the user
 *    must supply a mine/shipped choice for each conflict field, mirroring the skills adopt-needs-content 409).
 */
export function adoptProfileUpdate(
  db: Db,
  id: string,
  resolutions: Record<string, ProfileFieldResolution>,
): { ok: true } | { ok: false; reason: "not-bundled" | "no-update"; unresolved?: undefined } | { ok: false; reason: "unresolved"; unresolved: string[] } {
  const v = threeVersions(db, id);
  if (!v) return { ok: false, reason: "not-bundled" };
  if (!profileUpdateAvailable(db, id)) return { ok: false, reason: "no-update" };
  const merge = mergeProfile(v.base, v.mine, v.shipped);
  const ns = normalizeFields(v.shipped);
  const patch: Record<string, unknown> = { ...merge.merged }; // auto-resolved fields (conflicts at mine)
  const unresolved: string[] = [];
  for (const c of merge.conflicts) {
    const choice = resolutions[c.field];
    if (choice !== "mine" && choice !== "shipped") {
      unresolved.push(c.field);
      continue;
    }
    patch[c.field] = choice === "shipped" ? ns[c.field as MergeableField] : c.mine; // wholesale field pick
  }
  if (unresolved.length) return { ok: false, reason: "unresolved", unresolved };
  db.updateProfile(id, patch as Partial<Profile>, "an adopted bundled update");
  db.setProfileBaseSnapshot(id, JSON.stringify(v.shipped)); // base = shipped: the update is now adopted
  return { ok: true };
}
