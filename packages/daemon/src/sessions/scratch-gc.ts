import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db.js";
import { isStandingRole, type Session } from "@loom/shared";
import { SCRATCH_ROOT_DIR } from "../paths.js";
import { killableRemoveDir, raceRemoval, type RemoveDirResult } from "../git/worktrees.js";
import { listAllTranscriptIdsAsync, lookForClaudeTranscript } from "../pty/claude-transcript.js";
import { lookForCodexRollout } from "../pty/codex-transcript.js";
import { engineTranscriptExists } from "./transcript.js";

/**
 * Card 9775559c — boot GC for `SCRATCH_ROOT_DIR` (`~/.loom/tmp/scratch/<sessionId>`), which nothing has
 * ever deleted (see card 2c8589c9's design report + LEAD RULING for the full evidence trail). This is the
 * BUILD half of that design; every constant/predicate/safety-constraint below traces back to a specific
 * ruling there — see the inline citations rather than re-arguing them here.
 *
 * ╔═ THE TWO PREDICATES THIS DELIBERATELY DOES NOT USE — both were measured destroying live data ═══════╗
 * ║ `archived_at` is NOT terminal: archiving is automatic on pty exit and `resume()` clears it, and a     ║
 * ║ measured snapshot found 1,173 of 1,185 dirs exited+archived — keying on it would reap essentially     ║
 * ║ everything, including every still-resumable session. And the cached `resumability` column is          ║
 * ║ documented in-repo as STICKY/unreliable (`orchestration/crash-orphaned-workers.ts`'s own doc: a        ║
 * ║ TOCTOU miss can "permanently stamp a perfectly-healthy worker `dead`"), and was measured LYING for 13  ║
 * ║ real dirs whose engine transcript was present on disk. Neither column is trustworthy without a live    ║
 * ║ re-check, so — exactly like `deriveCrashOrphanedWorkers` and `resume()` — this sweep re-verifies       ║
 * ║ transcript existence AT SWEEP TIME: via {@link listAllTranscriptIdsAsync} for a claude row, or the           ║
 * ║ harness-aware per-session {@link engineTranscriptExists} for a codex row (card cb8b7eff) — never       ║
 * ║ trusting either cached column.                                                                          ║
 * ╚══════════════════════════════════════════════════════════════════════════════════════════════════════╝
 */

/** A Loom session id is a `crypto.randomUUID()` v4 UUID — this is what makes a scratch-root entry name
 *  safely reapable-by-shape: only a v4-UUID-shaped DIRECT CHILD of the scratch root is ever a candidate.
 *  Everything else under the root (the 2 no-DB-row test-fixture dirs, the 9 agent-written loose root
 *  files, any future non-uuid entry) is untouched BY CONSTRUCTION, never by an exclusion list that could
 *  drift — see the scope doc on {@link sweepUnresumableScratchDirs} for why that's a decision, not a gap. */
const V4_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Grace period past which a transcript-gone dir is reapable (card 9775559c's design report: "N=7 is
 *  cheap insurance for a reconfigured/hand-deleted transcript, NOT the load-bearing part" — the load-
 *  bearing gate is transcript ABSENCE itself, which empirically already means Claude Code's own ~30-day
 *  retention already pruned it; this just guards the rarer case of a transcript missing for some other
 *  reason shortly after last activity, where reaping immediately would be needlessly aggressive). */
