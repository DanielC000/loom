// Decides whether a pending Profile save needs a pre-save grant confirm, and what that confirm says.
// JSX-free so test/profile-grant-reach.mjs imports the real planner; Profiles.tsx imports the SAME
// function (mirrors lib/endpointAllowlist.ts + test/endpoint-allowlist.mjs).
//
// The key list and both computations come from @loom/shared — the SAME ones the daemon uses to record the
// audit event — so the pre-save preview and the durable record cannot disagree about what was granted or
// whom it reached.
//
// @decision 3c4e0df6 — fail CLOSED: "not loaded" (null) and "nobody bound" (an empty array) are DIFFERENT
// states that must never collapse — treating an unloaded list as empty skips the prompt and saves a
// trust-boundary widening silently. Never pass `query.data ?? []`; gate on `query.isSuccess`.
import {
  agentsBoundToProfile,
  profileWideningsOf,
  PROFILE_WIDENING_KEY_LABELS,
  type AgentListItem,
  type BoundAgentRef,
  type ProfileWideningFields,
  type ProfileWideningKey,
  type SessionRole,
} from "@loom/shared";

/**
 * The Profiles editor's own field record, as far as the widening computation reads it. STRUCTURAL on
 * purpose — the editor's full `ProfileFields` satisfies it, so this module never imports from the page
 * (which would drag JSX into a test that strips types only).
 *
 * Every member is either a HUMAN-ONLY grant key, or one of the two non-grant widening keys (`role`,
 * `restrictedTools` — card `be447b3f`) — so a new grant key added to `AGENT_FORBIDDEN_PROFILE_KEYS` that
 * the editor exposes a control for belongs here AND in {@link grantFieldsOfValues} below — the one place
 * that pairing is made, and the one place a test can see it.
 */
export interface ProfileGrantFormValues {
  vaultWrite: boolean;
  harness: "claude" | "codex";
  browserTesting: boolean;
  documentConversion: boolean;
  /** The editor holds `allowDelta` as raw textarea text — one permission glob per line. */
  allowText: string;
  /** The editor holds an unset role as `""`; `grantFieldsOfValues` normalizes it to `null`. */
  role: SessionRole | "";
  restrictedTools: boolean;
  /** The codex model-provider endpoint (card 2ef54430); `null` = none. A spend grant, so read LIVE below. */
  codexProvider: ProfileWideningFields["codexProvider"];
  /** The read-only Thunderbird folder allowlist (card dd0f334b); `null` = none. A private-mail grant, so read LIVE below. */
  mailAccess: ProfileWideningFields["mailAccess"];
}

/** The editor's textarea spelling of `allowDelta`, normalized to the array the wire carries. */
export const parseAllowDelta = (text: string): string[] =>
  text.split("\n").map((s) => s.trim()).filter(Boolean);

/**
 * The editor's live field values projected into the widening slice `@loom/shared` compares — the "after"
 * side of a pending save.
 *
 * `allowText` is PARSED here rather than compared raw: a whitespace-only edit must not read as a new
 * permission grant.
 *
 * @decision 6eb31db4 — never pin a key here to a constant because no control exposes it yet: the pin
 * outlives the control, `profileWideningsOf` then sees no change, and the grant saves with no confirm.
 */
export function grantFieldsOfValues(v: ProfileGrantFormValues): ProfileWideningFields {
  return {
    vaultWrite: v.vaultWrite,
    harness: v.harness,
    browserTesting: v.browserTesting,
    documentConversion: v.documentConversion,
    allowDelta: parseAllowDelta(v.allowText),
    role: v.role || null,
    restrictedTools: v.restrictedTools,
    codexProvider: v.codexProvider,
    mailAccess: v.mailAccess,
  };
}

/**
 * The STORED row's widening slice — the baseline a pending save is compared against, matching what the
 * daemon itself compares on the other side of the wire (`existing` vs the merged result).
 *
 * Narrowing to exactly these keys is the point: a whole `ProfileSummary` carries computed state
 * (`customized`, `updateAvailable`, …) that is no part of any grant.
 */
export function grantFieldsOfProfile(p: ProfileWideningFields): ProfileWideningFields {
  return {
    vaultWrite: p.vaultWrite,
    harness: p.harness,
    browserTesting: p.browserTesting,
    documentConversion: p.documentConversion,
    allowDelta: p.allowDelta,
    role: p.role,
    restrictedTools: p.restrictedTools,
    codexProvider: p.codexProvider,
    mailAccess: p.mailAccess,
  };
}

