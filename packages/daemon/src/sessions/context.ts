import fs from "node:fs";
import path from "node:path";
import { engineTranscriptPath, resolveTranscriptFile } from "./transcript.js";

export interface ContextStats {
  /** Tokens the model carried as INPUT on the most recent turn ≈ current context occupancy. */
  inputTokens: number;
  /** Assistant turns so far (coarse secondary signal). */
  turns: number;
  /** Model id from the most recent assistant line (e.g. "claude-opus-4-8"); null if absent. */
  model: string | null;
  /**
   * The LAST assistant turn's TEXT-ONLY reply — concatenated `content[].type==="text"` blocks, with
   * `tool_use` blocks (and any `tool_result`, which only ever appear on a `user`-role line anyway)
   * deliberately excluded. This is exactly what the interactive TUI shows the user as the model's own
   * spoken response. Used by host.ts to scan for the weekly/account usage-cap TEXT sentinel
   * (isWeeklyUsageLimitSentinel) off this SAME single-pass read (card b16320bc review: avoid a second
   * full transcript parse on the Stop hot path) — narrower than a raw-transcript render specifically so
   * a tool call's JSON args or a tool result's file dump can never masquerade as the model's own words.
   * null if no assistant line carries text content.
   */
  lastAssistantText: string | null;
  /**
   * The LAST real (human-submitted) "user"-role turn's raw text — a plain string content is returned
   * verbatim; an array-content turn concatenates its `text` blocks. A `type:"user"` transcript line whose
   * content is ENTIRELY `tool_result` blocks (Claude Code's on-disk encoding for a tool's return value,
   * not anything a human typed — see transcript.ts's `classifyRole`) is skipped, so this always reflects
   * the last turn a human/Loom actually SUBMITTED, not an intervening tool result. Used by host.ts's
   * bare-pasted-text-placeholder tripwire (paste-tripwire.ts) to compare against `live.lastPrompt` — the
   * exact text `submit()` sent — off this SAME single-pass read. null if no such line exists.
   */
  lastUserText: string | null;
}

function num(x: unknown): number {
  return typeof x === "number" ? x : 0;
}

/** Text-only extraction from an assistant message's `content` array — tool_use/tool_result excluded. */
function textOnlyContent(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const c of content as Array<Record<string, unknown> | null>) {
    if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.length ? parts.join("\n") : null;
}

/**
 * A transcript line as an entry, or `null` for a line to skip: blank, not JSON, or JSON that is not an object
 * (`null`, a list, a number). Every fold reads lines through this.
 *
 * @decision 7080d68c — a fold must never throw on a line's content: the line stays in the file, so the throw
 * comes back on every read and takes the other sessions' sampling with it.
 */
function parseEntry(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  let o: unknown;
  try { o = JSON.parse(line); } catch { return null; }
  return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
}

/** True iff `content` is a non-empty array of ONLY `tool_result` blocks (mirrors transcript.ts's classifyRole).
 *  Exported (card 5d068eec) so `pty/host.ts`'s give-up transcript-growth corroboration can reuse the SAME
 *  "is this user line real, or just a tool result" rule this module already established, rather than a
 *  second independent copy drifting from it. */
export function isToolResultOnly(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b) => b !== null && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result")
  );
}

/** Raw text of a "user"-role message: a string content verbatim, or array "text" blocks joined. Exported
 *  (card 5d068eec) for the same reuse reason as {@link isToolResultOnly}. */
export function userTurnText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const c of content as Array<Record<string, unknown> | null>) {
    if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.length ? parts.join("\n") : null;
}

/**
 * Measure a session's current engine-context occupancy by reading its ENTIRE transcript JSONL — ONE
 * single-pass whole-file read + per-line `JSON.parse`, O(file size) in both (card b16320bc review folded
 * the last-assistant-text scan into this SAME loop rather than a second full-file parse, since a long
 * session's JSONL can be multi-MB and this runs on the M2-sensitive synchronous Stop-hook chokepoint —
 * that review halved the CONSTANT, it did not change the ORDER).
 *
 * ⚠️ NOT a tail-scan, despite the name this once had (card 21a77e85 — filed after the earlier "cheap
 * tail-read" framing here and at the call site turned out false; `:91`/`:98` read + parse every line).
 * A genuine BOUNDED tail-scan is not implementable for this function's contract: `turns` is a count of
 * assistant lines across the WHOLE session (a windowed read would silently undercount every turn outside
 * the window, not approximate it), and `lastUserTurnText` skips every tool-result-only "user" line to
 * find the last REAL human-submitted turn — which a long single agentic exchange (many tool calls, no new
 * human input) can push arbitrarily far from EOF. Measured on a real 8.4 MB / 688-line transcript on this
 * host: the last real user turn sat at line 21 — 97% of the file (666 lines) was tool traffic emitted
 * AFTER it, well past any plausible fixed-size tail window. Re-measured whole-file cost on 7 real
 * transcripts on this host (20 KB → 0.5 ms … 8.4 MB → 44 ms, ~linear) — comparable order of magnitude to
 * the original 25.8 KB → 0.5 ms / 6.6 MB → 103 ms finding; both are ~two orders of magnitude below the
 * ~40s give-up/park budget, so this cost is real but not what drives a park (see card 21a77e85's own
 * §BOUND).
 * The LAST assistant turn's `usage` approximates how much the model is now carrying as input:
 * input_tokens + cache_read + cache_creation (the cache fields hold the bulk of a warm context).
 * `turns` counts assistant lines (with a message) as a coarse secondary signal.
 * Returns null if the transcript file is missing or no assistant line carries usage.
 *
 * @decision 7c1fc117 — resolves via {@link resolveTranscriptFile}, not the bare computed path alone — a
 * miss on the bare path used to fail SILENTLY and permanently freeze the persisted context counter with
 * zero signal. Defense-in-depth only; see host.ts's SessionStart handler for the other, more common cause.
 */