const SCRATCH_GC_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Bounded concurrency for the removal fan-out (design ruling: "Bound the concurrency (4-8)" — copying
 *  `sweepAllRunSnapshots`'s unbounded `Promise.all` verbatim would spawn one OS removal process PER
 *  candidate dir; at the measured corpus scale (604 reapable dirs) that's 604 concurrent `rmdir /s /q`
 *  processes on the owner's Windows host, a real host-starvation shape). */
export const SCRATCH_GC_CONCURRENCY = 6;

/** Per-removal timeout — mirrors `runs/snapshot.ts`'s `RUN_SNAPSHOT_TIMEOUT_MS` (same class of local,
 *  no-network directory removal). */
const SCRATCH_GC_REMOVE_TIMEOUT_MS = 15_000;

/**
 * Total-bytes ceiling for `SCRATCH_ROOT_DIR` — a WARN-only signal, never an eviction trigger (design
 * ruling, option (b): a cap that evicts would have to evict still-resumable dirs, trading correctness for
 * a bound — rejected). 1 GiB is a deliberately generous but genuinely bounded ceiling for a local dev-tool
 * scratch cache (comparable in spirit to `gate-spill.ts`'s own `GATE_SPILL_MAX_TOTAL_BYTES` reasoning,
 * scaled up because this root also holds Playwright PNG/video captures, an order of magnitude larger per
 * file than a gate-output log) — the number to defend or shrink going forward, not a computed constant.
 * Read by {@link measureScratchRoot}; surfaced on `served_status` (see `served-status.ts`) per the
 * design's BINDING condition that a ceiling must land where a named actor already reads, never a boot log
 * line nobody opens.
 */
export const SCRATCH_ROOT_WARN_BYTES = 1 * 1024 * 1024 * 1024;

/**
 * @decision 7fa86dc2 — daemon-lifetime set of paths whose removal wedged (timeout/kill). Never retried in this process (bd9fc808); a restart clears it.
 *
 * Shared by the scratch sweep and the per-session log sweep (`session-files-gc.ts`). Keys are lower-cased on win32.
 */
const wedgedSessionFilePaths = new Set<string>();
const wedgedKey = (p: string): string => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
export function markSessionFilePathWedged(p: string): void { wedgedSessionFilePaths.add(wedgedKey(p)); }
export function isSessionFilePathWedged(p: string): boolean { return wedgedSessionFilePaths.has(wedgedKey(p)); }
/** TEST SEAM — production never calls this. */
export function __resetWedgedSessionFilePathsForTest(): void { wedgedSessionFilePaths.clear(); }

/** Injectable seam mirroring `runs/snapshot.ts`'s `RunSnapshotRemoveDeps` — lets a test simulate a wedged
 *  (never-settling) removal, freeze "now", or substitute the live-transcript-id set without touching the
 *  real `~/.claude/projects`. Real callers (the boot hook) never pass any of these. */
export interface ScratchGcDeps {
  removeDir?: (target: string, timeoutMs: number) => Promise<RemoveDirResult>;
  timeoutMs?: number;
  nowMs?: number;
  /** The live engine-transcript-id set for CLAUDE rows only — defaults to a real, single-pass
   *  `listAllTranscriptIdsAsync()` listing of `~/.claude/projects`. A test injects a fixed `Set` instead of
   *  pointing at a real fixture tree. Never consulted for a `harness:"codex"` row — see
   *  {@link codexTranscriptExists}. */
  transcriptIds?: Set<string>;
  /** Per-session resumability check for a `harness:"codex"` row — defaults to the harness-aware
   *  `engineTranscriptExists(cwd, id, "codex")` (`sessions/transcript.ts`), which dispatches to codex's
   *  own rollout-file scan (`pty/codex-transcript.ts`) — the SAME check `resume()`'s own ghost-resume
   *  guard already trusts (`sessions/service.ts`). A codex conversation id is a codex rollout id and can
   *  NEVER appear in {@link transcriptIds} (that set scans ONLY `~/.claude/projects`), so a codex row
   *  needs this separate per-session check rather than folding into the claude bulk set (card cb8b7eff).
   *  A test injects a fixed function instead of touching a real `~/.codex/sessions` tree. */
  codexTranscriptExists?: (cwd: string, engineSessionId: string) => boolean;
  /** @decision 20ddf9da — parked, pause-held and resume-waiting sessions: neither arm removes their dir, whatever
   *  the transcript says. Only ending the park or hold releases it. */
  holdIds?: ReadonlySet<string>;
  /**
   * @decision 7fa86dc2 — age arm: scoped reversal of 9775559c's "resumable dirs are kept"; never a standing role, protected or live session.
   *
   * Idle ≥ `retentionMs` is reaped even if its transcript still exists. Absent = the transcript-gone arm only, byte-identical.
   */
  ageArm?: { retentionMs: number; protectedIds: ReadonlySet<string> };
  /** A live pty overrides a stale `exited` row. Consulted unconditionally before EVERY delete (both arms); unset = no pty is alive (tests / legacy callers). */
  isPtyAlive?: (sessionId: string) => boolean;
  /** Skip the transcript-gone arm (it needs a synchronous `~/.claude/projects` scan — the periodic tick runs it only occasionally). */
  skipTranscriptArm?: boolean;
  /** Per-pass cap on dirs removed; the remainder waits for the next tick. Unset = unbounded (legacy boot behaviour). */
  maxDirs?: number;
}

export interface ScratchGcResult {
  /** v4-uuid-shaped direct children of the scratch root that were considered at all. */
  scanned: number;
  /** Dir names actually removed (both arms; {@link reapedByAge} is the age-arm subset). */
  reaped: string[];
  /** Subset of {@link reaped} removed by the age arm (the transcript was still present). */
  reapedByAge: string[];
  /** Candidates skipped because the row/pty turned live between selection and delete. */
  skippedLive: number;
  /** Candidates left for the next pass by `maxDirs`. */
  deferredByCap: number;
  /** Candidates skipped because an earlier pass of THIS process already wedged on them (never retried in-process). */
  skippedWedged: number;
  /** Transcript-arm candidates kept because the second, per-session look did not say "not there". */
  keptOnDoubt: number;
  /** Set to the error code, or "EMPTY", when the claude listing could not be trusted: no claude dir went for a missing transcript. */
  transcriptArmSkipped?: string;
  /** Dir names whose removal was attempted but genuinely wedged (killed or failed; a killed one is never retried in this process). */
  wedged: string[];
}

/** Card 0e701396 — the label `classifyScratchDirResumability` returns, factored out of predicates 2-5
 *  below so the sweep (which deletes) and `scratch-largest-dirs.ts`'s reporter (which only reads, for
 *  `served_status`'s `scratchLargestDirs`) share ONE answer and can never drift. Deliberately excludes
 *  predicate 6 (the grace period) — that is a deletion-timing decision the sweep alone makes; the
 *  reporter surfaces raw `ageDays` instead and lets a human compare it against the grace period itself. */
export type ScratchDirResumability = "unknown" | "no-row" | "live" | "no-engine-id" | "resumable" | "unresumable";

export interface ScratchDirClassification {
  status: ScratchDirResumability;
  /** The session row, when one exists (every status except `"no-row"`) — lets a caller that already
   *  has this (e.g. for `lastActivity`/`ageDays`) avoid a second `db.getSession` call. */
  row?: Session;
}

/**
 * Card 0e701396 — predicates 2-5 of `sweepUnresumableScratchDirs`'s own approved predicate (see this
 * file's header doc), factored into one pure, non-deleting function so the sweep and the
 * `scratch-largest-dirs.ts` reporter ask the EXACT SAME question rather than two that merely correlate.
 * Never deletes anything and never reads predicate 6 (the grace period) — see {@link ScratchDirResumability}.
 */
export function classifyScratchDirResumability(
  db: Db,
  name: string,
  deps: Pick<ScratchGcDeps, "codexTranscriptExists"> & { /** null = the claude listing failed. */ transcriptIds: Set<string> | null },
): ScratchDirClassification {
  const row = db.getSession(name);
  if (!row) return { status: "no-row" }; // predicate 2
  if (row.processState === "live" || row.processState === "starting") return { status: "live", row }; // predicate 3
  if (!row.engineSessionId) return { status: "no-engine-id", row }; // predicate 4
  const liveTranscriptIds = deps.transcriptIds;
  const codexTranscriptExists = deps.codexTranscriptExists ?? ((cwd, id) => engineTranscriptExists(cwd, id, "codex"));
  if (row.harness !== "codex" && liveTranscriptIds === null) return { status: "unknown", row };
  const stillResumable = row.harness === "codex"
    ? codexTranscriptExists(row.cwd, row.engineSessionId)
    : liveTranscriptIds!.has(row.engineSessionId);
  return { status: stillResumable ? "resumable" : "unresumable", row }; // predicate 5
}

async function withBoundedConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function lane(): Promise<void> {
    while (next < items.length) {
      const item = items[next++]!;
      await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => lane()));
}

