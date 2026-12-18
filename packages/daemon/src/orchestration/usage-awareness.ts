import fs from "node:fs";
import path from "node:path";
import { LOOM_HOME } from "../paths.js";

/**
 * GLOBAL Claude usage awareness (phase-2 §19c, ported from the predecessor's shared/usageAwareness.ts).
 *
 * A tiny persisted record of the last rate-limit hit (+ its reset, when known). It makes the
 * WHOLE queue limit-aware, not just the one session that hit the cap: the Scheduler consults
 * isLikelyNearClaudeUsageLimit() before booting a manager, and worker_spawn before spawning a
 * worker — so neither fires into a known-limited account. Persisted under LOOM_HOME so awareness
 * survives a daemon restart.
 */

export interface ClaudeUsageState {
  lastRateLimitAt?: string; // ISO
  lastResetsAt?: string;    // ISO (only when a reset time was known)
}

const STATE_PATH = path.join(LOOM_HOME, "tmp", "claude-usage.json");

export function readClaudeUsageState(): ClaudeUsageState {
  try {
    if (!fs.existsSync(STATE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8")) as ClaudeUsageState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The reset that BINDS the record, as a Date — or undefined when the record's reset must not decide
 * anything (none, unparseable, or STALE). A reset is stale when `lastRateLimitAt` is parseable and strictly
 * newer than it: a hit recorded after the reset instant is a later cap that carries no reset of its own, so
 * the recency window (not the old, passed reset) must govern. Every reader and the resume-time
 * compare-and-clear route through this one rule, so they agree by construction — including on a legacy
 * on-disk record already in that shape. An unparseable `lastRateLimitAt` leaves the reset binding (the
 * readers fall to "not limited" on it anyway). Needs no `now`: a hit newer than the reset means the reset
 * has passed, and each reader keeps its own reset==now boundary.
 */
export function bindingReset(state: ClaudeUsageState): Date | undefined {
  if (!state.lastResetsAt) return undefined;
  const resetMs = new Date(state.lastResetsAt).getTime();
  if (!Number.isFinite(resetMs)) return undefined;
  if (state.lastRateLimitAt) {
    const hitMs = new Date(state.lastRateLimitAt).getTime();
    if (Number.isFinite(hitMs) && hitMs > resetMs) return undefined;
  }
  return new Date(resetMs);
}

/**
 * The furthest a reset may sit past the hit that reports it and still be believed: 8 days = the 7-day
 * weekly cap (the longest real window) + 1 day of skew. A reset beyond it is DROPPED — treated as "no
 * reset known" so the hit's own recency window still holds the account — never clamped to the ceiling
 * (that would invent an 8-day hold from a bogus value) and never a reason to reject the whole hit
 * (that would open the spawn gate on a capped account). Without a ceiling the max-merge below makes a
 * bogus far-future reset sticky against every later correct one. Fixed, not config-derived: the
 * `recencyWindowMs` tunable is capped at 24h, far too short a bound for a weekly reset.
 */
export const MAX_PLAUSIBLE_RESET_MS = 8 * 24 * 60 * 60_000;

/**
 * Record a rate-limit hit now (atomic write). resetsAtSeconds is stored as lastResetsAt when known.
 * Merge rule: a still-FUTURE existing reset is never shortened — the LATER of existing and new is kept
 * (a no-reset hit keeps it too); a passed or unparseable existing reset is dropped, so the new hit's own
 * recency window governs rather than a stale reset masking it. A new OR existing reset beyond
 * {@link MAX_PLAUSIBLE_RESET_MS} from `now` is ignored (see there). Returns the reset it stored
 * (epoch seconds), or undefined when the stored record carries none.
 */
export function recordClaudeRateLimit(resetsAtSeconds?: number, now: Date = new Date()): number | undefined {
  const ceilingMs = now.getTime() + MAX_PLAUSIBLE_RESET_MS;
  const prevRaw = new Date(readClaudeUsageState().lastResetsAt ?? NaN).getTime();
  const prevResetMs = prevRaw <= ceilingMs ? prevRaw : NaN;
  const existingLive = Number.isFinite(prevResetMs) && prevResetMs > now.getTime();
  const newRaw = typeof resetsAtSeconds === "number" && Number.isFinite(resetsAtSeconds)
    ? resetsAtSeconds * 1000 : undefined;
  const newResetMs = newRaw !== undefined && newRaw <= ceilingMs ? newRaw : undefined;
  const mergedResetMs = existingLive
    ? (newResetMs !== undefined ? Math.max(prevResetMs, newResetMs) : prevResetMs)
    : newResetMs;
  const mergedDate = mergedResetMs !== undefined ? new Date(mergedResetMs) : undefined;
  const next: ClaudeUsageState = {
    lastRateLimitAt: now.toISOString(),
    ...(mergedDate && Number.isFinite(mergedDate.getTime()) ? { lastResetsAt: mergedDate.toISOString() } : {}),
  };
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
    fs.renameSync(tmp, STATE_PATH);
  } catch {
    // best-effort only — awareness is an optimization, never a correctness gate
  }
  return next.lastResetsAt ? Math.floor(new Date(next.lastResetsAt).getTime() / 1000) : undefined;
}

/**
 * Clear the global rate-limit record (§19c-b). Called on a successful resume so the queue stops
 * skipping spawns the moment recovery happens, rather than waiting out the 6h recency heuristic.
 */
export function clearClaudeRateLimit(): void {
  for (const f of [STATE_PATH, `${STATE_PATH}.tmp`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* best-effort */ }
  }
}

/**
 * How far past a session's own cap instant (`lastCapAt`) the record's `lastRateLimitAt` may sit and still
 * be read as THAT session's own hit. `handleRateLimitedCap` stamps both `lastCapAt` and the record with
 * the SAME injected `now`, so the session's own hit is identical to its cap instant; the slack only
 * absorbs residual skew (e.g. a record written by an older daemon). At or inside the slack = own hit
 * (cleared); beyond it = another session's later hit (kept).
 */
export const OWN_HIT_SLACK_MS = 5_000;

export type UsageRecordClearReason =
  | "no-record" | "reset-passed" | "hit-not-newer"
  | "reset-in-future" | "window-ahead" | "newer-hit" | "unparseable" | "park-instant-unknown";

/**
 * Compare-and-clear for the RESUME path (RateLimitWatcher): drop the global record only on a positive
 * proof that it is no longer holding anything beyond the park being resumed; otherwise KEEP it
 * (fail closed — a wrongly kept record is a visible, human-clearable hold; a wrongly cleared one sends
 * spawns into a capped account).
 *  - a binding reset (see {@link bindingReset}; a stale one is ignored and falls to the no-reset rule)
 *    after `now` → kept (another session's later reset, e.g. a weekly cap, survives this session's 5h
 *    resume);
 *  - a binding reset at or before `now` → cleared, EXCEPT when the record's hit is another session's (newer
 *    than `parkedCapAt` + {@link OWN_HIT_SLACK_MS}, or `parkedCapAt` unknown) and that hit's own recency
 *    window (`recencyWindowMs`) is still ahead → kept as "window-ahead" (a no-reset hit merged under an
 *    earlier reset must not be released by that earlier reset's passing);
 *  - no reset: cleared only when `lastRateLimitAt` is not newer than `parkedCapAt` (this session's own
 *    cap instant) plus the slack; a newer hit is another session's → kept;
 *  - any unparseable field, or an unknown `parkedCapAt` with no reset → kept.
 * The HUMAN clear routes keep using the unconditional {@link clearClaudeRateLimit}. Production code
 * (RateLimitWatcher) now calls {@link decideClaudeRateLimitClear} and applies the clear itself after the
 * lift; this wrapper remains for tests and external callers that want decide+clear in one call.
 * `reason` is a bounded enum, safe to log.
 */
export function clearClaudeRateLimitIfResolved(
  now: Date, parkedCapAt: string | null | undefined, recencyWindowMs: number = RECENCY_WINDOW_MS,
): { cleared: boolean; reason: UsageRecordClearReason } {
  const decision = decideClaudeRateLimitClear(now, parkedCapAt, recencyWindowMs);
  if (decision.cleared) clearClaudeRateLimit();
  return decision;
}

/**
 * The DECISION half of {@link clearClaudeRateLimitIfResolved}: the same compare-and-clear verdict with
 * NO side effect (it only reads the record). `cleared:true` means "the caller should now drop the record".
 * Split out so the watcher can take the verdict before it nulls a park and apply the fs clear only after
 * the held session has been lifted — a failed record clear must never block that lift.
 */
export function decideClaudeRateLimitClear(
  now: Date, parkedCapAt: string | null | undefined, recencyWindowMs: number = RECENCY_WINDOW_MS,
): { cleared: boolean; reason: UsageRecordClearReason } {
  const clear = (reason: UsageRecordClearReason) => ({ cleared: true, reason });
  const keep = (reason: UsageRecordClearReason) => ({ cleared: false, reason });
  if (!fs.existsSync(STATE_PATH)) return { cleared: false, reason: "no-record" };
  let state: ClaudeUsageState;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
    if (!parsed || typeof parsed !== "object") return keep("unparseable");
    state = parsed as ClaudeUsageState;
  } catch {
    return keep("unparseable");
  }
  if (state.lastResetsAt !== undefined) {
    const resetMs = typeof state.lastResetsAt === "string" ? new Date(state.lastResetsAt).getTime() : NaN;
    if (!Number.isFinite(resetMs)) return keep("unparseable");
    // A STALE reset (a newer hit sits after it) is ignored, falling through to the no-reset rule below.
    const binding = bindingReset(state);
    if (binding) {
      if (binding.getTime() > now.getTime()) return keep("reset-in-future");
      const hit = typeof state.lastRateLimitAt === "string" ? new Date(state.lastRateLimitAt).getTime() : NaN;
      const cap = parkedCapAt ? new Date(parkedCapAt).getTime() : NaN;
      const foreignHit = Number.isFinite(hit) && (!Number.isFinite(cap) || hit > cap + OWN_HIT_SLACK_MS);
      if (foreignHit && hit + recencyWindowMs > now.getTime()) return keep("window-ahead");
      return clear("reset-passed");
    }
  }
  const hitMs = typeof state.lastRateLimitAt === "string" ? new Date(state.lastRateLimitAt).getTime() : NaN;
  if (!Number.isFinite(hitMs)) return keep("unparseable");
  const capMs = parkedCapAt ? new Date(parkedCapAt).getTime() : NaN;
  if (!Number.isFinite(capMs)) return keep("park-instant-unknown");
  return hitMs > capMs + OWN_HIT_SLACK_MS ? keep("newer-hit") : clear("hit-not-newer");
}

/** The expected reset instant if known AND still in the future, else undefined. */
export function getClaudeExpectedResetAt(now: Date = new Date()): Date | undefined {
  const state = readClaudeUsageState();
  const d = bindingReset(state);
  if (!d || d.getTime() <= now.getTime()) return undefined;
  return d;
}

/** Module-const recency window (ms) — the 6h heuristic. Kept as the fallback / test seam. */
const RECENCY_WINDOW_MS = 6 * 60 * 60_000;

/**
 * Are we likely near the Claude usage limit right now? A KNOWN reset is authoritative — still in the
 * future ⇒ still limited (however far out; e.g. a weekly cap's reset can be well past `recencyWindowMs`),
 * already passed ⇒ clear. Only when NO reset is known do we fall back to the recency heuristic: a hit
 * within `recencyWindowMs` (default 6h, slightly wider than the 5h cap window to stay conservative about
 * firing into a still-capped account). A known reset must never be capped back down to the recency
 * window — that would relax awareness before the binding window actually clears (card 2110726d).
 *
 * `recencyWindowMs` is an OPTIONAL daemon-global tunable (the resolved `platform.rateLimit.recencyWindowMs`);
 * the daemon caller does the SQLite read + resolve and passes it in. Absent → the module const (6h) =
 * today's behavior. This module stays PURE (no db import) — the caller threads the number.
 */
export function isLikelyNearClaudeUsageLimit(now: Date = new Date(), recencyWindowMs: number = RECENCY_WINDOW_MS): boolean {
  const until = limitedUntil(readClaudeUsageState(), recencyWindowMs);
  if (!until) return false;
  return until.viaReset ? now.getTime() <= until.at.getTime() : now.getTime() < until.at.getTime();
}

/**
 * The ONE boundary every reader shares: limited until max(binding reset, lastRateLimitAt + window). The
 * max matters when a no-reset hit was merged under an earlier future reset W — W alone would release the
 * account while the new hit's own window is still running. The recording path (decideRateLimitPark) only
 * hands the writer a reset at or past now + the window configured AT WRITE TIME, so for a record written
 * under the window now in force the max is the reset (or the window) as before; a record written under a
 * shorter window, or a legacy one, can be raised to hit + window — the spend-safe direction. Nothing in the
 * writer itself enforces that floor.
 * `viaReset` selects the boundary inclusivity each reader always had (`<=` on a reset, `<` on a window).
 * Undefined when there is no parseable hit.
 */
function limitedUntil(state: ClaudeUsageState, recencyWindowMs: number): { at: Date; viaReset: boolean } | undefined {
  if (!state.lastRateLimitAt) return undefined;
  const hitMs = new Date(state.lastRateLimitAt).getTime();
  if (Number.isNaN(hitMs)) {
    // An unparseable hit leaves a binding reset deciding on its own (as before); with none, not limited.
    const r = bindingReset(state);
    return r ? { at: r, viaReset: true } : undefined;
  }
  const windowEnd = hitMs + recencyWindowMs;
  const reset = bindingReset(state);
  if (reset && reset.getTime() >= windowEnd) return { at: reset, viaReset: true };
  return { at: new Date(windowEnd), viaReset: false };
}

/**
 * Whether the GLOBAL usage hold latch is armed, for the read-only `usageHoldArmed` boolean on
 * `GET /api/usage/limits` (card 3221d0d9). It is `isLikelyNearClaudeUsageLimit` — the SAME predicate
 * `worker_spawn` refuses on — OR a latch file that exists but cannot be read or parsed.
 *
 * ⛔ The corrupt-file arm fails VISIBLE, deliberately. `readClaudeUsageState` swallows a corrupt file to
 * `{}` (so `worker_spawn` is not blocked by it), but the web hides "Clear usage hold" when this is
 * false, and clearing is what removes the file. Reading a corrupt file as "not armed" would make it
 * unclearable from the UI. Only a boolean leaves here — never a timestamp, a path or the file's content.
 */
export function isUsageHoldArmed(now: Date = new Date(), recencyWindowMs: number = RECENCY_WINDOW_MS): boolean {
  if (isLikelyNearClaudeUsageLimit(now, recencyWindowMs)) return true;
  try {
    if (!fs.existsSync(STATE_PATH)) return false;
    const parsed: unknown = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
    return !(parsed && typeof parsed === "object");
  } catch {
    return true;
  }
}

/**
 * The instant the current usage limit is expected to clear — the RETRY-AFTER deadline. Derived from the
 * SAME boundary `isLikelyNearClaudeUsageLimit` uses to decide "still limited", surfaced as a Date so a
 * spawn-blocked manager can compute when to retry instead of guessing: a KNOWN future reset wins;
 * otherwise the recency-window end (`lastRateLimitAt + recencyWindowMs`). Returns undefined exactly when
 * `isLikelyNearClaudeUsageLimit` would return false (not currently limited / reset already passed).
 */
export function getClaudeUsageLimitRetryAfter(now: Date = new Date(), recencyWindowMs: number = RECENCY_WINDOW_MS): Date | undefined {
  const until = limitedUntil(readClaudeUsageState(), recencyWindowMs);
  if (!until) return undefined;
  const limited = until.viaReset ? now.getTime() <= until.at.getTime() : now.getTime() < until.at.getTime();
  return limited ? until.at : undefined;
}

/**
 * Structured refusal for a usage-limit-blocked `worker_spawn` (PL Auditor finding #7). Carries the
 * retry-after deadline (ISO) so the MCP surface returns `{ error, retryAfter }` instead of the old bare
 * `throw new Error("usage limit active")` string — a spawn-blocked manager can schedule a wake to that
 * deadline rather than guess, and the daemon registers it for the clear-usage-hold auto-wake cascade.
 * `retryAfter` is absent only in the degenerate race where the limit cleared between the check and the throw.
 */
export class UsageLimitError extends Error {
  readonly retryAfter?: string; // ISO deadline
  constructor(retryAfter?: string) {
    super(retryAfter ? `usage limit active — retry after ${retryAfter}` : "usage limit active");
    this.name = "UsageLimitError";
    this.retryAfter = retryAfter;
  }
}
