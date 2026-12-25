import fs from "node:fs";
import path from "node:path";
import { LOOM_HOME, isSingleProjectSegmentUnderRoot } from "../paths.js";
import { SPILL_INLINE_BUDGET_CHARS } from "../spill.js";
import { isValidEngineSessionId } from "../pty/engine-session-id.js";
import { TranscriptContentUnreadableError } from "../pty/transcript-text.js";
import { removeDirWithCleanRetry, type RemoveDirResult } from "../git/worktrees.js";
import {
  type TranscriptTurn,
  encodeProjectDir,
  engineTranscriptPath,
  resolveTranscriptFile as claudeResolveTranscriptFile,
  engineTranscriptExists as claudeEngineTranscriptExists,
  readTranscript as claudeReadTranscript,
  parseTranscriptFile as claudeParseTranscriptFile,
  TOOL_RESULT_BODY_CAP,
  listAllTranscriptIdsSync,
  listAllTranscriptIdsAsync,
  type TranscriptListing,
} from "../pty/claude-transcript.js";
import type { Session } from "@loom/shared";
import {
  resolveTranscriptFile as codexResolveTranscriptFile,
  transcriptExists as codexTranscriptExists,
  readTranscript as codexReadTranscript,
  parseTranscriptFile as codexParseTranscriptFile,
  snapshotTranscript as codexSnapshotTranscript,
  listAllRolloutIdsSync,
  listAllRolloutIdsAsync,
} from "../pty/codex-transcript.js";
import type { TranscriptParseOpts } from "../pty/adapter.js";

/**
 * HarnessAdapter seam: this file is the harness-AGNOSTIC half of transcript handling — pagination,
 * spill-to-scratch-file, and Loom's OWN archive store (`LOOM_HOME/archives`), all of which operate on the
 * generic {@link TranscriptTurn} shape and Loom's own on-disk layout, never a claude-format literal.
 * `encodeProjectDir`/`engineTranscriptPath`/`TOOL_RESULT_BODY_CAP` are re-exported UNCHANGED (claude-only
 * utilities with no codex equivalent — every real caller of these is itself already inside claude-only
 * code, e.g. `pty/host.ts`'s context-stats give-up ladder).
 *
 * @decision 2b099e48 — the claude-JSONL-specific half (path resolution, wire-format parsing) lives in
 * `pty/claude-transcript.ts`, never here; the codex rollout-JSONL-specific mirror lives in
 * `pty/codex-transcript.ts`. This file holds only the harness-agnostic pagination/spill/archive-store half.
 *
 * `resolveTranscriptFile`/`engineTranscriptExists`/`readTranscript`/`snapshotTranscript`/
 * `readArchivedTranscript` below take an optional trailing `harness` param and dispatch through {@link
 * transcriptOpsFor}, THE single resolution site — mirrors `PtyHost.findAnyLive`'s own shape.
 *
 * @decision 2ec60d9c — one resolver, not a per-caller conditional: scattering a `harness === "codex"`
 * check across this module's ~20 call sites would let the codex/claude branches drift independently, the
 * way the reverted `Live.kind` discriminator did (card `353f6dc4` M10).
 *
 * `harness` mirrors `Session.harness`'s own type exactly (undefined/null/`"claude"` ⇒ claude, today's
 * legacy default — zero data migration for the fleet's existing rows; `"codex"` ⇒ codex) so every call
 * site can pass a session's own `.harness` field verbatim.
 */
export type { TranscriptTurn };
export { encodeProjectDir, engineTranscriptPath, TOOL_RESULT_BODY_CAP };

/** Mirrors `Session.harness`'s own type (`@loom/shared`) — see this file's header doc. */
export type TranscriptHarness = "claude" | "codex" | null | undefined;

interface TranscriptOps {
  resolve(cwd: string, engineSessionId: string): string | null;
  exists(cwd: string, engineSessionId: string): boolean;
  read(cwd: string, engineSessionId: string, opts?: TranscriptParseOpts): TranscriptTurn[];
  parse(file: string, opts?: TranscriptParseOpts): TranscriptTurn[];
  snapshot(cwd: string, engineSessionId: string, projectId: string, sessionId: string): boolean;
  /** Every conversation id the folders {@link exists} searches hold, in one pass. */
  list(): TranscriptListing;
  listAsync(): Promise<TranscriptListing>;
}

const claudeOps: TranscriptOps = {
  list: () => listAllTranscriptIdsSync(),
  listAsync: () => listAllTranscriptIdsAsync(),
  resolve: claudeResolveTranscriptFile,
  exists: claudeEngineTranscriptExists,
  read: claudeReadTranscript,
  parse: claudeParseTranscriptFile,
  snapshot: claudeSnapshotTranscript,
};
const codexOps: TranscriptOps = {
  list: listAllRolloutIdsSync,
  listAsync: listAllRolloutIdsAsync,
  resolve: codexResolveTranscriptFile,
  exists: codexTranscriptExists,
  read: codexReadTranscript,
  parse: codexParseTranscriptFile,
  snapshot: codexSnapshotTranscript,
};