/**
 * Sweep of `SCRATCH_ROOT_DIR` — remove a session's scratch dir iff it can no longer be resumed AND is past
 * a grace period (the transcript-gone arm), re-verified live rather than trusted from a cached column (see
 * this file's header doc); plus, when `deps.ageArm` is set, the age arm (card 7fa86dc2). Never called
 * synchronously on any hot path (the predicate needs a DB read PLUS a directory scan — far too heavy for
 * `createPty`'s synchronous spawn path). Driven by `SessionService.sweepSessionFilesOnce` (the worktree-GC
 * tick, and once when that sweeper arms after boot reconcile; a sweeper interval ≤ 0 disables both, which
 * only tests use). Best-effort and NEVER throws for an individual entry — a wedged removal is left on disk
 * and never retried in this process (`killableRemoveDir` + `raceRemoval`, fail-SAFE — never a retrying
 * `fs.rm`; see `git/worktrees.ts`'s own doc on why a retry loop over a hung removal leaked the whole daemon
 * once already, card 26c661cd/bd9fc808).
 *
 * THE APPROVED PREDICATE (card 9775559c) — reap a scratch dir iff, ALL of:
 *   1. its name is a v4-UUID (a direct child of the root that isn't is untouched by construction — this
 *      DELIBERATELY excludes the 2 no-DB-row test-fixture dirs some daemon tests still leak into the real
 *      scratch root, and the 9 agent-written loose root files; neither is reachable by a session-id-keyed
 *      sweep, and a test fixture could be mid-write during a sweep on a host also running tests);
 *   2-5. {@link classifyScratchDirResumability} returns `"unresumable"` — card 0e701396 factored these
 *      four checks (DB row exists / not `live`/`starting` / `engineSessionId` set / not still resumable
 *      per its own harness's liveness source) out of this loop into that one pure, non-deleting function,
 *      shared with `scratch-largest-dirs.ts`'s `served_status` reporter so the two can never ask two
 *      different questions that merely correlate (see that function's own doc for the per-predicate
 *      detail, unchanged from this sweep's original inline logic);
 *   6. `lastActivity` is older than {@link SCRATCH_GC_GRACE_MS} — deliberately NOT folded into the shared
 *      classifier: this is a deletion-TIMING decision the sweep alone makes, while the reporter surfaces
 *      raw age instead and lets a human compare it against the grace period themselves.
 */