/**
 * What the editor should do with a pending save.
 *
 * - `kind: "save"` — nothing is being widened; submit straight through, no prompt.
 * - `kind: "confirm"` — something IS being widened and at least one agent is already bound. `agents`
 *   lists them; `agentCount` is their number.
 * - `kind: "wait"` — something IS being widened and the bound list is STILL IN FLIGHT. Hold the save: no
 *   write, and no prompt yet. The caller re-plans once the list settles, which lands on one of the three
 *   other kinds. Fail-closed exactly like `confirm-unknown` (nothing is written while the reach is
 *   unknown); it differs only in what the human is TOLD, because "still arriving" is not "could not load".
 * - `kind: "confirm-unknown"` — something IS being widened but the bound list could not be loaded. STILL
 *   a prompt, worded as unknown. Never silently a save, and never a false "0 agents".
 *
 * `roleChange` is present on either variant ONLY when `"role"` is one of `addedKeys` — see
 * {@link ProfileGrantReach}'s own doc for why a bare key name can't carry it.
 *
 * A widening while the list loaded successfully and NOBODY is bound returns `kind: "save"`: there is no
 * blast radius to show, so a prompt would be noise. The daemon still records the event in that case — the
 * row is of the WIDENING, the reach is a field on it.
 */
export type GrantSavePlan =
  | { kind: "save" }
  | { kind: "wait"; addedKeys: ProfileWideningKey[] }
  | { kind: "confirm"; addedKeys: ProfileWideningKey[]; agents: BoundAgentRef[]; agentCount: number; roleChange?: { from: string | null; to: string | null } }
  | { kind: "confirm-unknown"; addedKeys: ProfileWideningKey[]; roleChange?: { from: string | null; to: string | null } };

/** Copy for the unknown-reach state, so the component and its test agree on one string. */
export const GRANT_REACH_UNKNOWN =
  "Loom could not load the agent list, so it cannot show which agents this already reaches.";

/** Copy for the `wait` state. Deliberately a different sentence from GRANT_REACH_UNKNOWN above, not a
 *  softer wording of it: the whole point of the split is that a human can tell the two apart on sight. */
export const GRANT_REACH_CHECKING = "Checking which agents this reaches…";

/**
 * Plan a pending profile save.
 *
 * @param before    the profile's stored widening fields as the editor last synced them.
 * @param after     the widening fields this save would land.
 * @param profileId the profile being saved — the binding key.
 * @param agents    every agent across every project, or `null` when that list has not loaded
 *                  SUCCESSFULLY. An empty array is a real answer ("this install has no agents"); `null`
 *                  is not an answer, and must not be spelled as one.
 * @param agentsLoading  whether that `null` is "still in flight" rather than "failed" — see the
 *                  `@decision` at the split below. Ignored when `agents` is non-null: a resolved list is
 *                  an answer, whatever a stale flag says.
 */
export function planGrantSave(
  before: ProfileWideningFields,
  after: ProfileWideningFields,
  profileId: string,
  agents: readonly AgentListItem[] | null,
  agentsLoading = false,
): GrantSavePlan {
  const addedKeys = profileWideningsOf(before, after);
  // Checked BEFORE the reach is consulted at all, so an in-flight (or broken) agents list never holds up
  // a save that widens nothing — a rename must still land during an outage, or one failing query blocks
  // every unrelated profile edit. This ordering is the reason `wait` can't be hoisted into the caller.
  if (addedKeys.length === 0) return { kind: "save" };
  const roleChange = addedKeys.includes("role") ? { from: before.role ?? null, to: after.role ?? null } : undefined;
  // @decision 3c4e0df6 — `agentsLoading` splits the ONE unloaded state in two for the HUMAN only; both
  // halves still fail closed. Never give it a truthy default, and never let it reach a non-null `agents`:
  // either turns "could not load" into a hold that hides a real outage behind "checking…" forever.
  if (agents === null) return agentsLoading ? { kind: "wait", addedKeys } : { kind: "confirm-unknown", addedKeys, roleChange };
  const bound = agentsBoundToProfile(agents, profileId);
  if (bound.length === 0) return { kind: "save" };
  return { kind: "confirm", addedKeys, agents: bound, agentCount: bound.length, roleChange };
}

/** "authenticated-egress connections and vault write" — the widened keys as one readable clause. */
export function grantKeyList(keys: readonly ProfileWideningKey[]): string {
  const labels = keys.map((k) => PROFILE_WIDENING_KEY_LABELS[k]);
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