/** THE single harness-resolution site (see this file's header doc). */
function transcriptOpsFor(harness: TranscriptHarness): TranscriptOps {
  return harness === "codex" ? codexOps : claudeOps;
}

export function resolveTranscriptFile(cwd: string, engineSessionId: string, harness?: TranscriptHarness): string | null {
  return transcriptOpsFor(harness).resolve(cwd, engineSessionId);
}
export function engineTranscriptExists(cwd: string, engineSessionId: string, harness?: TranscriptHarness): boolean {
  return transcriptOpsFor(harness).exists(cwd, engineSessionId);
}
/** False only when the look worked and found nothing. A main root that cannot be read, a missing one too (a drive
 *  that is away reads so), proves no absence; only the archive may be missing. Takes `cwd` as a name only. */
export function engineTranscriptMayExist(cwd: string, engineSessionId: string, harness?: TranscriptHarness): boolean {
  try {
    if (engineTranscriptExists(cwd, engineSessionId, harness)) return true;
    const listing = transcriptOpsFor(harness).list();
    // An incomplete listing proves no absence, and neither does a root that holds no transcript at all.
    return "error" in listing || !!listing.vanished || listing.ids.size === 0 || listing.ids.has(engineSessionId);
  } catch {
    return true;
  }
}

/** `absent` is the ONLY answer that may mark a session dead or justify a delete. `empty`: the folder reads and holds
 *  no transcript Loom knows of. `unreadable`: the look itself failed. */
export type TranscriptState = "present" | "absent" | "empty" | "unreadable";
/** `retry` (on `empty`): a transcript was written at some time, so the folder may only be away for a moment. */
export interface TranscriptVerdict { state: TranscriptState; code?: string; retry?: boolean }
/** What a look is asked about. A whole session row is passed, so a later rule can read more of it. */
export type TranscriptSubject = Pick<Session, "cwd" | "engineSessionId" | "harness"> & { turnSeq?: number | null; ctxUpdatedAt?: string | null };
/** Every engine id any session row names, with its completed turns. */
export type StoredTranscriptIds = (harness: "claude" | "codex") => Iterable<{ id: string; turns: number }>;

/** A folder itself (never a link to one), created before `when`. False where the file system gives no creation time. */
function folderOlderThan(dir: string, when: string | null | undefined): boolean {
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && st.birthtimeMs > 0 && st.birthtimeMs < Date.parse(when ?? "");
  } catch { return false; }
}

/**
 * One look at the transcript folders, however many sessions are asked about: each harness is listed at most once.
 *
 * @decision 20ddf9da — "absent" needs a listing that answered AND holds at least one transcript a stored session
 * row names. An empty or foreign folder proves nothing about any one session.
 */
export class TranscriptLook {
  private readonly listings = new Map<"claude" | "codex", TranscriptListing>();
  private readonly facts = new Map<"claude" | "codex", { witness: boolean; everUsed: boolean }>();

  constructor(private readonly knownIds: StoredTranscriptIds) {}

  /** Takes the listings without holding the event loop; {@link of} then reads only memory. */
  static async preload(knownIds: StoredTranscriptIds, harnesses: Iterable<TranscriptHarness>): Promise<TranscriptLook> {
    const look = new TranscriptLook(knownIds);
    for (const h of new Set([...harnesses].map((x) => (x === "codex" ? "codex" as const : "claude" as const)))) {
      look.listings.set(h, await transcriptOpsFor(h).listAsync());
    }
    return look;
  }

  of(s: TranscriptSubject): TranscriptVerdict {
    const id = s.engineSessionId;
    if (!id) return { state: "absent" };
    const harness = s.harness === "codex" ? "codex" : "claude";
    let listing = this.listings.get(harness);
    if (listing && "ids" in listing && listing.ids.has(id)) return { state: "present" };
    // @decision 20ddf9da — a transcript that is SEEN always wins: look for the session's own file before any
    // listing failure can answer for it. The ordinary case costs this one stat and lists nothing.
    if (harness === "claude" && fs.existsSync(engineTranscriptPath(s.cwd, id))) return { state: "present" };
    if (!listing) {
      listing = transcriptOpsFor(harness).list();
      this.listings.set(harness, listing);
    }
    if ("error" in listing) {
      if (listing.partial?.has(id)) return { state: "present" };
      // A folder that is simply not there, on an install that never completed a turn, has nothing to wait for.
      return listing.rootMissing && !s.turnSeq && !this.factsOf(harness, new Set()).everUsed ? { state: "empty" } : { state: "unreadable", code: listing.error };
    }
    if (listing.ids.has(id)) return { state: "present" };
    // Renamed mid-look: what that folder held was not seen.
    if (listing.vanished) return { state: "unreadable", code: "ENOENT" };
    const { witness, everUsed } = this.factsOf(harness, listing.ids);
    // @decision 20ddf9da — without a witness, only a project folder older than the last MEASURED turn proves the file gone.
    // `ctxUpdatedAt` moves only when a transcript was read; `lastActivity` also moves on an exit, so never use it here.
    return witness || (harness === "claude" && folderOlderThan(path.dirname(engineTranscriptPath(s.cwd, id)), s.ctxUpdatedAt))
      ? { state: "absent" }
      : { state: "empty", retry: everUsed || !!s.turnSeq };
  }

