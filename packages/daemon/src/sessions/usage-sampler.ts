import { randomUUID } from "node:crypto";
import type { Session } from "@loom/shared";
import type { Db, UsageCursor } from "../db.js";
import { IncrementalRunUsageReader, readTranscriptUsage, type TranscriptUsage } from "./context.js";
import { computeRunCostUsd } from "./pricing.js";

/** app_meta one-time marker for the boot backfill (same fire-exactly-once pattern as the first-run /
 *  archived_at / held backfills). Daemon-GLOBAL (app_meta is not project-scoped); set once per LOOM_HOME. */
const BACKFILL_MARKER_KEY = "usage_backfill_done";

/**
 * The denormalized `UsageSample.taskId` to write for `session` (card 58d5a36f Code Review): `null` for a
 * manager/platform session, REGARDLESS of whatever that session's own `taskId` happens to be — enforced
 * HERE, at the one write chokepoint, rather than trusted to never be set upstream. `aggregateSessionUsage`'s
 * read-side role check already excludes manager/platform from `byTask` even if a sample carries a task id,
 * but that check depends on the session row still being LIVE to read `role` from; once a manager/platform
 * session is purged, nothing on the read side can tell it apart from an ordinary purged worker row. Writing
 * `null` here closes that gap at the source: a purged manager/platform row can never resurface attributed
 * to a task via the sample's own denormalized column, which is exactly the column designed to survive a
 * purge.
 *
 * For a non-manager/platform session with no `taskId` of its own (a taskless review spawn), falls back
 * to `reviewOfTaskId` so a review worker's billed usage attributes to the task it reviewed instead of
 * `unattributed`. A TASKED session's own `taskId` always wins (see `review-spawn-nochanges.mjs` scenario
 * D, the ALIASED case where both are set to the same task).
 *
 * @decision aaacafe4 — never merge or prefer `reviewOfTaskId` over `taskId`; read it only as a fallback.
 */
function sampleTaskId(session: Session): string | null {
  return session.role === "manager" || session.role === "platform"
    ? null
    : (session.taskId ?? session.reviewOfTaskId ?? null);
}

/** app_meta one-time marker for the corrective reset that ships the restart-double-count fix. The boot that
 *  first deploys this code wipes the (inflated) samples + clears BACKFILL_MARKER_KEY so the corrected
 *  backfill repopulates clean; every later boot is a no-op. Bump the suffix if a future correction needs to
 *  re-run. See `correctiveResetOnce`. */
const RESET_MARKER_KEY = "usage_samples_reset_v1";

/** app_meta one-time marker for the upgrade from "subtract what is stored" to per-transcript cursors. */
const CURSOR_SEED_MARKER_KEY = "usage_cursors_seeded_v1";

type Totals = UsageCursor["booked"];

const NOTHING: Totals = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
const FIELDS = Object.keys(NOTHING) as (keyof Totals)[];
const tokens = (t: Totals): number => FIELDS.reduce((n, f) => n + t[f], 0);

export interface UsageSamplerDeps {
  db: Db;
  /** Sampler cadence (ms) — config `usageSampleIntervalMs` (default 5m). Injectable so a test drives tick() directly. */
  intervalMs: number;
  /** Retention (days) — config `usageSampleRetentionDays` (default 90); old samples pruned each tick. */
  retentionDays: number;
}

/**
 * Session usage telemetry COLLECTION engine (epic c9924bcd, card B) — the daemon-side background sampler
 * that fills `session_usage_samples` (card A's table). 100% daemon-side and **token-free** (load-bearing
 * owner constraint): it NEVER invokes an agent or makes a model call — it only reads the transcript JSONL
 * files the engine already writes to disk and prices them with the same per-model rate table Agent Runs
 * use (`computeRunCostUsd`). Pure Node + SQLite.
 *
 * Lifecycle mirrors the IDLE WATCHER (`orchestration/idle-watcher.ts`): constructed at boot, `start()`ed
 * with a config-driven interval, `stop()`ed on graceful shutdown.
 *
 * Each stored row is a per-interval DELTA (additive), so the read-side aggregation is a plain SUM. The
 * delta is `the transcript's cumulative − its stored cursor`, written together with the new cursor.
 *
 * @decision bc4c1e59 — never derive "already booked" from memory or from a sum of sample rows: the cursor,
 * keyed by transcript and written in the sample's transaction, is the only baseline.
 */
