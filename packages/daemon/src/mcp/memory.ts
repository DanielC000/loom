import { randomUUID } from "node:crypto";
import type { ProjectMemoryEntry, ProjectMemoryHistoryEntry, ProjectMemoryWriter } from "@loom/shared";
import { resolveConfig, isProjectMemoryExpired, SESSION_ROLES } from "@loom/shared";
import type { Db } from "../db.js";
import { annotateRequestLinks } from "../sessions/project-memory-request-links.js";
import { annotateBacklinks, annotateBacklinksBulk } from "../sessions/project-memory-backlinks.js";
import { findConnectedMentions, type NoteMention } from "../sessions/project-memory-references.js";
import { annotateNote } from "../sessions/project-memory-annotations.js";
import { computeFloorTierStatus, computeRestTierStatus, NEVER_DROP_TAG, noteAppliesToScope, estimateTokens } from "../sessions/project-memory-recall.js";
import { computeNearDuplicateSignal, type NearDuplicateSignal } from "../sessions/project-memory-dedup.js";
import {
  findUnresolvedOutboundLinks, findUnresolvedOutboundLinksBulk,
  unresolvedOutboundLinksMessage,
} from "../sessions/project-memory-outbound-links.js";

// Project-scoped SHARED memory tool business logic (card 2fd9abf9). EVERY function takes the projectId
// resolved SERVER-SIDE from the session id — the agent never passes a projectId, mirroring tasks.ts.
// ANY worker may write (owner decision #1: it's notes, not code/secrets) — these tools are registered
// unconditionally in server.ts, not gated behind a role or capability.

/** A short, stable slug — mirrors the companion memory-store's name-slug model. Letters/digits/-/_ only,
 *  1-64 chars, so a key is always safe to use as an identity (upsert target) without further escaping. */
const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Names WHICH rule a rejected key broke — the first offending character (shown JSON-quoted so a space or
 *  control byte is visible, with its position), else the leading-char or length rule. */
function describeKeyViolation(key: string): string {
  const chars = Array.from(key);
  const badIdx = chars.findIndex((c) => !/[a-zA-Z0-9_-]/.test(c));
  if (badIdx >= 0) return `offending character ${JSON.stringify(chars[badIdx])} at position ${badIdx + 1}`;
  if (!/^[a-zA-Z0-9]/.test(key)) return `the first character ${JSON.stringify(chars[0])} must be a letter or digit`;
  return `the key is ${chars.length} characters long (max 64)`;
}

/** Bounds hardening: a note is meant to be a short, curated fact — not a dumping ground. Caps `text` at a
 *  few KB so an accidental memory_write-in-a-loop (or a large paste) can't bloat every future kickoff or
 *  grow the DB unbounded; rejected with a clear error rather than silently truncated (silent truncation
 *  would corrupt the note's meaning). `title` gets a small cap too — it lands verbatim in the injected
 *  digest's section header.
 *
 *  Card 835a8d67 — this is a BYTES cap, and it feeds the READ side: `estimateTokens` (project-memory-
 *  recall.ts) is ~4 bytes/token, so one maxed-out note costs ≈1000 estimated tokens of `memory.budgetTokens`
 *  (config.ts) — itself a TOKENS budget defaulting to 4000. `4000` appears at both sites, in two DIFFERENT
 *  units, ~4× apart in what they mean: FOUR notes maxed against THIS cap alone exhaust the ENTIRE default
 *  read budget, before anything else (any other pinned note, any related-tier match) gets a byte. See
 *  config.ts's `memory.budgetTokens` doc comment for the arithmetic from the other direction. */
export const MAX_TEXT_BYTES = 4000;
const MAX_TITLE_CHARS = 200;

/**
 * A LOWER byte cap than {@link MAX_TEXT_BYTES} for a note that is (effectively, post-write) `pinned &&
 * never-drop` (see the `isFloorTierNote` computation below, and `isNeverDrop`/`computeFloorTierStatus`
 * in project-memory-recall.ts) — such a note rides EVERY future kickoff unconditionally, so its byte
 * cost is fixed overhead every session pays, not just a cost to the note's own author.
 *
 * @decision 046c721e — REJECTS at write time rather than just advising: the pre-existing
 * `neverDropStatus` signal is computed strictly AFTER a write succeeds, so it could inform but never
 * prevent this problem.
 *
 * Applies only when the post-write state is genuinely `pinned && never-drop` — a `never-drop` tag on an
 * unpinned note is INERT in the packer (confirmed by reading project-memory-recall.ts directly, not the
 * tool description), so this cap must stay silent for that case or it would fire on a note the packer
 * never actually puts in the floor tier.
 */
const MAX_NEVER_DROP_TEXT_BYTES = 2000;

export interface MemoryWriteInput {
  key: string;
  /**
   * Card 145e8d72 — REQUIRED to create a brand-new key (a note with no body is not a note), but OPTIONAL
   * to update an EXISTING one: omitting it on an update is a METADATA-ONLY patch — the stored body is left
   * byte-identical (re-read straight from the row, never retyped by the caller, so there is nothing to
   * diff against a resend gone wrong). Joins the same omit-preserves convention as `title`/`pinned`/`tags`
   * below; it does not get its own rule.
   */
  text?: string;
  title?: string;
  pinned?: boolean;
  tags?: string[];
  /**
   * Card e6d270b3 — an OPTIONAL, EXPLICIT link to one or more Request ids (`question_ask` rows). Deliberately
   * explicit, never sniffed out of `text` via regex/UUID-matching — this project already shipped and fixed a
   * prefix-`taskId` ambiguity bug of exactly that class (`3a3f587`) that silently hid real owner answers.
   * Every read of this note (kickoff injection, `memory_read`, `memory_list`) re-resolves each linked id's
   * LIVE state against the requests store, so a note written in asking voice about a PENDING request
   * self-corrects the moment the owner answers it — see project-memory-request-links.ts.
   */
  requestIds?: string[];
  /**
   * Card aeec1880 — an OPTIONAL path-glob predicate that gates a `pinned:true` note's delivery to a
   * kickoff whose text names a matching path, instead of pinning it globally. Same PATCH semantics as
   * `title`: omit to leave the stored predicate unchanged, pass `""` explicitly to clear it back to "no
   * predicate" (unconditional pinning), or pass a glob (e.g. `"packages/daemon/src/memory/**"`) to set it.
   * Only meaningful on a note that is (effectively, post-write) `pinned:true` and NOT tagged
   * `"never-drop"` — see {@link ProjectMemoryEntry.triggerGlob}'s own doc comment for why, and
   * {@link computeTriggerGateStatus} for the informational signal this write returns either way.
   */
  triggerGlob?: string;
  /**
   * @decision 57a91801 — gates kickoff-tier delivery only, never deletion; see the decision record.
   * Same PATCH semantics as `triggerGlob` (omit preserves, `""` clears, a value sets); must parse as a
   * valid date (`Date.parse`), e.g. `"2026-12-01"`.
   */
  expiresAt?: string;
  /**
   * @decision 603fa438 — optional kickoff scope: deliver this note only to sessions whose role is listed
   * (`SESSION_ROLES`) / whose repo key is listed (`"primary"` or a registered repo key). Same PATCH
   * semantics as `triggerGlob`: omit preserves, `[]` clears (all roles/repos), a list sets.
   */
  roles?: string[];
  repoKeys?: string[];
  /** The `version` the caller last read for this key (memory_read/memory_list/a prior memory_write
   *  response) — required to UPDATE an existing key; irrelevant for a brand-new one. Deliberately an
   *  integer version counter, NOT a timestamp — see {@link writeProjectMemory}. */
  baseVersion?: number;
}