  private factsOf(harness: "claude" | "codex", listed: ReadonlySet<string>): { witness: boolean; everUsed: boolean } {
    let facts = this.facts.get(harness);
    if (!facts) {
      facts = { witness: false, everUsed: false };
      for (const known of this.knownIds(harness)) {
        if (listed.has(known.id)) facts.witness = true;
        if (known.turns > 0) facts.everUsed = true;
        if (facts.witness && facts.everUsed) break;
      }
      this.facts.set(harness, facts);
    }
    return facts;
  }
}

/** True when nothing may be concluded yet and a later look may answer differently. */
export function transcriptInDoubt(v: TranscriptVerdict): boolean {
  return v.state === "unreadable" || (v.state === "empty" && !!v.retry);
}

/** `resume()` and its twins refused without marking anything. `retry`: a later look may succeed. */
export class TranscriptNotReadableError extends Error {
  readonly retry: boolean;
  constructor(readonly verdict: TranscriptVerdict) {
    const retry = transcriptInDoubt(verdict);
    super(verdict.state === "unreadable"
      ? `cannot resume yet: the transcript folder could not be read (${verdict.code}). Nothing was changed; try again once it is readable`
      : retry
        ? "cannot resume yet: the transcript folder holds no transcript at all that Loom knows. Nothing was changed; check that it is the right folder and mounted, then try again"
        : "cannot resume: the transcript folder holds no transcript at all, and this session never completed a turn, so there is nothing to resume. Start a new session");
    this.name = "TranscriptNotReadableError";
    this.retry = retry;
  }
}
/**
 * THE shared "does this stored engine id name a resumable conversation" predicate: the id must pass
 * `isValidEngineSessionId` (a planted/forged stored id is never resumable, mirroring `resume()`'s own
 * refusal) AND its transcript must exist. Every resumability predicate outside `resume()` calls this
 * instead of `engineTranscriptExists` directly, so a planted transcript can't vouch for an invalid id.
 */
export function storedEngineIdResumable(cwd: string, engineSessionId: unknown, harness?: TranscriptHarness): boolean {
  return isValidEngineSessionId(engineSessionId) && engineTranscriptExists(cwd, engineSessionId, harness);
}
/** `opts.withTs` is for human REST reads only — never an agent-facing MCP read (decision 0bcdd158). */
export function readTranscript(
  cwd: string, engineSessionId: string, harness?: TranscriptHarness, opts?: TranscriptParseOpts,
): TranscriptTurn[] {
  return transcriptOpsFor(harness).read(cwd, engineSessionId, opts);
}

/**
 * For a caller that DECIDES from "did this session ever do anything": `none` only when there is no transcript,
 * or it was read and holds no turn. `unread` = it is there and cannot be read, so it may hold any number: for
 * a caller that can ask again.
 */
export function transcriptTurnState(cwd: string, engineSessionId: string, harness?: TranscriptHarness): "turns" | "none" | "unread" {
  try { return readTranscript(cwd, engineSessionId, harness).length > 0 ? "turns" : "none"; }
  catch (e) {
    if (!(e instanceof TranscriptContentUnreadableError)) throw e;
    console.warn(`[transcript] not read: ${e.message}`);
    return "unread";
  }
}