export async function sweepUnresumableScratchDirs(db: Db, deps: ScratchGcDeps = {}): Promise<ScratchGcResult> {
  const result: ScratchGcResult = { scanned: 0, reaped: [], reapedByAge: [], skippedLive: 0, deferredByCap: 0, skippedWedged: 0, keptOnDoubt: 0, wedged: [] };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(SCRATCH_ROOT_DIR, { withFileTypes: true });
  } catch {
    return result; // scratch root absent — nothing to sweep
  }

  const nowMs = deps.nowMs ?? Date.now();
  // The `~/.claude/projects` listing, taken whole BEFORE the loop: it is the only await ahead of the candidate
  // list, so every row below is read and classified with nothing interleaved. A skipTranscriptArm pass needs none.
  // @decision c62544fa — a listing that failed, or holds no transcript at all, removes no claude dir this pass
  // (those rows classify as "unknown"); codex rows and the age arm go on.
  let liveTranscriptIds: Set<string> | null = deps.transcriptIds ?? null;
  let emptyListing = false;
  if (!liveTranscriptIds && !deps.skipTranscriptArm) {
    const listing = await listAllTranscriptIdsAsync();
    if ("ids" in listing) {
      // A root that lists fine and holds nothing was moved away and recreated, or is another config dir.
      if (listing.ids.size > 0) liveTranscriptIds = listing.ids;
      else emptyListing = true;
    } else {
      result.transcriptArmSkipped = listing.error;
      // eslint-disable-next-line no-console
      console.warn(`[scratch-gc] the claude transcript listing failed (${listing.error}): no claude dir is removed for a missing transcript this pass`);
    }
  }
  const codexTranscriptExists = deps.codexTranscriptExists ?? ((cwd, id) => engineTranscriptExists(cwd, id, "codex"));
  const timeoutMs = deps.timeoutMs ?? SCRATCH_GC_REMOVE_TIMEOUT_MS;
  const removeDir = deps.removeDir ?? ((p, ms) => killableRemoveDir(p, ms));
  const ageArm = deps.ageArm && deps.ageArm.retentionMs > 0 ? deps.ageArm : undefined;
  const isPtyAlive = deps.isPtyAlive ?? (() => false);

  const candidates: { name: string; byAge: boolean }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !V4_UUID_RE.test(entry.name)) continue; // scope: non-uuid entries + loose root files untouched
    result.scanned++;
    if (deps.holdIds?.has(entry.name)) continue;
    if (isSessionFilePathWedged(path.join(SCRATCH_ROOT_DIR, entry.name))) { result.skippedWedged++; continue; }

    // @decision 7fa86dc2 — age arm first (no transcript lookup): row exists, `exited` (anything else counts as live, as in the worktree sweep),
    // not protected / pty-alive, a non-null non-standing role (plain role:null sessions are the owner's own terminals), idle ≥ retention.
    if (ageArm) {
      const row = db.getSession(entry.name);
      if (row && row.processState === "exited"
        && !ageArm.protectedIds.has(entry.name) && !isPtyAlive(entry.name) && !!row.role && !isStandingRole(row.role)) {
        const lastMs = Date.parse(row.lastActivity);
        if (Number.isFinite(lastMs) && nowMs - lastMs >= ageArm.retentionMs) {
          candidates.push({ name: entry.name, byAge: true });
          continue;
        }
      }
    }
    if (deps.skipTranscriptArm) continue;

    // Card 0e701396 — predicates 2-5 now live in classifyScratchDirResumability (this file), shared with
    // scratch-largest-dirs.ts's reporter; only a classification of "unresumable" is a deletion candidate
    // at all (every other label is exactly the same `continue` this loop always did, just named).
    const classification = classifyScratchDirResumability(db, entry.name, { transcriptIds: liveTranscriptIds, codexTranscriptExists });
    if (emptyListing && classification.status === "unknown" && classification.row!.harness !== "codex") result.transcriptArmSkipped = "EMPTY";
    if (classification.status !== "unresumable") continue;
    const row = classification.row!; // "unresumable" always carries a row (predicate 2 already passed)
    const lastActivityMs = Date.parse(row.lastActivity);
    if (Number.isNaN(lastActivityMs) || nowMs - lastActivityMs < SCRATCH_GC_GRACE_MS) continue; // predicate 6

    candidates.push({ name: entry.name, byAge: false });
  }

  if (result.transcriptArmSkipped === "EMPTY") {
    // eslint-disable-next-line no-console
    console.warn("[scratch-gc] the claude projects folder holds no transcript at all (EMPTY): no claude dir is removed for a missing transcript this pass");
  }
  // The cap counts removals, not candidates: a dir kept on doubt must not take a place from a real one every pass.
  const cap = deps.maxDirs ?? Infinity;
  let taken = 0;

  await withBoundedConcurrency(candidates, SCRATCH_GC_CONCURRENCY, async ({ name, byAge }) => {
    if (taken >= cap) { result.deferredByCap++; return; }
    let lookedFor: string | null = null;
    if (!byAge) {
      // A second look for this one session: only a positive "not there" deletes (the listing is a snapshot, and
      // the codex check above skips what it cannot read). The row is re-read after it, right before the delete.
      const row = db.getSession(name);
      if (!row?.engineSessionId || (await (row.harness === "codex" ? lookForCodexRollout(row.engineSessionId) : lookForClaudeTranscript(row.engineSessionId))) !== "absent") {
        result.keptOnDoubt++;
        return;
      }
      lookedFor = row.engineSessionId;
    }
    // @decision 7fa86dc2 — re-check liveness IMMEDIATELY before the delete (selection above may be many awaits old).
    const fresh = db.getSession(name);
    const notReapable = !fresh || fresh.processState === "live" || fresh.processState === "starting"
      || (byAge && fresh.processState !== "exited") || isPtyAlive(name);
    if (notReapable) {
      result.skippedLive++;
      return;
    }
    // The look took time: the row must still name the id that was looked for and still be past the grace.
    if (lookedFor !== null && (fresh.engineSessionId !== lookedFor || !(nowMs - Date.parse(fresh.lastActivity) >= SCRATCH_GC_GRACE_MS))) {
      result.keptOnDoubt++;
      return;
    }
    if (taken >= cap) { result.deferredByCap++; return; }
    taken++;
    const target = path.join(SCRATCH_ROOT_DIR, name);
    const raceOutcome = await raceRemoval(removeDir(target, timeoutMs), timeoutMs);
    const removed = raceOutcome.kind === "result" && raceOutcome.result.removed;
    if (removed) {
      result.reaped.push(name);
      if (byAge) result.reapedByAge.push(name);
    } else {
      result.wedged.push(name);
      if (raceOutcome.kind === "timeout" || (raceOutcome.kind === "result" && raceOutcome.result.killed)) markSessionFilePathWedged(target);
      // card c2fc8d84: a "rejected" (never-started) removeDir — e.g. killableRemoveDir's own spawnChild
      // throwing synchronously — is logged distinctly from a genuine timeout/kill; never "genuinely wedged".
      const reason = raceOutcome.kind === "rejected"
        ? `removal failed to start: ${raceOutcome.message}`
        : (raceOutcome.kind === "timeout" || raceOutcome.result.killed) ? "genuinely wedged" : "clean failure";
      // eslint-disable-next-line no-console
      console.warn(`[scratch-gc] sweep could not remove ${target} (${reason}; ${raceOutcome.kind === "timeout" || (raceOutcome.kind === "result" && raceOutcome.result.killed) ? "not retried in this process" : "left for the next sweep"})`);
    }
  });

  return result;
}