/** Bounds hardening for `triggerGlob` — a predicate is meant to be a short path pattern, not free text. */
const MAX_TRIGGER_GLOB_CHARS = 200;

/** Bounds hardening for `expiresAt` — generous for a full ISO-8601 datetime ("2026-12-01T00:00:00.000Z"
 *  is 24 chars) while still catching an obviously-wrong value before the date-parse check even runs. */
const MAX_EXPIRES_AT_CHARS = 40;

export interface MemoryWriteConflict {
  error: string;
  conflict: true;
  /** The note as it stands right now — reconcile/merge into this and retry with its `version` as the
   *  new `baseVersion`. Omitted when `notFound` is set (see below) — there is no current row to show. */
  current?: ProjectMemoryEntry;
  /** Card 42e9caf9: true when this conflict is because the key was DELETED (e.g. via `memory_forget`)
   *  since the caller last read `baseVersion` — distinguishes "someone deleted this note" from "someone
   *  edited it" so the caller doesn't mistake a missing `current` for a transient glitch and doesn't
   *  retry with the same `baseVersion` expecting it to silently recreate the note. */
  notFound?: true;
}

export interface MemoryWriteTooLong {
  error: string;
  /** How many bytes over the applicable cap the submitted text is — trim without needing a re-fetch.
   *  Card 046c721e: the applicable cap is MAX_TEXT_BYTES in general, or the lower MAX_NEVER_DROP_TEXT_BYTES
   *  when the note is (effectively, post-write) `pinned && never-drop` — this shape is shared by both. */
  bytesOver: number;
  /** The EXISTING note (if this key already has one) to trim against — omitted for a brand-new key. */
  current?: ProjectMemoryEntry;
}

/**
 * An informational signal returned alongside a successful write, never a rejection — present only
 * when the note's (post-write) `tags` include {@link NEVER_DROP_TAG}. Two mutually exclusive shapes:
 * `inert: true` when the tag sits on an UNPINNED note (the floor tier is `pinned && never-drop`, so
 * an unpinned tagged note is never in it); else the floor-tier numbers (`floorTokens`/`budgetTokens`/
 * `overBudget`) when the note actually IS pinned+never-drop.
 *
 * @decision 835a8d67 — computed strictly AFTER the write succeeds, so it can only inform, never
 * prevent an over-cap write; shares `computeFloorTierStatus` with the digest's own ALARM line so
 * the two can never disagree.
 */
export interface NeverDropSignal {
  message: string;
  inert?: true;
  floorCount?: number;
  floorTokens?: number;
  budgetTokens?: number;
  overBudget?: boolean;
  roughFitCount?: number;
}

/**
 * Card 3b2aa339 (DoD-2 option b) — an informational signal returned alongside a successful write for an
 * ORDINARY pinned note (`pinned:true`, no `NEVER_DROP_TAG`) — the sub-tier `NeverDropSignal` never covers,
 * and the one measured to actually starve (mean ~1.6% per-note delivery at this project's real corpus/
 * budget; most REST notes never delivered across 30 rounds — see {@link computeRestTierStatus}'s own doc
 * comment for the full measurement). The cost of adding to this tier was previously invisible at the exact
 * moment of the pin; this surfaces it there instead, purely advisory — it can never turn a write that
 * would otherwise succeed into a rejection, mirroring {@link NeverDropSignal}'s own posture.
 */
export interface RestTierSignal {
  message: string;
  restCount: number;
  floorTokens: number;
  restCapEstimate: number;
  roughFitCount: number;
  roughCycleKickoffs: number | null;
}

/**
 * Card aeec1880 — an informational signal returned alongside a successful write whose (post-write)
 * `triggerGlob` is set, mirroring {@link NeverDropSignal}'s "compute the consequence at the ONE moment the
 * author can act on it" posture: purely advisory, never turns a write that would otherwise succeed into a
 * rejection. `inert: true` covers the two cases where the predicate does nothing at all — the note is
 * UNPINNED (a trigger only ever gates the pinned tier), or the note is ALSO tagged `"never-drop"` (that
 * floor guarantee always bypasses its own trigger per DoD-5 — a predicate must never silently weaken it).
 * Otherwise the note is a genuine trigger-gated pin: the message states what it does in one sentence
 * without re-litigating the whole mechanism doc comment.
 */
export interface TriggerGateSignal {
  message: string;
  inert?: true;
}

/**
 * @decision 57a91801 — purely advisory, same posture as {@link TriggerGateSignal}; never turns a write
 * that would otherwise succeed into a rejection. See the decision record for the field contract.
 */
export interface ExpiryStatusSignal {
  message: string;
  alreadyExpired?: true;
}

/**
 * Card 1c9dcb24 — same purely-advisory, computed-after-write posture as every sibling signal above:
 * present only when the just-written note's `[[wikilink]]` targets include at least one key this
 * project's memory store does not currently have. Never blocks the write — an unresolved target may be a
 * typo, a note not yet written, OR a deliberate reference into a different memory system (see
 * project-memory-outbound-links.ts's own doc comment) — this signal only reports, it never strips the
 * link or rejects the write.
 */