export class UsageSampler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** LAYER 1: incremental+async transcript reader (parses only appended bytes per tick). Its per-session
   *  cache is dropped on exit and cleared on the corrective reset; it holds nothing the cursor relies on. */
  private incrementalReader = new IncrementalRunUsageReader();
  /** Serializes EVERY async op (a tick, an onSessionExit) into ONE chain, so their per-session awaits can
   *  NEVER interleave: two ops between one cursor read and its write would book the same slice twice, and
   *  would race the reader cache's offset. A coarse mutex — these are cheap IO. */
  private opChain: Promise<unknown> = Promise.resolve();
  /** Re-entrancy guard for the PERIODIC timer only: true while a timer-driven tick is in flight, so an
   *  overlapping fire is a no-op (a skipped periodic tick is harmless — the next catches up via the
   *  cumulative). Direct callers (tests, onSessionExit) still enqueue and always run. */
  private ticking = false;
  constructor(private deps: UsageSamplerDeps) {}

  /** Run `fn` after all previously-enqueued sampler ops complete, and never concurrently with them. The
   *  chain is kept alive (failures swallowed) so one throwing op can't wedge every later op. Returns fn's
   *  own promise (so a direct `await sampler.tick()` still sees the real completion/rejection). */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn); // run regardless of a prior op's outcome
    this.opChain = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Cursors must exist for already-stored usage before anything is booked. `start()` runs this at boot, and
   * every op calls it again first and books nothing when it throws.
   */
  private ensureCursorsSeeded(now: Date): void {
    const db = this.deps.db;
    // Before the first backfill nothing can have been pruned: a row's age says nothing yet.
    const prunedBefore = db.getMeta(BACKFILL_MARKER_KEY) === undefined
      ? null
      : new Date(now.getTime() - this.deps.retentionDays * 86_400_000).toISOString();
    db.seedUsageCursorsOnce(CURSOR_SEED_MARKER_KEY, prunedBefore, now.toISOString());
  }

  /** The transcript's cursor, and the age bound its lines are counted from. `now` is the time of this read. */
  private cursorFor(session: Session, now: Date): { cursor: UsageCursor | null; notBefore: number } {
    const engineSessionId = session.engineSessionId!;
    const cursor = this.deps.db.getUsageCursor(engineSessionId);
    if (cursor) return { cursor, notBefore: cursor.notBefore };
    // A new transcript may start with a copy of history: older than the row (a fork), or already counted
    // under another transcript of this row (a rotation). The +1 drops a line stamped AT the last counted one.
    // Never later than this read: a line stamped in the future would shut this transcript out until then.
    const elsewhere = this.deps.db.usageLastLineElsewhere(session.id, engineSessionId);
    return { cursor, notBefore: Math.max(Date.parse(session.createdAt) || 0, elsewhere === null ? 0 : Math.min(elsewhere + 1, now.getTime())) };
  }

  /**
   * Book what `cum` (the transcript's current cumulative) holds beyond its cursor, and move the cursor.
   * Returns true iff a sample row was written.
   *
   * A cumulative BELOW the cursor in any field means the file was rewritten shorter: nothing is booked and
   * the cursor comes down to it, so that only later usage counts.
   */
  private book(session: Session, cursor: UsageCursor | null, notBefore: number, cum: TranscriptUsage, ts: string): boolean {
    const total: Totals = {
      inputTokens: cum.inputTokens, outputTokens: cum.outputTokens,
      cacheCreationTokens: cum.cacheCreationTokens, cacheReadTokens: cum.cacheReadTokens,
    };
    const booked = cursor ? cursor.booked : NOTHING;
    const shrank = FIELDS.some((f) => total[f] < booked[f]);
    const delta: Totals = shrank ? NOTHING : {
      inputTokens: total.inputTokens - booked.inputTokens,
      outputTokens: total.outputTokens - booked.outputTokens,
      cacheCreationTokens: total.cacheCreationTokens - booked.cacheCreationTokens,
      cacheReadTokens: total.cacheReadTokens - booked.cacheReadTokens,
    };
    const times = [cursor?.lastLineAt, cum.lastLineAt].filter((t): t is number => t != null);
    const lastLineAt = times.length ? Math.max(...times) : null;
    const hasDelta = tokens(delta) > 0;
    if (cursor && !cursor.seeded && !hasDelta && !shrank && lastLineAt === cursor.lastLineAt) return false;
    this.deps.db.bookUsage(
      {
        engineSessionId: cursor?.engineSessionId ?? session.engineSessionId!,
        sessionId: cursor?.sessionId ?? session.id,
        projectId: cursor?.projectId ?? session.projectId,
        notBefore, booked: total, lastLineAt, seeded: false,
      },
      hasDelta ? {
        id: randomUUID(),
        sessionId: session.id,
        projectId: session.projectId,
        agentId: session.agentId ?? null,
        model: cum.model,
        ts,
        ...delta,
        costUsd: computeRunCostUsd({ ...delta, model: cum.model }),
        taskId: sampleTaskId(session),
      } : null,
    );
    // Lowering what the upgrade seeded from already double-booked rows is expected, not a shrunk file.
    if (shrank && !cursor!.seeded) {
      console.warn(`[usage] ${session.id}: transcript total shrank from ${tokens(booked)} to ${tokens(total)} tokens; nothing booked`);
    }
    return hasDelta;
  }

  /** True for a session the sampler should never sample: an Agent Run (role==='run', accounted separately
   *  via aggregateRunUsage) or one with no engine transcript yet. */
  private skip(s: Session): boolean {
    return s.role === "run" || !s.engineSessionId;
  }

  private async sample(session: Session, now: Date): Promise<void> {
    const { cursor, notBefore } = this.cursorFor(session, now);
    // The incremental reader parses only appended bytes, off the event loop.
    const cum = await this.incrementalReader.read(session.id, session.cwd, session.engineSessionId!, notBefore);
    if (cum) this.book(session, cursor, notBefore, cum, now.toISOString()); // missing/unreadable → nothing moves
  }

  /**
   * One sampler pass: for every LIVE session, read its transcript → cumulative, append the per-interval
   * DELTA (zero skipped), then prune samples past retention. Never throws for one session (the start() timer
   * also guards). `now` is injectable so a test drives the tick directly with no real wait.
   */
  tick(now: Date = new Date()): Promise<void> {
    // Serialized: mutually exclusive with any other tick and with onSessionExit (see `enqueue`/`opChain`).
    return this.enqueue(() => this.tickLocked(now));
  }

  private async tickLocked(now: Date): Promise<void> {
    this.ensureCursorsSeeded(now);
    for (const s of this.deps.db.listLiveSessions()) {
      if (this.skip(s)) continue;
      // One session's failure must never keep the sessions after it, or the pruning, from running.
      try {
        await this.sample(s, now); // await PER SESSION: no synchronous whole-fleet read burst
      } catch (e) {
        console.warn(`[usage] ${s.id}: not sampled this tick: ${(e as Error)?.message ?? e}`);
      }
    }
    // Retention (each tick — cheap; a second prune at the same cutoff is a no-op): drop samples older
    // than `retentionDays` so the append-only table stays bounded. Cursors are never aged out.
    const cutoff = new Date(now.getTime() - this.deps.retentionDays * 86_400_000).toISOString();
    try { this.deps.db.pruneUsageSamples(cutoff); } catch { /* never let prune kill the tick */ }
  }

  /**
   * Teardown sample: on a session's exit, take ONE final delta so the tail of its billed usage isn't lost
   * (the periodic tick may have missed the last segment), then free its parse cache. Skips run /
   * no-transcript sessions. Best-effort — the caller wraps it.
   */
  onSessionExit(session: Session, now: Date = new Date()): Promise<void> {
    // Serialized behind any in-flight tick (never dropped): it waits its turn on the chain, then runs.
    return this.enqueue(() => this.onSessionExitLocked(session, now));
  }

  private async onSessionExitLocked(session: Session, now: Date): Promise<void> {
    this.ensureCursorsSeeded(now);
    if (!this.skip(session)) await this.sample(session, now);
    this.incrementalReader.drop(session.id); // an exited session never ticks again — free its parse cache
  }

  /**
   * One-shot CORRECTIVE RESET (idempotent via the `usage_samples_reset_v1` app_meta marker) — the boot that
   * first deploys the restart-double-count fix. Every prior daemon restart re-emitted each still-live
   * session's whole cumulative, so the historical `session_usage_samples` is inflated (≈ N× for a session
   * that survived N restarts). It clears the samples, their cursors and the `usage_backfill_done` marker so
   * that `backfillOnce` rebuilds from the transcripts still on disk. MUST run BEFORE `backfillOnce` at boot.
   * Runs exactly once (marker checked FIRST, stamped LAST → a throw simply retries next boot; a second boot
   * is a no-op). Returns the number of inflated rows cleared.
   */
  correctiveResetOnce(now: Date = new Date()): number {
    const db = this.deps.db;
    if (db.getMeta(RESET_MARKER_KEY) !== undefined) return 0; // already corrected (one-shot)
    const cleared = db.clearUsageSamples();          // scrub the inflated derived data
    db.deleteMeta(BACKFILL_MARKER_KEY);              // let backfillOnce re-seed clean from transcripts
    this.incrementalReader.clear();                  // force a fresh full parse on the next tick
    db.setMeta(RESET_MARKER_KEY, now.toISOString()); // stamp LAST — the one-shot guarantee
    return cleared;
  }

  /**
   * One-time boot backfill (idempotent via the `usage_backfill_done` app_meta marker): so the Usage page
   * isn't empty on day one, scan transcripts STILL ON DISK for every known session and seed ONE coarse
   * historical sample per session — the whole transcript's cumulative as a single delta at the session's
   * last_activity (honest about the coarser-than-live granularity). Marker is checked FIRST and stamped
   * LAST, so a throw simply retries next boot, and the cursors keep the retry from booking twice.
   */
  backfillOnce(now: Date = new Date()): number {
    const db = this.deps.db;
    if (db.getMeta(BACKFILL_MARKER_KEY) !== undefined) return 0; // already run (one-shot)
    this.ensureCursorsSeeded(now);
    const nowIso = now.toISOString();
    let seeded = 0;
    for (const s of db.listSessionsWithEngineId()) {
      if (this.skip(s)) continue;
      const { cursor, notBefore } = this.cursorFor(s, now);
      const cum = readTranscriptUsage(s.cwd, s.engineSessionId!, notBefore);
      if (!cum) continue; // transcript already pruned from disk — nothing to seed
      if (this.book(s, cursor, notBefore, cum, s.lastActivity || nowIso)) seeded++;
    }
    db.setMeta(BACKFILL_MARKER_KEY, nowIso); // stamp LAST — the one-shot guarantee
    return seeded;
  }

  /** Boot: upgrade the cursors before sessions run (it holds the event loop once), then tick on the interval. */
  start(): void {
    try {
      this.ensureCursorsSeeded(new Date());
    } catch (e) {
      console.warn(`[usage] cursor upgrade failed, retried by the next sample: ${(e as Error)?.message ?? e}`);
    }
    this.timer = setInterval(
      () => {
        // Re-entrancy skip: if a periodic tick is still running (a tick outlasting intervalMs at fleet
        // scale), skip this fire rather than stacking overlapping ticks. The next fire catches up.
        if (this.ticking) return;
        this.ticking = true;
        this.tick()
          .catch((e) => console.warn(`[usage] tick failed: ${(e as Error)?.message ?? e}`))
          .finally(() => { this.ticking = false; });
      },
      this.deps.intervalMs,
    );
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