/**
 * Card 1a686bad — the scratch sweep's own OUTCOME (the LAST pass since card 7fa86dc2), made readable by `served_status` (see `served-status.ts`).
 * `reconcileRunsOnBoot` fires {@link sweepUnresumableScratchDirs} fire-and-forget (`void ….catch(...)`) and
 * discards the returned {@link ScratchGcResult} — so today a sweep that scanned 1,395 dirs and reaped 0 is
 * byte-identical, on every observable surface, to a sweep that threw on its first statement and was
 * swallowed by that `.catch`, or to one that never ran at all. This module-level record (mirrors
 * `served-status.ts`'s own `processBuiltSha`, captured once and read fresh by every `served_status` call —
 * see that module's doc for why "once" is deliberate there; here it's "once per boot, mutated in place as
 * the ONE outstanding sweep progresses" instead, since a NEW value legitimately arrives over time) is what
 * closes that gap: a state machine with four cases, so "not finished yet" and "reaped 0" and "threw" are
 * three DIFFERENT, distinguishable values rather than one indistinguishable silence.
 *
 * ⛔ Do NOT read `state:"not-started"` as itself informative in production — `runBootScratchGcSweep` is
 * called synchronously, unconditionally, from `reconcileRunsOnBoot` before `app.listen()`, so by the time
 * anything could call `served_status` the state has already advanced to at least `"in-progress"`. The
 * `"not-started"` case exists for a fresh module import (a test that never calls the boot wrapper) and for
 * `__resetScratchGcSweepOutcomeForTest`, never for a real boot.
 */