export interface UnresolvedLinkSignal {
  message: string;
  unresolvedKeys: string[];
}

function computeUnresolvedLinkStatus(db: Db, projectId: string, entry: ProjectMemoryEntry): UnresolvedLinkSignal | undefined {
  const existingKeys = new Set(db.listProjectMemoryKeys(projectId));
  const unresolvedKeys = findUnresolvedOutboundLinks(entry, existingKeys);
  if (unresolvedKeys.length === 0) return undefined;
  return { unresolvedKeys, message: unresolvedOutboundLinksMessage(unresolvedKeys) };
}

/**
 * @decision 603fa438 — post-write, advisory: present only for a note carrying `roles`/`repoKeys`. Reports the
 * SCOPED size — the estimated tokens of the PINNED pool a session of each listed role (in each listed repo)
 * would actually be offered (only notes that apply to that scope), against the whole unscoped pinned pool.
 */
export interface ScopeStatusSignal {
  roles: string[] | null;
  repoKeys: string[] | null;
  unscopedPinnedTokens: number;
  scopes: { role: string | null; repoKey: string; pinnedNotes: number; pinnedTokens: number; includesThisNote: boolean }[];
  message: string;
}

function pinnedPoolTokens(pool: ProjectMemoryEntry[]): number {
  return pool.reduce((sum, m) => sum + estimateTokens(`${m.title}\n${m.text}`), 0);
}

function computeScopeStatus(db: Db, projectId: string, entry: ProjectMemoryEntry): ScopeStatusSignal | undefined {
  if (!entry.roles && !entry.repoKeys) return undefined;
  const pool = db.listPinnedProjectMemory(projectId);
  const roleList: (string | null)[] = entry.roles ?? [null];
  const repoList = entry.repoKeys ?? ["primary"];
  const scopes: ScopeStatusSignal["scopes"] = [];
  for (const role of roleList) {
    for (const repoKey of repoList) {
      const scoped = pool.filter((m) => noteAppliesToScope(m, { role, repoKey }));
      scopes.push({
        role, repoKey, pinnedNotes: scoped.length, pinnedTokens: pinnedPoolTokens(scoped),
        includesThisNote: entry.pinned && scoped.some((m) => m.key === entry.key),
      });
    }
  }
  const unscopedPinnedTokens = pinnedPoolTokens(pool);
  return {
    roles: entry.roles, repoKeys: entry.repoKeys, unscopedPinnedTokens, scopes,
    message: `scoped note: delivered only to ${entry.roles ? `role(s) ${entry.roles.join("/")}` : "every role"}` +
      `${entry.repoKeys ? ` in repo(s) ${entry.repoKeys.join("/")}` : ""}; the pinned pool a session in each listed ` +
      `scope is offered is ≈${Math.min(...scopes.map((s) => s.pinnedTokens))}-${Math.max(...scopes.map((s) => s.pinnedTokens))} tok ` +
      `(estimate, before budget packing) vs ≈${unscopedPinnedTokens} tok for the whole pinned pool. A scoped note is hidden ` +
      "from every other session's kickoff but stays readable via memory_read/memory_list.",
  };
}

function computeExpiryStatus(entry: ProjectMemoryEntry): ExpiryStatusSignal | undefined {
  if (!entry.expiresAt) return undefined;
  if (isProjectMemoryExpired(entry)) {
    return {
      alreadyExpired: true,
      message: `expiresAt ("${entry.expiresAt}") is already in the past — this note will NOT ride any ` +
        "kickoff tier (pinned or related) until expiresAt is cleared (pass \"\") or moved forward; it " +
        "stays readable via memory_read/memory_list in the meantime, annotated expired.",
    };
  }
  return {
    message: `this note stops riding every kickoff tier once "${entry.expiresAt}" passes — it stays ` +
      "readable via memory_read/memory_list after that (annotated expired), never deleted.",
  };
}

/**
 * An informational signal returned alongside a successful write for an UNPINNED note once the
 * project's memory store is at (or over) its `memory.maxNotes` cap — mirroring the sibling signals'
 * "compute the consequence at write time, never block the write" posture. `undefined` when the note
 * is pinned, the cap is disabled (`maxNotes <= 0`), or the store isn't yet at cap.
 *
 * @decision cf8d773f — only a note actually rendered into a kickoff digest resets its eviction
 * rank; an explicit `memory_read`/`memory_list` does NOT. Shares one `ORDER BY` with the real
 * sweep ({@link Db.evictProjectMemoryOverCap}) so this can never diverge from what it deletes.
 */
export interface EvictionCandidateSignal {
  message: string;
  /** True iff the VERY NEXT write to this project (by anyone, any key) will evict this exact note. */
  nextEvictionCandidate: boolean;
  /** This project's current unpinned note count (post-write, post this write's own eviction sweep). */
  unpinnedCount: number;
  /** `memory.maxNotes` — the resolved cap `unpinnedCount` is measured against. */
  maxNotes: number;
  /** How many more new-key writes to this project (at this note's CURRENT eviction rank) would evict it —
   *  an estimate: it assumes no intervening RETRIEVAL — this note actually landing in a rendered kickoff
   *  digest, the only thing that resets its rank; an explicit `memory_read`/`memory_list` never does — and
   *  that intervening writes create/evict a row rather than only updating an existing key. */
  writesUntilEviction: number;
}

/** Card cf8d773f DoD-1 — see {@link EvictionCandidateSignal}. */
function computeEvictionCandidateStatus(
  db: Db,
  projectId: string,
  entry: ProjectMemoryEntry,
  maxNotes: number,
): EvictionCandidateSignal | undefined {
  if (entry.pinned || maxNotes <= 0) return undefined;
  const rankInfo = db.projectMemoryEvictionRank(projectId, entry.key);
  if (!rankInfo || rankInfo.unpinnedCount < maxNotes) return undefined;
  const { rank, unpinnedCount } = rankInfo;
  const writesUntilEviction = unpinnedCount - maxNotes + rank + 1;
  const nextEvictionCandidate = writesUntilEviction === 1;
  return {
    nextEvictionCandidate,
    unpinnedCount,
    maxNotes,
    writesUntilEviction,
    message: nextEvictionCandidate
      ? `this project's memory store is at its ${maxNotes}-note cap (memory.maxNotes) and this note is the ` +
        "most-evictable unpinned row (never retrieved, or the oldest such) — the VERY NEXT write to this " +
        "project by anyone will delete it. Only this note actually landing in a RENDERED kickoff digest " +
        "resets that (a memory_read/memory_list call does NOT count and will NOT save it). If this note " +
        "needs to survive, put its content somewhere durable outside project memory (e.g. the task card " +
        "or your report)."
      : `this project's memory store is at its ${maxNotes}-note cap (memory.maxNotes); at its current ` +
        `eviction rank (${rank + 1} of ${unpinnedCount} unpinned notes, least-recently-retrieved first) ` +
        `this note is ${writesUntilEviction} write(s) away from eviction. Only this note actually landing ` +
        "in a RENDERED kickoff digest resets that (a memory_read/memory_list call does NOT count).",
  };
}