export function readContextStats(cwd: string, engineSessionId: string): ContextStats | null {
  const file = resolveTranscriptFile(cwd, engineSessionId);
  if (!file) return null; // not found at the computed path OR anywhere under ~/.claude/projects
  let readFailed = false;

  let turns = 0;
  let lastUsage: Record<string, unknown> | null = null;
  let lastModel: string | null = null;
  let lastText: string | null = null;
  let lastUserTurnText: string | null = null;
  for (const line of transcriptLines(file, () => { readFailed = true; })) {
    const o = parseEntry(line);
    if (!o) continue;
    if (o.type === "user" && o.message) {
      const msg = o.message as { content?: unknown };
      if (!isToolResultOnly(msg.content)) {
        const t = userTurnText(msg.content);
        if (t !== null) lastUserTurnText = t; // …the last REAL (non-tool-result) user turn's raw text
      }
      continue;
    }
    if (o.type !== "assistant" || !o.message) continue;
    // Claude Code injects a SYNTHETIC assistant-role line on a transient API error — not a real model
    // turn: model:"<synthetic>", an all-zero (but truthy) usage object, and `isApiErrorMessage:true` on
    // the raw line itself. Discriminate on `isApiErrorMessage` rather than `message.model==="<synthetic>"`:
    // it's the CLI's own purpose-built flag for exactly this condition, whereas the "<synthetic>" model
    // sentinel is a broader "no real model call happened" marker the CLI is not confirmed to reserve for
    // API errors alone — using it here risks silently skipping some OTHER synthetic-but-legitimate line.
    // (Single measured specimen — see card 73263d73 — so treat this as the precise, narrowly-scoped
    // discriminator rather than a verified-exhaustive one.) Skipped from `lastUsage`/`lastModel`/`lastText`
    // AND `turns`, so neither the last-wins fields nor the running turn count are corrupted by it.
    if (o.isApiErrorMessage === true) continue;
    turns++;
    const msg = o.message as { usage?: Record<string, unknown>; model?: string; content?: unknown };
    if (msg.usage) lastUsage = msg.usage; // keep the most recent turn's usage
    if (typeof msg.model === "string") lastModel = msg.model; // …and its model id
    const text = textOnlyContent(msg.content);
    if (text !== null) lastText = text; // …and its text-only reply (independent of whether usage was present)
  }

  if (!lastUsage) return null; // assistant lines but none with usage (or no assistant lines)
  const inputTokens =
    num(lastUsage.input_tokens) +
    num(lastUsage.cache_read_input_tokens) +
    num(lastUsage.cache_creation_input_tokens);
  if (readFailed) return null; // a part of the file is not its last turn
  return { inputTokens, turns, model: lastModel, lastAssistantText: lastText, lastUserText: lastUserTurnText };
}

/** Both readers say this once for each line they leave out. */
function warnLineLeftOut(file: string, maxLineBytes: number): void {
  console.warn(`[transcript] ${path.basename(file)}: a line over ${maxLineBytes} bytes is left out`);
}

/**
 * Every line of `file`, the way `split("\n")` gives them, read a piece at a time: a transcript can be larger
 * than one string holds. A line over `maxLineBytes` is left out. A file that cannot be opened or read ends
 * the lines early and calls `onFailed`.
 *
 * @decision 7080d68c — never read a whole transcript into one string: over about 512 MiB it throws, and the
 * context counters and run costs went quiet.
 */