export type ScratchGcSweepOutcome =
  | { state: "not-started" }
  | { state: "in-progress"; startedAt: string }
  | { state: "completed"; startedAt: string; completedAt: string; scanned: number; reaped: number; wedged: number; /** These two: from the last pass that RAN the transcript arm. */ keptOnDoubt?: number; transcriptArmSkipped?: string }
  | { state: "failed"; startedAt: string; failedAt: string; error: string };

let bootScratchGcSweepOutcome: ScratchGcSweepOutcome = { state: "not-started" };
let lastTranscriptArm: { keptOnDoubt?: number; transcriptArmSkipped?: string } = {};

/** Fresh read for `served_status`/`buildServedStatus` — same "read whatever the module currently holds"
 *  discipline as every other field on that surface (see `served-status.ts`'s own doc on why its sibling
 *  fields are fresh, uncached reads). */
export function getBootScratchGcSweepOutcome(): ScratchGcSweepOutcome {
  return bootScratchGcSweepOutcome;
}

/** TEST SEAM — mirrors `served-status.ts`'s `__setProcessBuiltInfoForTest`. Production code never calls
 *  this; it lets a test reset the module-level record between cases without a real process restart. */
export function __resetScratchGcSweepOutcomeForTest(): void {
  bootScratchGcSweepOutcome = { state: "not-started" };
  lastTranscriptArm = {};
}