function computeTriggerGateStatus(entry: ProjectMemoryEntry): TriggerGateSignal | undefined {
  if (!entry.triggerGlob) return undefined;
  if (!entry.pinned) {
    return {
      inert: true,
      message: `triggerGlob is set ("${entry.triggerGlob}") but this note is UNPINNED — a trigger only ` +
        "gates the pinned tier, so it does nothing until the note is also pinned (pinned:true); an " +
        "unpinned note already competes on relevance via full-text search.",
    };
  }
  if (entry.tags.includes(NEVER_DROP_TAG)) {
    return {
      inert: true,
      message: `triggerGlob is set ("${entry.triggerGlob}") but this note is also tagged ` +
        `"${NEVER_DROP_TAG}" — the never-drop floor guarantee ALWAYS bypasses its own trigger (a ` +
        "predicate must never silently weaken that guarantee), so this note rides every kickoff " +
        "regardless of the glob, exactly as if triggerGlob were unset.",
    };
  }
  return {
    message: `this note only rides the pinned tier on a kickoff whose text names a path matching ` +
      `"${entry.triggerGlob}" — on every other kickoff it competes for the RELATED tier via full-text ` +
      "search instead of riding for free, exactly like an unpinned note would.",
  };
}

/**
 * UPSERT by `key` — a second write to the same key updates the note in place.
 *
 * @decision sha:badba412 — always-update in place (owner decision #2), never a hard reject or a
 * second row; every write also enforces `memory.maxNotes` (resolveConfig), pinned notes exempt.
 *
 * @decision a5f98bb4 — updating an existing key requires `baseVersion` to match the row's current
 * `version` (a monotonic counter, never `updatedAt`); a stale/omitted version on an update REJECTS
 * with the current note attached rather than silently clobbering it.
 *
 * @decision 835a8d67 — a write whose (post-write) tags include NEVER_DROP_TAG also carries
 * `neverDropStatus` on the returned entry; purely informational, never turns success into rejection.
 *
 * @decision 249004c3 — an update is a true PATCH: `title`/`pinned`/`tags` the caller OMITS are left
 * unchanged; passing one explicitly (incl. `pinned:false`/`tags:[]`) still writes it verbatim.
 *
 * @decision 145e8d72 — `text` joins that same patch model on update: omitting it resends the
 * existing row's own stored body (never a caller-retyped copy); still REQUIRED to create a new key.
 */