export function* transcriptLines(
  file: string, onFailed: () => void, bounds: { pieceBytes: number; maxLineBytes: number } = { pieceBytes: TAIL_PIECE_BYTES, maxLineBytes: TAIL_MAX_LINE_BYTES },
): Generator<string> {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { onFailed(); return; }
  try {
    let rest: Buffer[] = []; // the unterminated line so far
    let restBytes = 0;
    let skipping = false;
    // Most transcripts are small: no larger buffer than the file needs.
    let size: number;
    try { size = fs.fstatSync(fd).size; } catch { onFailed(); return; }
    const piece = Buffer.alloc(Math.max(1, Math.min(bounds.pieceBytes, size + 1)));
    for (;;) {
      let got: number;
      try { got = fs.readSync(fd, piece, 0, piece.length, null); } catch { onFailed(); return; }
      if (got === 0) break;
      let start = 0;
      for (let nl = piece.indexOf(0x0a); nl !== -1 && nl < got; nl = piece.indexOf(0x0a, start)) {
        if (!skipping) {
          if (restBytes + nl - start > bounds.maxLineBytes) warnLineLeftOut(file, bounds.maxLineBytes);
          else yield rest.length === 0 ? piece.toString("utf8", start, nl) : Buffer.concat([...rest, piece.subarray(start, nl)]).toString("utf8");
        }
        rest = [];
        restBytes = 0;
        skipping = false;
        start = nl + 1;
      }
      if (skipping || start === got) continue;
      restBytes += got - start;
      if (restBytes > bounds.maxLineBytes) { warnLineLeftOut(file, bounds.maxLineBytes); rest = []; skipping = true; }
      else rest.push(Buffer.from(piece.subarray(start, got))); // copied: the next read overwrites `piece`
    }
    if (!skipping) yield Buffer.concat(rest).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Cumulative usage summed across ALL of a run's turns (Agent Runs #2 — the per-run cost meter source). */
export interface RunUsageStats {
  /** Cumulative BILLED input tokens (Σ input_tokens across turns) — NOT cache (priced separately). */
  inputTokens: number;
  /** Cumulative billed OUTPUT tokens (Σ output_tokens). */
  outputTokens: number;
  /** Cumulative cache-CREATION (write) tokens (Σ cache_creation_input_tokens). */
  cacheCreationTokens: number;
  /** Cumulative cache-READ tokens (Σ cache_read_input_tokens). */
  cacheReadTokens: number;
  /** Number of distinct assistant turns counted (deduped by message id). */
  turns: number;
  /** Model id from the last assistant line carrying one (sizes the per-model price). */
  model: string | null;
}

/**
 * Mutable running total that folds a transcript's assistant lines into a cumulative RunUsageStats. Kept
 * as a struct (not a closure) so the SAME per-line fold is shared by both the full-file `readRunUsageFromFile`
 * and the incremental `IncrementalRunUsageReader` — this is what makes the incremental cumulative
 * BYTE-IDENTICAL to a full parse by construction (identical per-line semantics, identical whole-file dedup).
 * `seen` (the message.id dedup set) is part of the accumulator precisely so it can PERSIST across
 * incremental chunks — a duplicate line-group that straddles a chunk boundary is still counted once.
 */
interface UsageAccumulator {
  /** message.ids already counted — dedup spans the WHOLE file (and, incrementally, ALL prior chunks). */
  seen: Set<string>;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turns: number;
  /** Last assistant model seen (set from ANY assistant line with a model, even one without usage). */
  model: string | null;
  /** True once ≥1 usage-bearing line has been read (counted or not) — gates the null return (no usage → null). */
  sawUsage: boolean;
  /** Epoch ms: a usage line stamped earlier is copied history and is not counted. 0 = count everything. */
  notBefore: number;
  /** Newest time of any usage-bearing line, counted or not. */
  lastLineAt: number | null;
}

function newUsageAccumulator(notBefore = 0): UsageAccumulator {
  return { seen: new Set<string>(), inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, turns: 0, model: null, sawUsage: false, notBefore, lastLineAt: null };
}

/** A transcript's totals plus the time of its newest usage line: what a usage cursor stores. */
export type TranscriptUsage = RunUsageStats & { lastLineAt: number | null };

/**
 * Fold ONE transcript JSONL line into `acc`. The single source of truth for the dedup-by-message.id +
 * per-field summing — reused verbatim by the full and incremental readers so they can never drift. Blank
 * lines, non-JSON, and non-assistant lines are no-ops (matching the original loop's `continue`s).
 */
function accumulateUsageLine(acc: UsageAccumulator, line: string): void {
  const o = parseEntry(line);
  if (!o || o.type !== "assistant" || !o.message) return;
  const msg = o.message as { id?: unknown; usage?: Record<string, unknown>; model?: string };
  if (typeof msg.model === "string") acc.model = msg.model; // last assistant model wins (matches readContextStats)
  if (!msg.usage) return;
  // Before the dedupe: a message's LATER line must still move the newest time.
  const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  if (!Number.isNaN(at) && (acc.lastLineAt === null || at > acc.lastLineAt)) acc.lastLineAt = at;
  const id = typeof msg.id === "string" ? msg.id : null;
  if (id != null) { if (acc.seen.has(id)) return; acc.seen.add(id); } // dedupe split lines sharing one message id
  acc.sawUsage = true;
  // After the dedupe, so a later line of a cut message is skipped too. A line without a time counts.
  if (at < acc.notBefore) return;
  acc.turns++;
  acc.inputTokens += num(msg.usage.input_tokens);
  acc.outputTokens += num(msg.usage.output_tokens);
  acc.cacheCreationTokens += num(msg.usage.cache_creation_input_tokens);
  acc.cacheReadTokens += num(msg.usage.cache_read_input_tokens);
}

/** Project the accumulator's running totals into an immutable RunUsageStats snapshot. */
function statsFromAccumulator(acc: UsageAccumulator): RunUsageStats {
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheCreationTokens: acc.cacheCreationTokens,
    cacheReadTokens: acc.cacheReadTokens,
    turns: acc.turns,
    model: acc.model,
  };
}

/**
 * Sum a run's CUMULATIVE engine usage by full-scanning its transcript JSONL at `file`. A run is an
 * ephemeral single-purpose session, so its turns are its whole life — summing every assistant turn's
 * `usage` gives genuine billed totals (input + output + cache), unlike `readContextStats` which reads
 * only the last turn's occupancy.
 *
 * CRITICAL (verified against real run transcripts): the engine writes ONE assistant message as MULTIPLE
 * JSONL lines (e.g. a `thinking` line and a `tool_use` line), each repeating the SAME `message.id` and
 * the SAME `usage` block. Summing naïvely double-counts. So we DEDUPE by `message.id` — each id counts
 * exactly once. Lines without an id (shouldn't happen) fall back to counting individually. Returns null
 * if the file is missing or no assistant line carries usage.
 *
 * @decision sha:8187b407 — still used by the boot backfill + Agent-Runs cost readout (NOT the sampler hot
 * path); the sampler tick uses {@link IncrementalRunUsageReader} instead, which returns a cumulative
 * byte-identical to this via the shared {@link accumulateUsageLine} fold.
 */
export function readRunUsageFromFile(file: string): RunUsageStats | null {
  const acc = foldUsageFile(file, 0);
  return acc ? statsFromAccumulator(acc) : null;
}

function foldUsageFile(file: string, notBefore: number): UsageAccumulator | null {
  let readFailed = false; // a missing transcript included
  const acc = newUsageAccumulator(notBefore);
  for (const line of transcriptLines(file, () => { readFailed = true; })) accumulateUsageLine(acc, line);
  return readFailed || !acc.sawUsage ? null : acc;
}

/** {@link readRunUsage} for a usage cursor: lines older than `notBefore` are not counted. */
export function readTranscriptUsage(cwd: string, engineSessionId: string, notBefore: number): TranscriptUsage | null {
  const file = resolveTranscriptFile(cwd, engineSessionId);
  const acc = file ? foldUsageFile(file, notBefore) : null;
  return acc ? { ...statsFromAccumulator(acc), lastLineAt: acc.lastLineAt } : null;
}

/**
 * Cumulative run usage for a session, resolved via {@link resolveTranscriptFile} — the computed path
 * first, else the `~/.claude/projects` scan-by-id fallback (card f10a6f40: this used to resolve via the
 * bare {@link engineTranscriptPath} alone, so in exactly the dir-encoding-drift cases the fallback exists
 * to recover from, `readContextStats` (which already routes through `resolveTranscriptFile`) would find
 * the transcript while this sibling silently returned null — no error, no log, the usage number just
 * absent). Both readers now share one resolution strategy.
 */
export function readRunUsage(cwd: string, engineSessionId: string): RunUsageStats | null {
  const file = resolveTranscriptFile(cwd, engineSessionId);
  if (!file) return null;
  return readRunUsageFromFile(file);
}

/** Per-session incremental parse state — carried across ticks so each tick only parses APPENDED bytes. */
interface IncrementalUsageCache {
  /** The engine transcript this cache tracks; a change ⇒ fork/recycle rotated to a new file ⇒ reset. */
  engineSessionId: string;
  /** Bytes consumed as COMPLETE lines — always a `\n` boundary (never mid-line, so never mid-multibyte-char). */
  offset: number;
  /** Raw trailing bytes past `offset` that don't yet end in `\n` — a partial line buffered for next tick. */
  partialBytes: Buffer;
  /** A line over {@link TAIL_MAX_LINE_BYTES} is being dropped; its newline has not been read yet. */
  skippingLine?: boolean;
  /** Running cumulative (incl. the message.id dedup `seen` set) — PERSISTED across ticks; the straddle guard. */
  acc: UsageAccumulator;
}

/**
 * Outcome of one {@link readIncrementalTail} tick, after the caller has already stat'd the file and
 * decided it's worth reading. Exported ONLY so a unit test can exercise {@link readIncrementalTail}
 * directly — neither reader class exposes this shape to its own callers. See that function's own doc for
 * the full contract.
 */
export interface IncrementalTailReadResult {
  /**
   * True iff the file SHRANK since the caller's last read (truncation/rotation-in-place). The caller
   * must reset whatever OTHER per-session state it carries (an accumulator, turns, lastModel, …) to
   * fresh — `offset`/`partialBytes`/`lines` below already reflect a re-read of the WHOLE current file
   * from byte 0, so they're ready to apply as-is once that reset happens.
   */
  truncated: boolean;
  /** The new offset — REPLACES the caller's own `offset` in full (a `\n` boundary, except while `skippingLine`). */
  offset: number;
  /** REPLACES the caller's own flag: true while an over-long line's newline is still to come. */
  skippingLine: boolean;
  /** The new trailing partial-line buffer — REPLACES the caller's own `partialBytes` in full. */
  partialBytes: Buffer;
  /**
   * Complete new JSONL lines this tick, in order — empty when nothing new arrived, when the new bytes
   * are still an unterminated partial line, or when the chunk read itself failed (`readFailed`).
   */
  lines: string[];
  /**
   * True iff opening or reading the file threw. `offset`/`partialBytes` are still safe to apply verbatim:
   * they stand after the last piece that WAS read and handed on (the caller's prior values when none was;
   * 0/empty when this tick was also a truncation, which discards stale totals even if nothing can be read).
   */
  readFailed: boolean;
}

export const TAIL_PIECE_BYTES = 16 * 1024 * 1024;
/** A longer line is dropped, not collected. With one piece on top it must still decode: V8's strings end near 512 MiB. */
export const TAIL_MAX_LINE_BYTES = 256 * 1024 * 1024;
export const TAIL_LOG_BYTES = 64 * 1024 * 1024;

/** Where a read stands: what a reader stores and passes to the next call. */
export interface TailPosition {
  offset: number;
  partialBytes: Buffer;
  skippingLine: boolean;
}

export interface IncrementalTailOptions {
  /** Takes each piece's lines as it is read, so that no two pieces are held; the result's `lines` is then empty.
   *  `at` is where the read stands AFTER those lines: store it before folding them, so that a throw on a later
   *  piece folds none of them twice. `reset` runs before any line when the file shrank: drop the totals and the
   *  stored position there. Without a sink every line comes back in `lines`. */
  sink?: { reset(): void; lines(batch: string[], at: TailPosition): void };
  /** The `skippingLine` the last call returned. */
  skippingLine?: boolean;
  /** TEST-ONLY: small sizes. */
  bounds?: { pieceBytes: number; maxLineBytes: number; logBytes: number };
}

/**
 * Shared byte-offset / partial-line tail-read plumbing (card 22072f12) — the ~40 lines
 * {@link IncrementalRunUsageReader} and {@link IncrementalContextStatsReader} used to each carry
 * independently. Given `size` (the file's CURRENT length, already stat'd by the caller — this function
 * never stats; the two callers resolve/stat the path very differently, so that stays their own job) and
 * the caller's own prior `priorOffset`/`priorPartialBytes`, reads only the bytes appended since the last
 * tick and splits them into complete JSONL lines + a trailing partial remainder.
 *
 * Each caller still owns its OWN line-handling semantics entirely — this function does not parse a line
 * or decide what counts as a "fresh" one; it only decides WHICH complete lines exist. {@link
 * IncrementalRunUsageReader} dedupes-and-sums via {@link accumulateUsageLine}; {@link
 * IncrementalContextStatsReader} overwrites last-wins via `foldContextLine` — each hands its fold in as
 * `options.sink`, so neither reader's fold semantics live inside shared code.
 *
 * • `size === priorOffset + priorPartialBytes.length` ⇒ no new bytes ⇒ `{truncated:false, lines:[]}`
 *   with `offset`/`partialBytes` unchanged, no IO at all.
 * • `size < priorOffset + priorPartialBytes.length` ⇒ truncation/shrink ⇒ `truncated:true`, and the read
 *   below proceeds as if `priorOffset`/`priorPartialBytes` were `0`/empty (a fresh read of the whole
 *   current file) — the caller applies its OTHER reset (accumulator/turns/model) around this result.
 * • else: reads ONLY `[lastReadEnd, size)`, {@link TAIL_PIECE_BYTES} at a time through ONE open handle
 *   (looping on a POSIX short `pread` so nothing is silently dropped nor zero-fill-corrupted), PREPENDS the
 *   carried partial line to each piece, splits on its LAST `\n`, hands on the complete lines and carries the
 *   rest. A file that shrinks under the read ends it early; the next call sees the shrink.
 *
 * @decision 7080d68c — never read or decode the whole unread tail at once: one read over 2 GiB ABORTS node,
 * one decode over 512 MiB throws and the offset never moves again.
 *
 * UTF-8 safe: `offset` only ever advances to a `\n` boundary (0x0A never appears inside a multibyte UTF-8
 * sequence), and the partial remainder is carried as raw BYTES — a multibyte character split across a
 * chunk boundary is never decoded until its line completes. No dedup set lives here: that's each caller's
 * OWN fold's job (dedupe-and-sum for one, overwrite-last-wins for the other) — this function only ever
 * decides which raw lines exist, never what they mean. {@link IncrementalRunUsageReader}'s cumulative
 * must stay byte-identical to a full {@link readRunUsageFromFile} parse; this extraction must not change
 * that — the RED-proof is a mutant that keeps this function's own API but disables one piece of its
 * logic (e.g. skip the truncation reset), which must turn BOTH readers' tests red.
 *
 * @decision sha:8187b407 — byte-identical cumulative is load-bearing; any mutant here must redden both
 * readers' tests, proving both route through this one function.
 */
export async function readIncrementalTail(
  file: string,
  size: number,
  priorOffset: number,
  priorPartialBytes: Buffer,
  options: IncrementalTailOptions = {},
): Promise<IncrementalTailReadResult> {
  const { pieceBytes, maxLineBytes, logBytes } = options.bounds ?? { pieceBytes: TAIL_PIECE_BYTES, maxLineBytes: TAIL_MAX_LINE_BYTES, logBytes: TAIL_LOG_BYTES };
  let offset = priorOffset;
  let partialBytes = priorPartialBytes;
  let skippingLine = options.skippingLine === true;
  let truncated = false;
  let pos = offset + partialBytes.length;
  if (size < pos) {
    // Truncation/shrink of the same file → the byte offsets are meaningless → re-read from 0.
    truncated = true;
    offset = 0;
    partialBytes = Buffer.alloc(0);
    skippingLine = false;
    pos = 0;
    options.sink?.reset();
  }
  const kept: string[] = [];
  // `split` of text ending in "\n" ends in "", and callers without a sink get the lines as one split would.
  const done = (readFailed: boolean): IncrementalTailReadResult =>
    ({ truncated, offset, skippingLine, partialBytes, lines: kept.length > 0 ? [...kept, ""] : kept, readFailed });
  if (size === pos) return done(false);

  // The session id is the file's name; the folders above it are the owner's.
  if (size - pos > logBytes) console.log(`[transcript] ${path.basename(file)}: ${size - pos} unread bytes, read in pieces`);
  let fh: fs.promises.FileHandle;
  try { fh = await fs.promises.open(file, "r"); }
  catch { return done(true); }
  try {
    while (pos < size) {
      const want = Math.min(pieceBytes, size - pos);
      const buf = Buffer.alloc(want);
      let got = 0;
      try {
        // A read may return FEWER bytes than asked; loop, and stop on 0 (EOF, the file shrank).
        while (got < want) {
          const { bytesRead } = await fh.read(buf, got, want - got, pos + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
      } catch { return done(true); }
      if (got === 0) break;
      pos += got;
      let data = buf.subarray(0, got);
      if (skippingLine) {
        const end = data.indexOf(0x0A);
        if (end === -1) { offset = pos; continue; }
        skippingLine = false;
        data = data.subarray(end + 1);
        offset = pos - data.length;
      }
      const combined = partialBytes.length === 0 ? data : Buffer.concat([partialBytes, data]);
      const lastNl = combined.lastIndexOf(0x0A);
      if (lastNl === -1) {
        if (combined.length > maxLineBytes) {
          warnLineLeftOut(file, maxLineBytes);
          skippingLine = true;
          partialBytes = Buffer.alloc(0);
          offset = pos;
        } else {
          partialBytes = combined;
        }
        continue;
      }
      // Copied: a view would keep the whole piece alive until the next call.
      partialBytes = Buffer.from(combined.subarray(lastNl + 1));
      offset += lastNl + 1;
      // Decoded only up to a "\n", which is never inside a multibyte character.
      const batch: string[] = [];
      for (let start = 0, nl = combined.indexOf(0x0A); start <= lastNl; start = nl + 1, nl = combined.indexOf(0x0A, start)) {
        // A line that crossed the limit and ended inside one piece is left out too.
        if (nl - start > maxLineBytes) warnLineLeftOut(file, maxLineBytes);
        else batch.push(combined.toString("utf8", start, nl));
      }
      if (options.sink) options.sink.lines(batch, { offset, partialBytes, skippingLine });
      else for (const line of batch) kept.push(line);
    }
    return done(false);
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * INCREMENTAL + ASYNC cumulative usage reader for the sampler hot path (LAYER 1). Produces, per session, a
 * cumulative RunUsageStats BYTE-IDENTICAL to what a full {@link readRunUsageFromFile} would return — but by
 * parsing only the bytes APPENDED since the last tick, off the event loop (`fs.promises`), instead of
 * re-reading + re-parsing every live session's WHOLE transcript synchronously each tick (the fleet-scale
 * event-loop stall this replaces).
 *
 * @decision sha:8187b407 — byte-identical to a full parse by construction (same {@link accumulateUsageLine}
 * fold), so the sampler's delta layer (`recordDelta`), including the restart-double-count fix, is
 * preserved unchanged.
 *
 * Per-session cache holds { engineSessionId, offset (at a `\n` boundary), partialBytes, acc (running totals
 * + the dedup `seen` set) }. Each tick, for a session:
 *  • `fs.promises.stat` the transcript; missing/unreadable ⇒ null (skip), cache untouched.
 *  • else delegate the byte-offset/partial-line mechanics to {@link readIncrementalTail} — truncation,
 *    no-new-bytes, and the bounded chunk read/split are all handled there; this class owns only ITS OWN
 *    fold (dedupe-and-sum via {@link accumulateUsageLine}) and cache shape.
 *  • engineSessionId changed vs cache ⇒ fork/recycle rotated to a NEW transcript ⇒ RESET and read the new file.
 *
 * The dedup `seen` set lives in the cache and is cleared ONLY on rotation/reset — so a duplicate message.id
 * line-group straddling a tick's offset boundary is counted exactly ONCE, never re-counted (the load-bearing
 * over-count trap).
 *
 * See {@link IncrementalContextStatsReader} below — its sibling for `MidTurnContextSampler` (card
 * c5b234aa), now sharing this exact byte-offset/partial-line-buffer mechanism via {@link
 * readIncrementalTail} (card 22072f12) rather than duplicating it; each reader keeps its OWN fold
 * semantics (dedupe-and-sum vs last-wins) and OWN file-resolution strategy (bare path only vs a
 * resolve-with-fallback scan) on top of that shared piece.
 */
export class IncrementalRunUsageReader {
  private cache = new Map<string, IncrementalUsageCache>();

  /** `bounds` is TEST-ONLY: small sizes. */
  constructor(private bounds?: IncrementalTailOptions["bounds"]) {}

  /**
   * Return `sessionId`'s current cumulative transcript usage, parsing only newly-appended bytes since the
   * last call. `cwd`+`engineSessionId` resolve the file exactly like {@link readRunUsage}, `notBefore` as
   * in {@link readTranscriptUsage}. Never rejects. Null when the file cannot be read now: a remembered total
   * is no measurement, and one that is behind the stored cursor would read as a shrink.
   */
  async read(sessionId: string, cwd: string, engineSessionId: string, notBefore = 0): Promise<TranscriptUsage | null> {
    const file = engineTranscriptPath(cwd, engineSessionId);
    let entry = this.cache.get(sessionId);
    // A rotation to another transcript, or another bound → drop the stale cache.
    if (entry && (entry.engineSessionId !== engineSessionId || entry.acc.notBefore !== notBefore)) { this.cache.delete(sessionId); entry = undefined; }

    let size: number;
    try { size = (await fs.promises.stat(file)).size; }
    catch { return null; } // missing/unreadable → skip

    if (!entry) {
      entry = { engineSessionId, offset: 0, partialBytes: Buffer.alloc(0), acc: newUsageAccumulator(notBefore) };
      this.cache.set(sessionId, entry);
    }

    const state = entry;
    const result = await readIncrementalTail(file, size, state.offset, state.partialBytes, {
      skippingLine: state.skippingLine,
      bounds: this.bounds,
      sink: {
        // byte offsets meaningless → fresh accumulator and position
        reset: () => { Object.assign(state, { acc: newUsageAccumulator(notBefore), offset: 0, partialBytes: Buffer.alloc(0), skippingLine: false }); },
        lines: (batch, at) => { Object.assign(state, at); for (const line of batch) accumulateUsageLine(state.acc, line); },
      },
    });
    state.offset = result.offset;
    state.partialBytes = result.partialBytes;
    state.skippingLine = result.skippingLine;
    // A read that failed part way has folded only part of the file: a total below the recorded one would
    // be taken for a shrink by the sampler's cursor. The next call goes on from where this one stopped.
    if (result.readFailed && result.offset + result.partialBytes.length < size) return null;

    return state.acc.sawUsage ? { ...statsFromAccumulator(state.acc), lastLineAt: state.acc.lastLineAt } : null;
  }

  /** Drop ONE session's cache entry (on session exit — it never ticks again). */
  drop(sessionId: string): void { this.cache.delete(sessionId); }

  /** Clear ALL cached state (the corrective reset — force a fresh full parse on the next tick). */
  clear(): void { this.cache.clear(); }
}

/** A mid-turn context sample — the SAME occupancy shape {@link readContextStats} returns (last-turn
 *  input+cache tokens, a running turn count, the last-seen model), minus the two text fields that reader
 *  also carries (`lastAssistantText`/`lastUserText`) — the mid-turn sampler never needs them. */
export interface IncrementalContextSample {
  inputTokens: number;
  turns: number;
  model: string | null;
}

/** Per-session incremental parse state for {@link IncrementalContextStatsReader} — mirrors
 *  {@link IncrementalUsageCache} exactly EXCEPT there is no dedup `seen` set: this reader never sums, it
 *  overwrites, so a line straddling a chunk boundary can never be double-counted in the first place. */
interface IncrementalContextCache {
  engineSessionId: string;
  /** The resolved absolute path this entry's `offset`/`partialBytes` are relative to — a cache reset
   *  trigger in its own right (Code Review round 3, card c5b234aa): if a LATER call resolves to a
   *  DIFFERENT path for the same engineSessionId (e.g. `resolveTranscriptFile`'s dir-encoding-drift scan
   *  finds the transcript somewhere new), the old byte offsets describe positions in a different file and
   *  are meaningless against this one — see the `read()` reset below. */
  filePath: string;
  offset: number;
  partialBytes: Buffer;
  skippingLine?: boolean;
  turns: number;
  /** Last-seen `inputTokens` (input + cache_read + cache_creation) from an assistant line carrying usage;
   *  null until the first such line is seen — the null-vs-measured discipline `readContextStats` itself
   *  uses (a usage-less assistant line is skipped, never folded in as a bogus zero). */
  lastInputTokens: number | null;
  lastModel: string | null;
}

/**
 * Negative-cache TTL for a transcript that `read()` could not find at all — neither the bare
 * {@link engineTranscriptPath} nor {@link resolveTranscriptFile}'s dir-encoding-drift scan. Without this,
 * a session whose transcript genuinely can't be found re-pays that scan's SYNC `readdirSync` over the
 * whole transcript root (it caches only HITS) on every single sampler tick forever (Code Review round 3,
 * card c5b234aa). A few minutes is long enough to collapse that into an occasional cost instead of a
 * per-tick one, short enough that a transcript created shortly after this miss is found again promptly.
 */
const TRANSCRIPT_MISS_NEGATIVE_CACHE_TTL_MS = 3 * 60_000;

/**
 * Fold ONE transcript JSONL line into `state`, LAST-WINS (never summed) — mirrors `readContextStats`'s own
 * loop body exactly (same skip conditions, same order: turns++ before the usage check, so a usage-less
 * assistant line still advances `turns`), so this incremental fold is byte-identical in its RESULT to
 * running that full-file loop over the same lines. No dedup is needed (unlike {@link accumulateUsageLine}):
 * each new line is itself the new "last," so a split-message duplicate line simply overwrites with the
 * same value, never an over-count.
 *
 * Returns true iff THIS line actually carried a usage-bearing assistant message (i.e. it set
 * `state.lastInputTokens`) — false for a blank line, bad JSON, a non-assistant line (user/tool_result),
 * a synthetic API-error line, or an assistant line with no `usage` field. The caller needs this to tell
 * "a complete new line arrived, but it wasn't a fresh usage reading" apart from "a fresh usage reading
 * arrived" — `state.lastInputTokens == null` alone can't do that once a PRIOR call has already set it,
 * since it then stays non-null forever regardless of what the current call's own lines were.
 */
function foldContextLine(state: { turns: number; lastInputTokens: number | null; lastModel: string | null }, line: string): boolean {
  const o = parseEntry(line);
  if (!o || o.type !== "assistant" || !o.message) return false;
  if (o.isApiErrorMessage === true) return false; // synthetic API-error line — see readContextStats's own doc
  state.turns++;
  const msg = o.message as { usage?: Record<string, unknown>; model?: string };
  if (typeof msg.model === "string") state.lastModel = msg.model;
  if (!msg.usage) return false;
  state.lastInputTokens =
    num(msg.usage.input_tokens) + num(msg.usage.cache_read_input_tokens) + num(msg.usage.cache_creation_input_tokens);
  return true;
}

/**
 * INCREMENTAL + ASYNC mid-turn context-occupancy reader — the sibling of
 * {@link IncrementalRunUsageReader} above, built for `MidTurnContextSampler` instead of `UsageSampler`.
 * Both now delegate the byte-offset/partial-line mechanics to the SAME {@link readIncrementalTail} (card
 * 22072f12) rather than duplicating it, while staying separate classes: each keeps its OWN fold — this
 * one tracks "last-wins" occupancy via {@link foldContextLine} instead of a deduped cumulative sum, so it
 * carries no `seen` set — plus its OWN cache shape, reset-on-rotation (card 8a5bd0d0), and file
 * resolution. PATH RESOLUTION is the real remaining difference from the sibling: it falls back to
 * {@link resolveTranscriptFile}'s dir-encoding-drift scan, caching the winning path per session ({@link
 * resolvedPathCache} below) when the bare {@link engineTranscriptPath} misses; the sibling deliberately
 * does NOT — an accepted gap for cost-tracking but not for exhaustion-prevention, where a session that
 * silently never samples is exactly the failure this class exists to close.
 */
export class IncrementalContextStatsReader {
  private cache = new Map<string, IncrementalContextCache>();
  /**
   * Card c5b234aa, Code Review round 2: the ONE-TIME-resolved absolute path for a session whose bare
   * {@link engineTranscriptPath} missed and {@link resolveTranscriptFile}'s scan-fallback (card f10a6f40
   * dir-encoding drift) found it elsewhere — avoids re-paying that scan (a real `readdirSync` of the
   * whole transcript root) on every tick forever.
   *
   * Card 85b66b46 (round-4 follow-up, item 1): also carries the `engineSessionId` the path was resolved
   * under, same shape as {@link missCache} below — keying by sessionId alone let a stale path from an
   * ABANDONED engine id survive a rotation: the rotation-clear in `read()` only fires when a `cache`
   * entry already exists, but a resolved path can land here with NO `cache` entry yet (the stat right
   * after `resolvedPathCache.set` can itself throw — see `read()`'s own comment at that site). `read()`
   * below treats a path resolved under a different `engineSessionId` as no cache hit at all.
   */
  private resolvedPathCache = new Map<string, { engineSessionId: string; path: string }>();
  /**
   * Negative cache for a session whose transcript could not be found at all (neither the bare path nor
   * `resolveTranscriptFile`'s scan) — see {@link TRANSCRIPT_MISS_NEGATIVE_CACHE_TTL_MS}'s own doc for
   * why this exists. Keyed by sessionId; `missedAt` is `Date.now()` at the miss. Cleared alongside
   * `cache`/`resolvedPathCache` on rotation/drop/clear.
   *
   * Card c5b234aa (Code Review round 4): also carries the `engineSessionId` the miss was recorded
   * under. A session whose transcript is NEVER found keeps no `cache` entry at all (that only gets
   * created once a file is actually located), so the rotation-clear below — which keys off an existing
   * `cache` entry's `engineSessionId` — can never fire for such a session; without this field, a stale
   * miss recorded under an ABANDONED engine session id would wrongly suppress a fresh scan for the NEW
   * one for the rest of the TTL window. `read()` below treats a miss recorded under a different
   * `engineSessionId` as no cache hit at all.
   */
  private missCache = new Map<string, { engineSessionId: string; missedAt: number }>();

  /** `bounds` is TEST-ONLY: small sizes. */
  constructor(private bounds?: IncrementalTailOptions["bounds"]) {}

  /**
   * Return `sessionId`'s mid-turn occupancy IF (and only if) this call actually folded in a new, complete
   * usage-bearing assistant line — null otherwise, on EVERY "nothing new" path (no new bytes at all, a
   * new chunk that's still a buffered partial line, an IO error, or a complete new line with no `usage`
   * field). This is a deliberate difference from {@link IncrementalRunUsageReader}, whose `read` always
   * returns the latest-known cumulative even on a no-op tick: a cumulative is meaningful to re-report
   * unchanged, but re-writing an UNCHANGED mid-turn reading into the DB on every tick would churn
   * `ctx_updated_at` for no reason and defeat its own purpose (telling a reader "was this reading taken
   * just now") — so the caller (`MidTurnContextSampler`) writes ONLY when this returns non-null.
   */
  async read(sessionId: string, cwd: string, engineSessionId: string): Promise<IncrementalContextSample | null> {
    let entry = this.cache.get(sessionId);
    if (entry && entry.engineSessionId !== engineSessionId) {
      this.cache.delete(sessionId);
      this.resolvedPathCache.delete(sessionId); // a resolved path from the ABANDONED engine id is stale too
      this.missCache.delete(sessionId); // a stale miss from the ABANDONED engine id must not suppress a fresh scan
      entry = undefined;
    }

    const bareFile = engineTranscriptPath(cwd, engineSessionId);
    // Card 85b66b46 (item 1): a resolved path recorded under a DIFFERENT engineSessionId is no cache hit
    // at all — same discipline as the missCache check below, and for the same reason: this map can carry
    // a resolved path for a session with NO `cache` entry (see resolvedPathCache's own doc), so the
    // rotation-clear above can't be relied on to have cleared a stale entry here either.
    const resolvedCached = this.resolvedPathCache.get(sessionId);
    let file = resolvedCached && resolvedCached.engineSessionId === engineSessionId ? resolvedCached.path : bareFile;
    let size: number;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      // Bare path (or a previously-resolved path) missed. A recent miss for THIS engine id suppresses the
      // scan fallback below (see TRANSCRIPT_MISS_NEGATIVE_CACHE_TTL_MS's own doc) — the cheap bare stat
      // above still runs every tick, so a transcript that appears mid-window is still found on its own.
      // Card c5b234aa (round 4): a miss recorded under a DIFFERENT engineSessionId is no cache hit at all
      // — see missCache's own doc for why the rotation-clear above can't be relied on for this case.
      const miss = this.missCache.get(sessionId);
      if (miss && miss.engineSessionId === engineSessionId && Date.now() - miss.missedAt < TRANSCRIPT_MISS_NEGATIVE_CACHE_TTL_MS) return null;
      // Fall back to resolveTranscriptFile's own dir-encoding-drift scan ONCE — it has its own internal
      // engineSessionId-keyed cache (see that function's own doc), so repeating this call across ticks
      // would already skip the real readdir after the first hit; caching the WINNING PATH here too
      // additionally skips resolveTranscriptFile's own existsSync-plus-cache-lookup overhead on every
      // later tick, going straight to a bare stat.
      const resolved = resolveTranscriptFile(cwd, engineSessionId);
      if (!resolved) {
        this.missCache.set(sessionId, { engineSessionId, missedAt: Date.now() });
        return null; // genuinely missing/unreadable — nothing to report
      }
      this.missCache.delete(sessionId);
      this.resolvedPathCache.set(sessionId, { engineSessionId, path: resolved });
      file = resolved;
      try { size = (await fs.promises.stat(file)).size; }
      catch { return null; }
    }

    if (!entry || entry.filePath !== file) {
      // No cache yet, OR the resolved path changed to a DIFFERENT file since the last read (e.g.
      // resolveTranscriptFile's drift scan found the transcript somewhere new) — entry.offset/partialBytes
      // would describe byte positions in that OTHER file and are meaningless against this one; reset +
      // full re-read from 0.
      entry = { engineSessionId, filePath: file, offset: 0, partialBytes: Buffer.alloc(0), turns: 0, lastInputTokens: null, lastModel: null };
      this.cache.set(sessionId, entry);
    }

    const state = entry;
    let foldedUsage = false;
    const result = await readIncrementalTail(file, size, state.offset, state.partialBytes, {
      skippingLine: state.skippingLine,
      bounds: this.bounds,
      sink: {
        reset: () => { Object.assign(state, { turns: 0, lastInputTokens: null, lastModel: null, offset: 0, partialBytes: Buffer.alloc(0), skippingLine: false }); },
        lines: (batch, at) => { Object.assign(state, at); for (const line of batch) if (foldContextLine(state, line)) foldedUsage = true; },
      },
    });
    state.offset = result.offset;
    state.partialBytes = result.partialBytes;
    state.skippingLine = result.skippingLine;

    // Card c5b234aa, Code Review round 2: track whether THIS call's own batch of new lines folded in a
    // fresh usage reading — `entry.lastInputTokens == null` alone cannot tell that apart from "a PRIOR
    // call already set it and this batch was a user line / tool_result / API-error line that changed
    // nothing," which would silently re-report an old reading as fresh (a false ctxMidTurn:true, and
    // churn on every such line with no new usage to report).
    // Nothing usage-bearing read, or a read that stopped part way (its last reading may be an old one).
    if (!foldedUsage || (result.readFailed && result.offset + result.partialBytes.length < size)) return null;
    return { inputTokens: state.lastInputTokens!, turns: state.turns, model: state.lastModel };
  }

  /** Drop ONE session's cache entry (on session exit — it never ticks again). */
  drop(sessionId: string): void {
    this.cache.delete(sessionId);
    this.resolvedPathCache.delete(sessionId);
    this.missCache.delete(sessionId);
  }

  /** Clear ALL cached state (force a fresh full parse on the next tick). */
  clear(): void { this.cache.clear(); this.resolvedPathCache.clear(); this.missCache.clear(); }
}