/**
 * Recording wrapper around {@link sweepUnresumableScratchDirs} (the name is historical: it is now called by
 * `runSessionFilesGcPass` on every worktree-GC tick and once at arm time, no longer from `reconcileRunsOnBoot`).
 * Records `"in-progress"` synchronously and returns the settled promise (never rejects); the async sweep
 * itself is unchanged — this only adds recording around it. A rejected sweep records `"failed"` with the error message rather than leaving the record
 * stuck at `"in-progress"` forever, and still logs via the same `console.warn` the bare call used to.
 */
export function runBootScratchGcSweep(db: Db, deps: ScratchGcDeps = {}): Promise<ScratchGcResult | null> {
  const startedAt = new Date().toISOString();
  bootScratchGcSweepOutcome = { state: "in-progress", startedAt };
  // @decision 7fa86dc2 — now also driven by every periodic tick (not only boot), so this RETURNS the settled
  // promise (never rejects) for the caller's one summary line; the outcome record then reflects the LAST pass.
  return sweepUnresumableScratchDirs(db, deps)
    .then((result) => {
      // Most ticks skip the arm; they must not wipe what the last one that ran it found.
      if (!deps.skipTranscriptArm) {
        lastTranscriptArm = { keptOnDoubt: result.keptOnDoubt, ...(result.transcriptArmSkipped !== undefined ? { transcriptArmSkipped: result.transcriptArmSkipped } : {}) };
      }
      bootScratchGcSweepOutcome = {
        state: "completed",
        startedAt,
        completedAt: new Date().toISOString(),
        scanned: result.scanned,
        reaped: result.reaped.length,
        wedged: result.wedged.length,
        ...lastTranscriptArm,
      };
      return result;
    })
    .catch((e) => {
      bootScratchGcSweepOutcome = {
        state: "failed",
        startedAt,
        failedAt: new Date().toISOString(),
        error: (e as Error).message,
      };
      console.warn(`[boot] scratch dir sweep failed: ${(e as Error).message}`);
      return null;
    });
}

/** Limits of one {@link measureScratchRoot} walk. A walk that hits either one stops and says `truncated`. */
export const SCRATCH_WALK_BOUNDS = { maxEntries: 2_000_000, maxMs: 10 * 60 * 1000 };

export interface ScratchRootMeasurement {
  /** The WHOLE root (every entry, not just v4-uuid-shaped reap candidates), since this feeds a footprint
   *  warning, not the reap scope. A LOWER BOUND when `truncated`. */
  totalBytes: number;
  /** Direct v4-uuid-shaped child dirs only, the same scope as {@link sweepUnresumableScratchDirs}'s candidates. */
  dirs: { name: string; bytes: number }[];
  truncated: boolean;
  entries: number;
}

/**
 * One walk of the scratch root for both the total and the per-dir sizes. One filesystem operation at a
 * time, each through `fs.promises`, so it yields to the event loop between them and never holds more than
 * one libuv thread. Symlinks and junctions are not followed. An unreadable or vanished entry adds 0; a root
 * that cannot be listed for any reason other than not existing THROWS, so it is never reported as empty.
 *
 * @decision c62544fa — never walk this root synchronously: a large one froze the daemon for minutes.
 */
export async function measureScratchRoot(
  root: string = SCRATCH_ROOT_DIR,
  bounds: { maxEntries: number; maxMs: number } = SCRATCH_WALK_BOUNDS,
): Promise<ScratchRootMeasurement> {
  const deadline = Date.now() + bounds.maxMs;
  const out: ScratchRootMeasurement = { totalBytes: 0, dirs: [], truncated: false, entries: 0 };

  async function walk(dir: string, list: fs.Dirent[]): Promise<void> {
    for (const entry of list) {
      if (out.entries >= bounds.maxEntries || Date.now() > deadline) out.truncated = true;
      if (out.truncated) return;
      out.entries++;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const top = dir === root && V4_UUID_RE.test(entry.name);
        const before = out.totalBytes;
        let children: fs.Dirent[] = [];
        try { children = await fs.promises.readdir(full, { withFileTypes: true }); } catch { /* best-effort */ }
        await walk(full, children);
        if (top) out.dirs.push({ name: entry.name, bytes: out.totalBytes - before });
      } else if (entry.isFile()) {
        try { out.totalBytes += (await fs.promises.stat(full)).size; } catch { /* best-effort */ }
      }
    }
  }

  let top: fs.Dirent[];
  try {
    top = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw e;
  }
  await walk(root, top);
  return out;
}