export function writeProjectMemory(
  db: Db,
  projectId: string,
  input: MemoryWriteInput,
  writer?: ProjectMemoryWriter | null,
):
  | (ProjectMemoryEntry & { neverDropStatus?: NeverDropSignal; restTierStatus?: RestTierSignal; triggerGateStatus?: TriggerGateSignal; evictionStatus?: EvictionCandidateSignal; nearDuplicateStatus?: NearDuplicateSignal; expiryStatus?: ExpiryStatusSignal; unresolvedLinkStatus?: UnresolvedLinkSignal; scopeStatus?: ScopeStatusSignal })
  | { error: string }
  | MemoryWriteConflict
  | MemoryWriteTooLong {
  const key = input.key?.trim();
  if (!key) return { error: "key is required" };
  if (!KEY_RE.test(key)) return { error: `key must be a short slug: letters, digits, '-', '_' only, 1-64 chars — ${describeKeyViolation(key)}` };
  const existing = db.getProjectMemoryByKey(projectId, key);
  // Card 145e8d72: `text` is REQUIRED to create a brand-new key (nothing to fall back to), but OPTIONAL to
  // update an EXISTING one — omitting it there is a metadata-only patch that resends the row's OWN stored
  // body (never a caller-retyped copy), so `textBytes` below always reflects the note's real effective
  // size whether or not this call actually supplied new text.
  let text: string;
  if (input.text !== undefined) {
    const trimmed = input.text.trim();
    if (!trimmed) return { error: "text is required" };
    text = trimmed;
  } else {
    if (!existing) return { error: "text is required (only omittable when updating an existing key)" };
    text = existing.text;
  }
  const textBytes = Buffer.byteLength(text, "utf8");
  if (textBytes > MAX_TEXT_BYTES) {
    return {
      error: `text is too long (${textBytes} bytes, max ${MAX_TEXT_BYTES}) — memory notes are short, curated facts, not a dumping ground; trim ${textBytes - MAX_TEXT_BYTES} bytes and retry`,
      bytesOver: textBytes - MAX_TEXT_BYTES,
      current: existing,
    };
  }
  // Card 046c721e — computed from the EFFECTIVE post-write state, not the raw `input` fields: this is a
  // PATCH (mirrors upsertProjectMemory's own COALESCE semantics exactly), so an omitted `pinned`/`tags`
  // means "keep whatever this key already has", not "false"/"[]". Getting this wrong either direction is a
  // real bug: reading raw `input.pinned` would let an update that only OMITS `pinned` slip an over-cap
  // floor note through (false negative), while defaulting a missing `existing` note to floor-tier status
  // would wrongly reject an ordinary brand-new pinned note before `tags` even names `never-drop`.
  const effectivePinned = input.pinned !== undefined ? input.pinned : (existing?.pinned ?? false);
  const effectiveTags = input.tags !== undefined ? input.tags : (existing?.tags ?? []);
  const isFloorTierNote = effectivePinned && effectiveTags.includes(NEVER_DROP_TAG);
  // DoD-3: an EXISTING floor note already over this cap (today's 7 notes, all ~1000 est-tok) is REJECTED
  // on its very next update, never grandfathered — `textBytes` above always reflects the note's EFFECTIVE
  // body (the caller's new `text`, or — since card 145e8d72 — the existing row's own stored body when
  // `text` is omitted), so any future touch of that key (even a metadata-only one only changing
  // `title`/`tags`) is still forced through this same check. Deliberate: grandfathering would make the cap
  // unenforceable exactly where the problem the investigation measured already lives, and a cap that only
  // bites brand-new notes never converges the existing floor tier down. §SCOPE forbids touching those 7
  // notes to demonstrate this — it takes effect the first time anyone else edits one.
  if (isFloorTierNote && textBytes > MAX_NEVER_DROP_TEXT_BYTES) {
    // Manager review (post-046c721e): "trim N bytes and retry" is the RIGHT remedy for a throwaway note,
    // but today's real floor notes are dense operational/safety prose — for those, "trim" reads as
    // "delete ~half the note to make a one-word correction," and compressing safety prose risks silently
    // dropping a load-bearing clause. Name two NON-DESTRUCTIVE escapes alongside trim so the rejection
    // never becomes de-facto pressure to damage a note just to satisfy it (a refusal you can't satisfy
    // without damage is worse than a notice you ignore).
    return {
      error: `text is too long for a "${NEVER_DROP_TAG}" floor-tier note (${textBytes} bytes, max ${MAX_NEVER_DROP_TEXT_BYTES} — ` +
        `lower than the general ${MAX_TEXT_BYTES}-byte cap because a pinned "${NEVER_DROP_TAG}" note rides on EVERY future ` +
        `kickoff); trim ${textBytes - MAX_NEVER_DROP_TEXT_BYTES} bytes and retry, or — prefer this for dense safety/operational ` +
        `prose — SPLIT the overflow into a separate key (unpinned, or pinned without "${NEVER_DROP_TAG}") and cross-link the two ` +
        `with a [[wikilink]]-style reference so no clause is lost, or drop the "${NEVER_DROP_TAG}" tag (keeping pinned:true) to ` +
        `exit this cap entirely — at the cost of the note becoming evictable like any other pinned note`,
      bytesOver: textBytes - MAX_NEVER_DROP_TEXT_BYTES,
      current: existing,
    };
  }
  const title = input.title?.trim() || undefined;
  if (title && title.length > MAX_TITLE_CHARS) {
    return { error: `title is too long (${title.length} chars, max ${MAX_TITLE_CHARS})` };
  }
  // Card aeec1880 — unlike `title` above, an explicit `""` here is a deliberate CLEAR (see
  // MemoryWriteInput.triggerGlob's own doc comment), not collapsed to "omitted/preserve": `undefined`
  // (the key genuinely absent from `input`) is the only value that preserves the stored predicate.
  const triggerGlob = input.triggerGlob === undefined ? undefined : input.triggerGlob.trim();
  if (triggerGlob && triggerGlob.length > MAX_TRIGGER_GLOB_CHARS) {
    return { error: `triggerGlob is too long (${triggerGlob.length} chars, max ${MAX_TRIGGER_GLOB_CHARS})` };
  }
  // @decision 57a91801 — same "" ⇒ explicit-clear / omitted ⇒ preserve convention as triggerGlob above,
  // PLUS a real format check (triggerGlob has none — a glob is free-form by nature; a date is not).
  const expiresAt = input.expiresAt === undefined ? undefined : input.expiresAt.trim();
  if (expiresAt) {
    if (expiresAt.length > MAX_EXPIRES_AT_CHARS) {
      return { error: `expiresAt is too long (${expiresAt.length} chars, max ${MAX_EXPIRES_AT_CHARS})` };
    }
    if (Number.isNaN(Date.parse(expiresAt))) {
      return {
        error: `expiresAt must be a valid ISO date or datetime (e.g. "2026-12-01") — "${expiresAt}" does ` +
          "not parse as a date",
      };
    }
  }
  // @decision 603fa438 — scope validation at WRITE time: an unknown role / unregistered repo key is
  // refused (a typo would otherwise silently hide the note from every session, forever).
  const scopeProject = db.getProject(projectId);
  let roles: string[] | undefined;
  if (input.roles !== undefined) {
    roles = [...new Set(input.roles.map((r) => r.trim()).filter((r) => r.length > 0))];
    const bad = roles.filter((r) => !(SESSION_ROLES as readonly string[]).includes(r));
    if (bad.length > 0) {
      return { error: `unknown role(s) in roles: ${bad.map((b) => JSON.stringify(b)).join(", ")} — valid roles: ${SESSION_ROLES.join(", ")}` };
    }
  }
  let repoKeys: string[] | undefined;
  if (input.repoKeys !== undefined) {
    repoKeys = [...new Set(input.repoKeys.map((k) => k.trim()).filter((k) => k.length > 0))];
    const registered = new Set(["primary", ...(scopeProject?.repos ?? []).map((r) => r.key)]);
    const bad = repoKeys.filter((k) => !registered.has(k));
    if (bad.length > 0) {
      return { error: `unknown repo key(s) in repoKeys: ${bad.map((b) => JSON.stringify(b)).join(", ")} — registered on this project: ${[...registered].join(", ")}` };
    }
  }
  // Trim/drop blanks only — no format validation (no regex-sniffing a "real" request id; an id that
  // resolves to nothing just annotates fail-visibly at read time, see project-memory-request-links.ts).
  const requestIds = input.requestIds === undefined
    ? undefined
    : input.requestIds.map((id) => id.trim()).filter((id) => id.length > 0);
  const memoryConfig = resolveConfig(db.getProject(projectId)?.config).memory;
  // Card b1f34988 — the near-duplicate advisory only fires on a brand-new KEY (`!existing`): an update to
  // an existing key is deliberately exempt (that's the mechanism for FIXING a near-duplicate — "update
  // that key instead" — not something to nag about on every subsequent edit of the SAME note). Queried
  // against the EXISTING corpus BEFORE this write lands, so a brand-new row is never self-matched.
  const nearDuplicateCandidate = existing
    ? undefined
    : db.findNearDuplicateProjectMemory(projectId, title ?? "", text);
  const result = db.upsertProjectMemoryChecked(
    projectId,
    { key, title, text, pinned: input.pinned, tags: input.tags, requestIds, triggerGlob, expiresAt, roles, repoKeys },
    memoryConfig.maxNotes,
    input.baseVersion,
    writer ?? null,
  );
  if (!result.ok) {
    // Card ea5fb00a — a control-char rejection (see db.ts's `upsertProjectMemory`) is a DIFFERENT
    // outcome from a version conflict: no `current` row to reconcile against, just a bad input to fix.
    if ("rejected" in result) return { error: result.error };
    // Card 42e9caf9 — the key was deleted (e.g. memory_forget) since baseVersion was read: distinct from
    // an edit conflict, and there is no `current` row to show. Retrying with the same baseVersion must
    // NOT silently recreate the note — drop baseVersion entirely to write it fresh, or confirm the key.
    if ("notFound" in result) {
      return {
        error: "this note no longer exists — it looks like it was deleted (e.g. via memory_forget) since " +
          "you last read it — omit baseVersion to write it as a brand-new note, or confirm the key is correct",
        conflict: true,
        notFound: true,
      };
    }
    return {
      error: "this note changed since you last read it (or you never read it) — re-read it (memory_read) " +
        "and retry with the current version as baseVersion, merging your change into the current text",
      conflict: true,
      current: result.current,
    };
  }
  appendMemoryEvent(db, projectId, "memory_written", key, writer ?? null, result.entry.version);
  const neverDropStatus = computeNeverDropStatus(db, projectId, result.entry, memoryConfig.budgetTokens);
  const restTierStatus = computeRestTierSignal(db, projectId, result.entry, memoryConfig.budgetTokens);
  const triggerGateStatus = computeTriggerGateStatus(result.entry);
  const evictionStatus = computeEvictionCandidateStatus(db, projectId, result.entry, memoryConfig.maxNotes);
  const nearDuplicateStatus = computeNearDuplicateSignal(nearDuplicateCandidate);
  const expiryStatus = computeExpiryStatus(result.entry);
  const unresolvedLinkStatus = computeUnresolvedLinkStatus(db, projectId, result.entry);
  const scopeStatus = computeScopeStatus(db, projectId, result.entry);
  return {
    ...result.entry,
    ...(scopeStatus ? { scopeStatus } : {}),
    ...(neverDropStatus ? { neverDropStatus } : {}),
    ...(restTierStatus ? { restTierStatus } : {}),
    ...(triggerGateStatus ? { triggerGateStatus } : {}),
    ...(evictionStatus ? { evictionStatus } : {}),
    ...(nearDuplicateStatus ? { nearDuplicateStatus } : {}),
    ...(expiryStatus ? { expiryStatus } : {}),
    ...(unresolvedLinkStatus ? { unresolvedLinkStatus } : {}),
  };
}