/** {@link transcriptTurnState} for a caller that decides once: an unread transcript counts as having turns. */
export function transcriptMayHaveTurns(cwd: string, engineSessionId: string, harness?: TranscriptHarness): boolean {
  return transcriptTurnState(cwd, engineSessionId, harness) !== "none";
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Transcript PAGINATION — bound a single transcript_read to the tool-result token cap.
//
// A whole large transcript serialized in one shot overflows the MCP tool-result cap, spills to a temp
// file with one giant unpaginatable line, and forces a manual char-slice to read it. So instead we hand
// back ONE bounded page at a time, carrying enough metadata (totalTurns + nextOffset) that a caller can
// page deterministically start → nextOffset → … → null with NO gaps or overlaps and FULL coverage.
// ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Per-PAGE size budget (chars) for a transcript_read page. An ALIAS of {@link SPILL_INLINE_BUDGET_CHARS}
 * (spill.ts) — same underlying "MCP tool-result inline cap" figure, kept as its own exported name here
 * since call sites in this module already read as "the transcript page budget."
 *
 * @decision 26134f1a — CORRECTION: this budget bounds a page's SUM approximately; it does NOT prove a
 * page can "never overflow / spill" (an earlier version of this doc falsely claimed that). Never restate
 * that guarantee here without a fresh measurement against the engine's own truncation threshold.
 */
export const TRANSCRIPT_PAGE_CHAR_BUDGET = SPILL_INLINE_BUDGET_CHARS;

/** Hard ceiling on turns per page (independent of the char budget) — a defensive upper bound. */
export const DEFAULT_TRANSCRIPT_PAGE_TURNS = 400;

export interface TranscriptPage {
  turns: TranscriptTurn[];
  /** Total turns in the whole (un-paged) transcript — lets a caller know how much is left. */
  totalTurns: number;
  /** Start turn index of THIS page. */
  offset: number;
  /** Turns returned in THIS page. */
  returned: number;
  /** Offset to pass for the NEXT page, or null when this page reached the end of the (ranged) transcript. */
  nextOffset: number | null;
  /**
   * True when `nextOffset` was forced to null by {@link applyAggregateWalkCap} even though more turns
   * remained — the caller has walked far enough via offset->nextOffset chaining that continuing would
   * re-ingest an unbounded amount of the transcript. Switch to a targeted `turnRange` read instead.
   * Absent (not just false) on a page the cap never touched.
   */
  truncated?: boolean;
}

/**
 * Slice a rendered transcript into ONE bounded page. Pure + deterministic. A page starts at `offset`
 * (or `turnRange[0]`) and includes as many consecutive turns as fit under BOTH `limit` (turn count) and
 * {@link TRANSCRIPT_PAGE_CHAR_BUDGET} (serialized size) — but ALWAYS at least one turn, so a single
 * oversized turn can't stall paging. `turnRange` (`[startInclusive, endExclusive]`) bounds the
 * addressable window; pages within it are still budget-bounded. `nextOffset` is `offset + returned`
 * while more remains in the window, else null — so paging start → nextOffset → … → null covers the
 * whole window exactly once (no gaps, no overlaps).
 */
export function pageTranscript(
  all: TranscriptTurn[],
  opts: { offset?: number; limit?: number; turnRange?: [number, number] } = {},
): TranscriptPage {
  const total = all.length;
  const rawStart = opts.turnRange ? opts.turnRange[0] : (opts.offset ?? 0);
  const start = Math.max(0, Math.min(rawStart, total));
  // Exclusive end of the addressable window: turnRange[1] (clamped) or the whole transcript.
  const windowEnd = opts.turnRange ? Math.max(start, Math.min(opts.turnRange[1], total)) : total;
  const maxTurns = opts.limit !== undefined ? Math.max(1, opts.limit) : DEFAULT_TRANSCRIPT_PAGE_TURNS;
  const turns: TranscriptTurn[] = [];
  let chars = 0;
  for (let i = start; i < windowEnd && turns.length < maxTurns; i++) {
    const t = all[i];
    if (!t) break;
    // Approximate the turn's serialized footprint (SERIALIZED text — see serializedLen's own doc — plus
    // role + JSON key/quote/brace overhead).
    const size = turnCharSize(t);
    if (turns.length > 0 && chars + size > TRANSCRIPT_PAGE_CHAR_BUDGET) break; // always take ≥1 turn
    turns.push(t);
    chars += size;
  }
  const endIdx = start + turns.length;
  return { turns, totalTurns: total, offset: start, returned: turns.length, nextOffset: endIdx < windowEnd ? endIdx : null };
}

/**
 * `JSON.stringify(text).length` — the SERIALIZED size `ok()` actually emits over the wire, not the raw
 * char count (card 91fef05a, reviewer finding 2). Escaped newlines/quotes/backslashes/control chars can
 * grow a turn's real footprint well past its raw length (a JSON-heavy tool_result turn can run ~1.3–2×
 * its raw size) — every budget check in this module must bound against what actually reaches the
 * tool-result cap, never an underestimate of it.
 */
function serializedLen(text: string): number {
  return JSON.stringify(text).length;
}

/**
 * Nudge `idx` back by one UTF-16 code unit if it falls INSIDE a surrogate pair (e.g. an emoji) — a bare
 * slice at `idx` would otherwise split the pair, leaving a lone/corrupted code unit at the boundary.
 */
function surrogateSafeIndex(text: string, idx: number): number {
  if (idx > 0 && idx < text.length) {
    const before = text.charCodeAt(idx - 1);
    const at = text.charCodeAt(idx);
    if (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) return idx - 1;
  }
  return idx;
}

/** Approximate a turn's serialized footprint the same way {@link pageTranscript} does. */
function turnCharSize(t: TranscriptTurn): number {
  return serializedLen(t.text) + t.role.length + 40;
}

/**
 * Bounded "last N turns" read: like `all.slice(-n)`, but capped to {@link TRANSCRIPT_PAGE_CHAR_BUDGET}
 * so a large `n` (or large turns) can't bypass the page budget the way a bare slice used to — this was
 * the one read path in the module that skipped the budget entirely. Always keeps at least the single
 * most recent turn, and always keeps the MOST RECENT turns (trims from the OLDER end of the requested
 * window when the budget is exceeded), mirroring pageTranscript's own "always take >=1" rule.
 */
export function lastNTurns(all: TranscriptTurn[], n: number): TranscriptTurn[] {
  const want = Math.max(1, n);
  const start = Math.max(0, all.length - want);
  let chars = 0;
  let firstIncluded = all.length;
  for (let i = all.length - 1; i >= start; i--) {
    const t = all[i];
    if (!t) break;
    const size = turnCharSize(t);
    if (firstIncluded < all.length && chars + size > TRANSCRIPT_PAGE_CHAR_BUDGET) break; // always take >=1
    chars += size;
    firstIncluded = i;
  }
  return all.slice(firstIncluded);
}

/**
 * Aggregate ceiling (chars) on ONE caller's sequential offset -> nextOffset walk through a transcript.
 * A single page is already bounded by {@link TRANSCRIPT_PAGE_CHAR_BUDGET}, but nothing stopped a caller
 * from looping start -> nextOffset arbitrarily many times and re-ingesting an entire (possibly
 * multi-megabyte) transcript page by page. 10 pages (~480KB, ~120K tokens) is generous headroom for a
 * real investigation; walking further should be a deliberate turnRange-targeted read, not a blind loop.
 */
export const TRANSCRIPT_AGGREGATE_CHAR_BUDGET = TRANSCRIPT_PAGE_CHAR_BUDGET * 10;

/**
 * Per-process tracker of chars consumed by a caller's IN-PROGRESS sequential offset-walk of one
 * transcript, keyed by an identity for "this transcript" (e.g. its engineSessionId). A single
 * pageTranscript() call can't tell a chained offset:nextOffset continuation apart from a fresh direct
 * jump to some offset — both arrive as the same bare {offset} — so the walk is tracked explicitly here
 * instead, mirroring the daemon's other per-session in-memory trackers (e.g. the companion's trust
 * windows). Bounded to a small number of concurrently in-progress walks (evicted oldest-first) so this
 * can never grow unbounded over a long daemon lifetime.
 */
const MAX_TRACKED_WALKS = 200;
const walkState = new Map<string, { consumed: number; expectedOffset: number }>();

/**
 * Apply the aggregate walk cap to a page {@link pageTranscript} just produced, keyed by `walkKey`. A
 * call that CONTINUES the walk this key is already tracking (its `requestedOffset` matches the
 * previous page's `nextOffset`) accumulates onto that walk's running total; anything else — a fresh
 * read, a direct jump, a different turnRange — starts a new walk at 0 and is never penalized by an
 * unrelated prior walk. Once the walk's cumulative served chars reach
 * {@link TRANSCRIPT_AGGREGATE_CHAR_BUDGET}, the page is returned with `nextOffset` forced to null and
 * `truncated:true` — even though pageTranscript itself had more to give — so a caller can't keep
 * looping past the cap; it must switch to a targeted turnRange read instead. A page whose `nextOffset`
 * was ALREADY null (the walk finished naturally, within budget) passes through untouched.
 */
export function applyAggregateWalkCap(walkKey: string, requestedOffset: number, page: TranscriptPage): TranscriptPage {
  if (page.nextOffset === null) {
    walkState.delete(walkKey);
    return page;
  }
  const prior = walkState.get(walkKey);
  const continuing = prior !== undefined && prior.expectedOffset === requestedOffset;
  const consumed = (continuing ? prior.consumed : 0) + page.turns.reduce((sum, t) => sum + turnCharSize(t), 0);
  if (consumed >= TRANSCRIPT_AGGREGATE_CHAR_BUDGET) {
    walkState.delete(walkKey);
    return { ...page, nextOffset: null, truncated: true };
  }
  if (!walkState.has(walkKey) && walkState.size >= MAX_TRACKED_WALKS) {
    const oldest = walkState.keys().next().value;
    if (oldest !== undefined) walkState.delete(oldest);
  }
  walkState.set(walkKey, { consumed, expectedOffset: page.nextOffset });
  return page;
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Turns-response BOUNDING — a page/lastN/bare-array result can still overflow the tool-result cap even
// though `pageTranscript` bounds page SIZE, because it always includes >=1 turn regardless of that
// turn's own size (a single message can legitimately carry many/large tool_result blocks — e.g. a
// batch of browser_snapshot calls). Card 605988ab: `worker_transcript`/`transcript_read` previously
// handed such a page straight to `JSON.stringify`, which escapes every real newline INSIDE a turn's
// own text into a literal two-char `\n`, collapsing the response into one unpageable line once the
// host engine's own overflow-spill kicked in.
// ──────────────────────────────────────────────────────────────────────────────────────────────

// @decision 26134f1a — transcript responses NEVER spill to disk, not even Loom's own scratch dir (no
// deny rule covers it — would reopen the cross-session side door this closes). Truncate inline instead.

/** Small, fixed tail kept alongside the head when there's room for it (see {@link truncateWithMarker}). */
const TRUNCATION_TAIL_CHARS = 2000;
/** Reserved headroom for the marker line itself — its exact length varies with digit count. */
const TRUNCATION_MARKER_HEADROOM = 120;

/**
 * Truncate `text` to fit within `capChars`, keeping the HEAD and — when `capChars` is comfortably
 * larger than the tail+marker overhead — a short TAIL too, with an explicit marker naming exactly how
 * much survived vs. the original length. Pure, disk-free.
 *
 * `capChars` bounds the SERIALIZED size (see {@link serializedLen}'s own doc — card 91fef05a, reviewer
 * finding 2), not the raw char count: a raw head/tail slice can itself contain chars that expand under
 * `JSON.stringify` (embedded newlines/quotes/control chars), so a fixed raw-length slice is not
 * guaranteed to serialize within `capChars` on its own. Binary-searches the largest raw `headChars` whose
 * SERIALIZED candidate (head + marker + tail) still fits.
 *
 * CORRECTION (card 91fef05a): an earlier version of this doc claimed "never returns longer than
 * capChars" unconditionally — false for a `capChars` smaller than the marker text's own fixed overhead
 * (~{@link TRUNCATION_MARKER_HEADROOM} chars), where even a zero-head, zero-tail candidate (the marker
 * alone) can still exceed it. Every REAL caller in this module passes `capChars` derived from {@link
 * TRANSCRIPT_PAGE_CHAR_BUDGET} (tens of thousands of chars) minus a small per-turn overhead — comfortably
 * above that floor — so the guarantee holds in practice; it is not a proof for an arbitrary `capChars`.
 */
function truncateWithMarker(text: string, capChars: number): string {
  if (serializedLen(text) <= capChars) return text;
  let tailChars = capChars > TRUNCATION_TAIL_CHARS * 3 ? TRUNCATION_TAIL_CHARS : 0;
  const buildCandidate = (headChars: number, tail: number): string => {
    // surrogateSafeIndex keeps a UTF-16 surrogate pair (e.g. an emoji) intact at the cut — a bare
    // `slice` can split one in half, leaving a lone/corrupted code unit at the boundary. The marker's
    // own "N of M" count is derived from the ACTUAL kept lengths (post-trim), never the requested
    // headChars/tail, so it stays accurate even when a boundary got nudged.
    const head = text.slice(0, surrogateSafeIndex(text, headChars));
    const tailStart = tail > 0 ? surrogateSafeIndex(text, text.length - tail) : text.length;
    const tailText = tail > 0 ? text.slice(tailStart) : "";
    const marker = `\n\n[TRUNCATED: showing ${head.length + tailText.length} of ${text.length} chars of this turn]\n\n`;
    return head + marker + tailText;
  };
  // If even a zero-head candidate (marker + full tail alone) overflows capChars, drop the tail — a
  // head-only shape can always be shrunk down to an empty head to fit, so it's the safe fallback.
  if (tailChars > 0 && serializedLen(buildCandidate(0, tailChars)) > capChars) tailChars = 0;
  // Raw length is always <= its own serialized length, so capChars is a safe starting upper bound for
  // the head-char binary search below.
  let lo = 0;
  let hi = Math.max(0, capChars);
  let headChars = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (serializedLen(buildCandidate(mid, tailChars)) <= capChars) {
      headChars = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return buildCandidate(headChars, tailChars);
}

/**
 * Bound a turns-bearing MCP response to {@link TRANSCRIPT_PAGE_CHAR_BUDGET} — the SAME budget
 * `pageTranscript`/`lastNTurns` already bound a page to, so a normal multi-turn page they've already
 * kept within budget is untouched; only the genuine ">=1 turn forced past budget" edge case (a single
 * oversized turn, or a `lastN` selection dominated by one) triggers truncation. Because `pageTranscript`/
 * `lastNTurns` only ever let ONE turn push the total over budget (every other turn was already excluded
 * by their own budget check before being added), truncating per-turn — rather than the whole rendered
 * blob — is sufficient: each turn whose OWN rendered size alone exceeds the budget gets its `text`
 * replaced by `truncateWithMarker`'s head(+tail); every other turn is untouched.
 *
 * BELOW the cap: byte-identical to before — `envelope` (if any) with the real `turns` array attached,
 * or the bare `turns` array itself when `envelope` is null.
 * ABOVE the cap: the offending turn(s)' `text` is truncated in place (head, an explicit
 * `[TRUNCATED: showing N of M chars of this turn]` marker, and a short tail when there's room) — the
 * response shape stays a `turns` array either way, just with that one field bounded. Any envelope
 * metadata (totalTurns/offset/returned/nextOffset/…) stays inline either way.
 */
export function spillableTurnsResponse(turns: TranscriptTurn[], envelope: Record<string, unknown> | null): unknown {
  const bounded = turns.map((t) => {
    const overhead = t.role.length + 40;
    if (serializedLen(t.text) + overhead <= TRANSCRIPT_PAGE_CHAR_BUDGET) return t;
    return { ...t, text: truncateWithMarker(t.text, Math.max(0, TRANSCRIPT_PAGE_CHAR_BUDGET - overhead)) };
  });
  return envelope ? { ...envelope, turns: bounded } : bounded;
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Session Archive — transcript SNAPSHOT.
//
// Loom does NOT own transcripts; a session goes `resumability:"dead"` precisely BECAUSE Claude's
// JSONL was deleted. So preserve (at EXIT, while the JSONL still exists) and archive (a later UI
// tidy) are separate. snapshotTranscript copies the live JSONL into LOOM_HOME so an archived
// session keeps a readable transcript even after Claude prunes the original. The snapshot is keyed
// by (projectId, sessionId) — NOT the engine id — so it survives even if the engine id is reused.
// ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Absolute path to a session's archived transcript snapshot under LOOM_HOME, CONFINED to the archive
 * store. SECURITY: `projectId`/`sessionId` are CALLER-CONTROLLED on the auditor read path
 * (transcript_read archived, registered on BOTH the auditor + workspace-auditor routers), so a hostile id
 * must NOT escape `<LOOM_HOME>/archives` and read an arbitrary host `*.jsonl` (Claude's own session
 * transcripts, secrets). Confining HERE — at the single source every caller funnels through — protects
 * EVERY caller (read + write) and BOTH router surfaces, not just one tool. Mirrors repo-read's
 * `resolveWithin` gate and rejects all THREE escape classes: a `..` TRAVERSAL (`path.resolve` would walk
 * out of the root), an ABSOLUTE id (`path.resolve` discards the root), and a SYMLINK inside the store that
 * points OUT (realpath re-check). A legitimate id resolves byte-identically. */
export function archivedTranscriptPath(projectId: string, sessionId: string): string {
  // Realpath the archives root so a symlinked LOOM_HOME (e.g. macOS /tmp -> /private/tmp) still compares
  // correctly; fall back to the lexical resolve when the dir doesn't exist yet (no snapshot captured).
  const rawRoot = path.resolve(LOOM_HOME, "archives");
  let root: string;
  try { root = fs.realpathSync(rawRoot); } catch { root = rawRoot; }
  const within = (p: string) => p === root || p.startsWith(root + path.sep);
  const abs = path.resolve(root, projectId, `${sessionId}.jsonl`);
  if (!within(abs)) throw new Error("archived transcript path escapes the archives root");
  // Defeat a symlink inside the store that resolves OUTSIDE it: realpath the (existing) target and
  // re-check. ENOENT just means no snapshot yet — the lexical check above already confines it.
  try {
    const real = fs.realpathSync(abs);
    if (!within(real)) throw new Error("archived transcript path escapes the archives root (symlink)");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  return abs;
}

/** Whether a transcript snapshot was captured for this session. False on a confinement escape (never throws). */
export function archivedTranscriptExists(projectId: string, sessionId: string): boolean {
  try { return fs.existsSync(archivedTranscriptPath(projectId, sessionId)); }
  catch { return false; }
}

/**
 * Session ids (within one project's archive dir) that have a captured snapshot — ONE `readdir` instead
 * of a per-row `fs.existsSync` stat. Built for bulk-enriching an archived-sessions list page: a caller
 * enriching N rows across P distinct projects does P readdirs total, not N stats (the archived-sessions
 * gateway routes were measured doing N synchronous stats per request, 2137 rows ⇒ 500ms+ of blocked
 * event loop — see project-memory `perf-profile-2026-07-16-findings`). Empty set if the project has no
 * archive dir yet or `projectId` fails the same confinement check `archivedTranscriptPath` applies
 * (never throws). Mirrors that function's root — keep the two in sync if the archive layout changes.
 */
export function archivedSnapshotIds(projectId: string): Set<string> {
  const rawRoot = path.resolve(LOOM_HOME, "archives");
  let root: string;
  try { root = fs.realpathSync(rawRoot); } catch { root = rawRoot; }
  const dir = path.resolve(root, projectId);
  const ids = new Set<string>();
  if (dir !== root && !dir.startsWith(root + path.sep)) return ids; // confinement escape — same as archivedTranscriptPath
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return ids; }
  for (const name of entries) {
    if (name.endsWith(".jsonl")) ids.add(name.slice(0, -".jsonl".length));
  }
  return ids;
}

/**
 * Best-effort snapshot of a session's engine transcript into the archive store. Called on the
 * onExit transition (while the JSONL still exists). NEVER throws — the exit path must not be
 * blocked. Idempotent: re-copies only when the snapshot is missing or older than the source (so a
 * resumed-then-exited session refreshes its snapshot). Returns true iff a snapshot now exists.
 * An already-dead session (no source JSONL) → no snapshot (returns false; the archive row then
 * shows metadata only). Copy is atomic (temp + rename) so a concurrent read never sees a partial.
 *
 * The claude-specific copy logic (below) is this module's own `claudeOps.snapshot` — codex reuses its
 * OWN already-complete implementation (`pty/codex-transcript.ts#snapshotTranscript`, `codexOps.snapshot`)
 * rather than a second copy of the same atomic-temp-file dance; both are selected through the SAME
 * {@link transcriptOpsFor} resolution site every other function in this module goes through.
 */
function claudeSnapshotTranscript(
  cwd: string, engineSessionId: string, projectId: string, sessionId: string,
): boolean {
  try {
    const src = claudeResolveTranscriptFile(cwd, engineSessionId);
    if (!src) return false; // already-dead session — nothing to preserve
    const dest = archivedTranscriptPath(projectId, sessionId);
    try {
      const d = fs.statSync(dest);
      const s = fs.statSync(src);
      if (d.mtimeMs >= s.mtimeMs) return true; // snapshot already current — idempotent no-op
    } catch { /* no snapshot yet — fall through and create it */ }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest); // atomic publish
    return true;
  } catch {
    return false; // BEST-EFFORT — a snapshot failure must never disturb the exit path
  }
}

export function snapshotTranscript(
  cwd: string, engineSessionId: string, projectId: string, sessionId: string, harness?: TranscriptHarness,
): boolean {
  return transcriptOpsFor(harness).snapshot(cwd, engineSessionId, projectId, sessionId);
}

/** Render an archived snapshot with the SAME parser {@link readTranscript} would use for this harness —
 *  a Loom archive snapshot is a raw copy of the engine's own transcript file, so its wire format matches
 *  whichever harness produced it. [] when no snapshot exists. */
export function readArchivedTranscript(
  projectId: string, sessionId: string, harness?: TranscriptHarness, opts?: TranscriptParseOpts,
): TranscriptTurn[] {
  const file = archivedTranscriptPath(projectId, sessionId);
  if (!fs.existsSync(file)) return [];
  return transcriptOpsFor(harness).parse(file, opts);
}

/** Best-effort removal of a session's transcript snapshot (on permanent delete). Never throws. */
export function deleteArchivedTranscript(projectId: string, sessionId: string): void {
  try { fs.rmSync(archivedTranscriptPath(projectId, sessionId), { force: true }); } catch { /* best-effort */ }
}

/** Injectable seam for {@link deleteProjectArchives} — mirrors `DeleteProjectWorkDirDeps`
 *  (projects/work-dir.ts) exactly. Lets a test simulate a wedged (never-settling) removal, or a clean
 *  reject-then-succeed sequence, without real filesystem flakiness. Real callers never pass this. */
export interface DeleteProjectArchivesDeps {
  removeDir?: (target: string, timeoutMs: number) => Promise<RemoveDirResult>;
  timeoutMs?: number;
}

/**
 * Card c2fc8d84 — ONE-OFF human delete of a potentially large transcript-snapshot tree, with no later
 * sweep ever revisiting it, same posture as `projects/work-dir.ts`'s `DELETE_PROJECT_WORK_DIR_TIMEOUT_MS`
 * (see that constant's own doc for the full reasoning: a long budget pins no daemon resource while it
 * waits — `killableRemoveDir` runs a disposable CHILD process, never the libuv threadpool — so the only
 * cost is the human-only `DELETE /api/projects/:id/permanent` response settling later in the genuinely
 * wedged case). 10 minutes.
 */
const DELETE_PROJECT_ARCHIVES_TIMEOUT_MS = 600_000;

/** Same shape/reasoning as `DELETE_PROJECT_WORK_DIR_CLEAN_RETRY_ATTEMPTS`/`..._DELAY_MS`
 *  (projects/work-dir.ts) — a transient EBUSY/EPERM handle-lag is worth a couple of short retries; a
 *  genuinely KILLED (wedged) or REJECTED (never-started) removal is NEVER retried. */
const DELETE_PROJECT_ARCHIVES_CLEAN_RETRY_ATTEMPTS = 3;
const DELETE_PROJECT_ARCHIVES_CLEAN_RETRY_DELAY_MS = 500;

/**
 * Best-effort removal of ALL transcript snapshots for a project (on PERMANENT project delete) — drops
 * the whole `LOOM_HOME/archives/<projectId>` dir in one shot, so no orphan snapshot survives the
 * cascade. Never throws (mirrors deleteArchivedTranscript). A project with no snapshots dir is a no-op.
 *
 * @decision c2fc8d84 — moved off a synchronous `fs.rmSync` (blocked the EVENT LOOP on a wedged handle)
 * onto `removeDirWithCleanRetry` (git/worktrees.ts), same shape as `deleteProjectWorkDir`; also refuses
 * a non-UUID/traversal `projectId` via the shared `isSingleProjectSegmentUnderRoot` (paths.ts).
 */
export async function deleteProjectArchives(projectId: string, deps: DeleteProjectArchivesDeps = {}): Promise<void> {
  const archivesRoot = path.join(LOOM_HOME, "archives");
  const dir = path.join(archivesRoot, projectId);
  if (!isSingleProjectSegmentUnderRoot(archivesRoot, dir, projectId)) {
    // eslint-disable-next-line no-console
    console.warn(`[sessions] deleteProjectArchives REFUSED — projectId is not a single UUID-shaped path segment directly under LOOM_HOME/archives: ${JSON.stringify(projectId)}`);
    return;
  }
  const outcome = await removeDirWithCleanRetry(dir, {
    timeoutMs: deps.timeoutMs ?? DELETE_PROJECT_ARCHIVES_TIMEOUT_MS,
    attempts: DELETE_PROJECT_ARCHIVES_CLEAN_RETRY_ATTEMPTS,
    delayMs: DELETE_PROJECT_ARCHIVES_CLEAN_RETRY_DELAY_MS,
    removeDir: deps.removeDir,
  });
  if (!outcome.result.removed) {
    const reason = outcome.kind === "rejected"
      ? `removal failed to start: ${outcome.rejectionMessage}`
      : outcome.kind === "wedged" ? "genuinely wedged — killed the removal child" : "clean failure after retries";
    // A human permanent-delete has no later sweep to retry this — this warning is the only trail.
    // eslint-disable-next-line no-console
    console.warn(`[sessions] deleteProjectArchives COULD NOT remove the archives dir for project ${projectId} (${reason}): ${dir} left on disk.`);
  }
}