/** Card 835a8d67 DoD-1/2/3 — computed AFTER the write above already succeeded (never blocks/rejects it).
 *  `undefined` when the note's tags don't include {@link NEVER_DROP_TAG} at all — an ordinary write's
 *  response is unaffected (no `neverDropStatus` key) — otherwise one of the two shapes documented on
 *  {@link NeverDropSignal}. */
function computeNeverDropStatus(
  db: Db,
  projectId: string,
  entry: ProjectMemoryEntry,
  budgetTokens: number,
): NeverDropSignal | undefined {
  if (!entry.tags.includes(NEVER_DROP_TAG)) return undefined;
  if (!entry.pinned) {
    return {
      inert: true,
      message: `"${NEVER_DROP_TAG}" is set but this note is UNPINNED — the floor tier only packs ` +
        `pinned notes tagged "${NEVER_DROP_TAG}" (pinned && never-drop, not the tag alone), so the tag ` +
        `does nothing for this note until it's also pinned (pinned:true).`,
    };
  }
  const pinnedNow = db.listPinnedProjectMemory(projectId);
  // Same annotate as the real kickoff digest (project-memory-recall.ts) so this status sizes what is injected.
  const annotate = (m: ProjectMemoryEntry) => annotateNote(db, projectId, m);
  const status = computeFloorTierStatus(pinnedNow, budgetTokens, annotate);
  return {
    floorCount: status.floorCount,
    floorTokens: status.floorTokens,
    budgetTokens: status.budgetTokens,
    overBudget: status.overBudget,
    roughFitCount: status.roughFitCount,
    message: status.overBudget
      ? `floor tier (pinned + "${NEVER_DROP_TAG}"; each note rides a kickoff as title + first rule line + ` +
        `key, body via memory_read) is now ≈${status.floorTokens} tok against a ` +
        `${status.budgetTokens} tok budget — "${NEVER_DROP_TAG}" can no longer GUARANTEE delivery for ` +
        `every note in this tier; roughly ${status.roughFitCount} of ${status.floorCount} such notes fit.`
      : `floor tier (pinned + "${NEVER_DROP_TAG}"; each note rides a kickoff as title + first rule line + ` +
        `key, body via memory_read) is ≈${status.floorTokens} tok of a ` +
        `${status.budgetTokens} tok budget (${status.floorCount} note(s)) — fits.`,
  };
}

/** Card 3b2aa339 (DoD-2 option b) — computed AFTER the write above already succeeded (never blocks it),
 *  same posture as {@link computeNeverDropStatus}. `undefined` when the note's (post-write) EFFECTIVE
 *  state isn't an ORDINARY pin — unpinned, or pinned-and-`NEVER_DROP_TAG`-tagged (that sub-tier already
 *  gets {@link computeNeverDropStatus}'s own signal; this one is deliberately its REST-tier sibling, not a
 *  duplicate for the same note). Reuses {@link computeRestTierStatus} — one function computes the numbers,
 *  this one only phrases them, so the estimate here can never silently diverge from the doc-commented
 *  measurement that motivated it. */
function computeRestTierSignal(
  db: Db,
  projectId: string,
  entry: ProjectMemoryEntry,
  budgetTokens: number,
): RestTierSignal | undefined {
  if (!entry.pinned || entry.tags.includes(NEVER_DROP_TAG)) return undefined;
  const pinnedNow = db.listPinnedProjectMemory(projectId);
  // Same annotate as the real kickoff digest (project-memory-recall.ts) so this status sizes what is injected.
  const annotate = (m: ProjectMemoryEntry) => annotateNote(db, projectId, m);
  const status = computeRestTierStatus(pinnedNow, budgetTokens, annotate);
  const cycle = status.roughCycleKickoffs;
  return {
    restCount: status.restCount,
    floorTokens: status.floorTokens,
    restCapEstimate: status.restCapEstimate,
    roughFitCount: status.roughFitCount,
    roughCycleKickoffs: cycle,
    message: cycle == null
      ? `this project's ordinary-pinned ("REST") tier now has ${status.restCount} note(s), and none of them ` +
        `are expected to fit this budget at all (a rotating LRU tier with roughly 0 slots) — "pinned" does NOT ` +
        `mean delivered here; consider "never-drop" only if this note must always ride, or leave it unpinned ` +
        `so it can compete on relevance via FTS instead.`
      : `this project's ordinary-pinned ("REST") tier now has ${status.restCount} note(s) competing for ` +
        `roughly ${status.roughFitCount} slot(s) per kickoff under a fair rotation — expect this note ` +
        `(and every other REST note) to be delivered on the order of once every ~${cycle} kickoffs, not every ` +
        `kickoff; "pinned" guarantees full-text inclusion only for the separate "never-drop" floor tier.`,
  };
}

/** Explicit curation (layer 1 of the two-layer cleanup mechanism — layer 2 is the bounded-store eviction
 *  in `writeProjectMemory`). Idempotent on a missing key: `deleted:false`, never an error. */
export function forgetProjectMemory(
  db: Db, projectId: string, key: string, writer?: ProjectMemoryWriter | null,
): { ok: true; deleted: boolean } {
  const trimmed = key.trim();
  const deleted = db.deleteProjectMemory(projectId, trimmed);
  // A forget removes the row AND its history (so no stored writer survives); the event is the one durable
  // trace of who deleted it. An idempotent no-op (nothing deleted) records nothing.
  if (deleted) appendMemoryEvent(db, projectId, "memory_forgotten", trimmed, writer ?? null);
  return { ok: true, deleted };
}

/** Card 06fe6061 — resolve the writer from the CALLING SESSION's own row (server-side; no tool argument is
 *  ever consulted). Role/agent are a write-time snapshot; each is null if it no longer resolves. */
export function resolveMemoryWriter(db: Db, sessionId: string): ProjectMemoryWriter {
  const session = db.getSession(sessionId);
  const agentName = session?.agentId ? (db.getAgent(session.agentId)?.name ?? null) : null;
  return { sessionId, role: session?.role ?? null, agentName };
}

/** Best-effort `memory_written`/`memory_forgotten` audit row so `events_search` can find writes. Filed under
 *  the writer's manager (a worker's parent) with `workerSessionId` = the worker, else under the writer itself.
 *  Carries identifiers only, never note text. A fault here must never fail the write that already landed. */
function appendMemoryEvent(
  db: Db, projectId: string, kind: "memory_written" | "memory_forgotten", key: string,
  writer: ProjectMemoryWriter | null, version?: number,
): void {
  if (!writer) return;
  try {
    const session = db.getSession(writer.sessionId);
    const isWorker = session?.role === "worker";
    db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(),
      managerSessionId: isWorker ? (session?.parentSessionId ?? writer.sessionId) : writer.sessionId,
      workerSessionId: isWorker ? writer.sessionId : null,
      kind,
      detail: {
        projectId, key, ...(version !== undefined ? { version } : {}),
        writerSessionId: writer.sessionId, writerRole: writer.role, writerAgent: writer.agentName,
      },
    });
  } catch { /* audit is best-effort */ }
}

/** A note plus its linked Requests' LIVE state, resolved fresh at read time (card e6d270b3) — see
 *  project-memory-request-links.ts. `text` itself is never mutated; annotations ride as their own field
 *  so the raw stored note is always distinguishable from the live-resolved commentary about it.
 *  `everDelivered` (card 738568b6) — DoD-4: `retrievalCount` is already on `ProjectMemoryEntry`, but it's
 *  a raw number an author has to know to interpret; this exposes the actual FACT it encodes (`retrievalCount
 *  > 0`, matching `ProjectMemoryEntry`'s own doc comment: bumped only on actual kickoff-digest inclusion,
 *  never on an explicit `memory_read`/`memory_list`) so an author can see at a glance that their note has
 *  never once reached a reader — no judgement about the note's quality, just the fact.
 *
 *  `backlinks` — every OTHER note in this project whose text `[[wikilink]]`s to THIS note's key, resolved
 *  fresh at read time exactly like `requestAnnotations` (see sessions/project-memory-backlinks.ts).
 *
 *  @decision e4e180ad — closes the ONE-WAY-LINK gap: a byte-capped note often has no room left to list
 *  every note that already links TO it.
 *
 *  Kept as its OWN field, deliberately never merged into
 *  `requestAnnotations` — the two are unrelated kinds of link. ALWAYS an array (never omitted), so
 *  an empty `backlinks: []` is a MEASURED zero — "this note has no inbound links" — structurally
 *  distinguishable from absent.
 *
 *  `unresolvedOutboundLinks` (card 1c9dcb24) — the mirror image of `backlinks`: every `[[wikilink]]`
 *  target THIS note's own text cites that does not exist in this project's memory store, resolved fresh
 *  at read time (see sessions/project-memory-outbound-links.ts). ALWAYS an array (never omitted); `[]` is
 *  a measured zero, same discipline as `backlinks`. Never auto-stripped from `text` — an unresolved
 *  target may be a typo, a note not written yet, or a deliberate reference into a different memory
 *  system this store has no visibility into.
 *
 *  @decision 57a91801 — `expired` is `isProjectMemoryExpired(entry)` at THIS read (mem0's own
 *  `show_expired` escape hatch): `memory_read`/`memory_list` keep returning the note regardless, this
 *  just names whether it's currently excluded from every kickoff tier. */
export type ProjectMemoryEntryWithLinks = ProjectMemoryEntry & { requestAnnotations: string[]; everDelivered: boolean; backlinks: string[]; unresolvedOutboundLinks: string[]; expired: boolean };

/** `backlinks`/`unresolvedOutboundLinks` are REQUIRED, already-resolved values — never an optional
 *  override with a per-note fallback (card d305f1a2 residual: the old `backlinksOverride?` defaulted to
 *  {@link annotateBacklinks}'s per-note DB round-trip when omitted, so a future LIST caller that forgot to
 *  pass it would silently reintroduce the O(N²) cost {@link annotateBacklinksBulk} exists to replace, with
 *  no error and no test failure — a doc comment was the only thing stopping it). Making both required
 *  moves that guarantee from prose to the type system: `listProjectMemoryEntries` resolves its corpus-wide
 *  bulk values and passes them in; `readProjectMemory` resolves its own single-note values via {@link
 *  annotateBacklinks}/{@link findUnresolvedOutboundLinks} and passes those. Neither caller can omit
 *  either. */
function withLinks(
  db: Db, projectId: string, entry: ProjectMemoryEntry, backlinks: string[], unresolvedOutboundLinks: string[],
): ProjectMemoryEntryWithLinks {
  return {
    ...entry,
    requestAnnotations: annotateRequestLinks(db, projectId, entry.requestIds),
    everDelivered: entry.retrievalCount > 0,
    backlinks,
    unresolvedOutboundLinks,
    expired: isProjectMemoryExpired(entry),
  };
}

/**
 * Full listing — pinned first, then most-recently-updated. Use `memory_forget`/re-`memory_write` to
 * curate.
 *
 * @decision 41c3f546 — the "dozens to low-hundreds of short notes" corpus-size premise is stale, and
 * this function stays safe at that scale ONLY because it resolves `backlinks` via the bulk path
 * ({@link annotateBacklinksBulk}), not per row — see its own doc comment below.
 *
 * Each row is annotated with its linked Requests' LIVE state (card e6d270b3): `memory_list` returns full
 * note BODIES (unlike a metadata-only listing), so the same stale-decided-voice text this card exists to
 * fix would otherwise stand unchallenged here too — annotating only kickoff-injection + `memory_read`
 * would leave this access path telling a different story.
 *
 * `backlinks` are resolved via {@link annotateBacklinksBulk} over the SAME fetched corpus — not per row
 * via {@link annotateBacklinks} — for the same N+1-fetch/N-full-corpus-scan cost
 *
 * @decision 41c3f546
 * measured at ~4.2s (bulk: ~15ms) against a 487-note corpus, and rejected as the per-row default.
 */
export function listProjectMemoryEntries(db: Db, projectId: string): ProjectMemoryEntryWithLinks[] {
  const corpus = db.listProjectMemory(projectId);
  const backlinksByKey = annotateBacklinksBulk(corpus);
  // Card 1c9dcb24 — same "build once over the corpus already fetched" shape as backlinks just above,
  // never a second db.listProjectMemory round-trip.
  const unresolvedByKey = findUnresolvedOutboundLinksBulk(corpus);
  return corpus.map((e) => withLinks(db, projectId, e, backlinksByKey.get(e.key) ?? [], unresolvedByKey.get(e.key) ?? []));
}

/** Read ONE note in full by key, annotated with its linked Requests' LIVE state (card e6d270b3). An
 *  on-demand single-note read, so it resolves its own backlinks via {@link annotateBacklinks} (the
 *  per-note path) rather than the bulk resolver a listing amortizes across many rows. Its outbound
 *  `[[wikilink]]` targets (card 1c9dcb24) are resolved against a KEY-ONLY corpus fetch ({@link
 *  Db.listProjectMemoryKeys}) rather than the full-row fetch `annotateBacklinks` makes for inbound
 *  matching — cheaper for this single-note read, since it never needs any OTHER note's body. */
export function readProjectMemory(
  db: Db, projectId: string, key: string,
): (ProjectMemoryEntryWithLinks & { mentions: NoteMention[]; mentionsTruncated: boolean }) | { error: string } {
  const found = db.getProjectMemoryByKey(projectId, key.trim());
  if (!found) return { error: `no memory note with key "${key}" on this project` };
  const existingKeys = new Set(db.listProjectMemoryKeys(projectId));
  // `mentions` rides ONLY on this single-note read (not memory_list, not the kickoff digest): the
  // entities (card/decision/path) this note cites that another live note also cites, capped at
  // MAX_MENTIONS with `mentionsTruncated` saying when the list was cut.
  const { matches, totalFound } = findConnectedMentions(db, projectId, found);
  return {
    ...withLinks(db, projectId, found, annotateBacklinks(db, projectId, found.key), findUnresolvedOutboundLinks(found, existingKeys)),
    mentions: matches,
    mentionsTruncated: totalFound > matches.length,
  };
}

/** A bounded cap on `memory_history`'s own `limit` param — independent of, and tighter than, the
 *  DB-layer per-key row cap ({@link Db.pruneProjectMemoryHistoryOverCap}, 50 rows); this just bounds one
 *  READ's result size regardless of how that cap is configured. */
export const MAX_MEMORY_HISTORY_LIMIT = 200;
const DEFAULT_MEMORY_HISTORY_LIMIT = 50;

/**
 * Card 5ccc2462: this key's append-only prior-text history, newest-first — a SEPARATE, cheap, on-demand
 * tool rather than a field folded into {@link readProjectMemory}/`memory_read`. Chosen over the field
 * because the two reads have different shapes and different costs: an ordinary `memory_read` is the
 * common, cheap path (one row, whatever its CURRENT text is) that every kickoff-adjacent lookup pays for,
 * while history grows (bounded, but still) as a note is edited over and over — folding it in would make
 * every plain `memory_read` pay to fetch data most callers never asked for. A note's CURRENT state and
 * its PAST states are also genuinely different questions ("what does this say now" vs. "what did this
 * used to say, and why did it change") — splitting them mirrors how Loom already keeps other append-only
 * audit logs (e.g. `gate_history`) as their own read path rather than attached to the live row they
 * describe. Does not error on an unknown/never-written key — returns `{entries:[]}`, since "no history
 * exists yet" is a normal, expected answer, not a fault (mirroring `memory_forget`'s own
 * idempotent-on-missing shape). `memory_forget` (round 2, card 5ccc2462) DELETES this key's history
 * entirely, in the same transaction as the live-row delete — a forgotten note's past text is gone, not
 * just hidden; a fresh `memory_write` under the same key afterward starts a brand-new lineage.
 */
export function readProjectMemoryHistory(
  db: Db, projectId: string, key: string, limit?: number,
): { entries: ProjectMemoryHistoryEntry[] } {
  const trimmedKey = key.trim();
  const boundedLimit = Math.min(Math.max(1, limit ?? DEFAULT_MEMORY_HISTORY_LIMIT), MAX_MEMORY_HISTORY_LIMIT);
  return { entries: db.getProjectMemoryHistory(projectId, trimmedKey, boundedLimit) };
}
