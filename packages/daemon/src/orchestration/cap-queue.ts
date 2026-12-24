import { randomUUID } from "node:crypto";
import { resolveIdPrefix } from "../id-prefix.js";

/**
 * Externally-visible projection of a cap-rejected worker_spawn intent — surfaced read-only via
 * worker_list's cap-queued placeholder row (see fleetView in mcp/orchestration.ts).
 */
export interface CapQueuedSpawn {
  opId: string;
  managerSessionId: string;
  agentId: string;
  taskId: string | null;
  kickoffLabel: string;
  queuedAt: string;
  /** Present only for a REVIEW spawn (see `record()`'s `reviewSpec` param) — mutually exclusive, mirrors
   *  worker_spawn's own `reviewOfWorkerSessionId`/`reviewOfTaskId`. Surfaced so worker_list's cap-queued
   *  placeholder (and the initial cap-reject error) make a queued review's target visible. */
  reviewOfWorkerSessionId?: string;
  reviewOfTaskId?: string;
}

/** 30 min — a stale intent is reaped lazily (checked on every read/write, no separate timer), never surfaced forever. Exported for tests. */
export const CAP_QUEUE_TTL_MS = 30 * 60_000;
/** Hard bound — oldest entry evicted on overflow, so a runaway retry loop can't grow this unboundedly. Exported for tests. */
export const CAP_QUEUE_MAX = 200;

/**
 * Outcome of {@link CapQueueRegistry.cancel} (card 7878e45a) — mirrors `gate_cancel`/`gate_status`'s own
 * found/ambiguous/none shape (both built on the SAME {@link resolveIdPrefix}), plus a THIRD
 * not-cancelled reason this registry — unlike a merge/worker gate op, which always leaves a durable
 * `pending_gate_ops` tombstone behind — can SOMETIMES tell apart from a bare "never existed": whether the
 * opId popped for an auto-fire attempt (`"already-fired"`), aged out past the TTL (`"reaped"`) or was
 * dropped by a kill-all (`"killed"`), recovered from the bounded {@link CapQueueRegistry.removedReasons} record. Collapses to `"not-found"`
 * for anything genuinely unknown, or aged out of THAT bounded record too — never inventing a
 * distinction the registry can't actually make.
 */
export type CapQueueCancelResult =
  | { outcome: "cancelled" }
  | { outcome: "ambiguous"; ids: string[] }
  | { outcome: "not-cancelled"; reason: CapQueueGoneReason | "not-found" };
export type CapQueueGoneReason = "already-fired" | "reaped" | "killed";
const KICKOFF_LABEL_MAX = 120;

/**
 * INTERNAL storage shape — a {@link CapQueuedSpawn} plus the FULL, untruncated kickoff prompt needed to
 * actually re-drive the spawn (`kickoffLabel` is a 120-char DISPLAY-ONLY projection of it). Never handed
 * back from `record()`/`listByManager()` (those return the public `CapQueuedSpawn` shape, so a cap-reject
 * error or a worker_list placeholder row never balloons with the full prompt text) — only
 * {@link CapQueueRegistry.takeOldest} returns it, for the daemon's own auto-drain to replay the spawn with.
 */
interface CapQueueEntry extends CapQueuedSpawn {
  kickoffPrompt: string;
}

function toPublic(e: CapQueueEntry): CapQueuedSpawn {
  const { opId, managerSessionId, agentId, taskId, kickoffLabel, queuedAt, reviewOfWorkerSessionId, reviewOfTaskId } = e;
  return {
    opId, managerSessionId, agentId, taskId, kickoffLabel, queuedAt,
    ...(reviewOfWorkerSessionId ? { reviewOfWorkerSessionId } : {}),
    ...(reviewOfTaskId ? { reviewOfTaskId } : {}),
  };
}

/**
 * BOUNDED, daemon-local, in-memory record of worker_spawn calls REJECTED purely because
 * `maxConcurrentWorkers` was at capacity.
 *
 * @decision sha:c20b7820 — a cap-reject once recorded nothing, so re-spawning relied on memory
 * (a card sat un-dispatched ~150 turns); this registry makes the rejected intent visible
 * instead.
 *
 * AUTO-DRAIN (card 81b7e346): this registry is the QUEUE OF RECORD, but it never dispatches anything
 * itself — {@link SessionService.maybeDrainCapQueue} owns draining it (FIFO, via {@link takeOldest}) at
 * every point a worker's concurrency slot actually frees, and replays a popped entry through the SAME
 * `spawnWorker` a manual `worker_spawn` call uses (so the atomic per-taskId claim + cap-admit guarantees
 * apply to an auto-fired spawn exactly as they do to a manual one). A manager can still read this via
 * worker_list and re-drive an entry by hand if it wants to — that path is unchanged — but it no longer
 * has to: the common case (a slot frees) now dispatches on its own.
 *
 * KEYING: a tasked spawn is keyed by `taskId`, so a later successful spawn for the SAME taskId clears
 * the marker (the natural "I re-drove it" signal — see {@link CapQueueRegistry.clearForTask}). A
 * taskless spawn has no stable per-call identity to key mutual exclusion off (distinct taskless spawns
 * must never collide with each other), so it's keyed by `agentId + queuedAt` instead and reaped purely
 * by TTL/overflow, or cleared in bulk on the next successful TASKLESS spawn by that same agentId (see
 * {@link CapQueueRegistry.clearTasklessForAgent}) — mirrors spawnWorker's own tasked-vs-taskless claim-key
 * split (see sessions/service.ts's `claimKey`).
 */
export class CapQueueRegistry {
  private readonly entries = new Map<string, CapQueueEntry>();

  /** Bounded record of WHY a no-longer-live opId is gone — {@link cancel}'s only source for telling
   *  `"already-fired"`/`"reaped"` apart from a genuinely unknown opId (see {@link CapQueueCancelResult}'s
   *  own doc). Keyed by full opId, scoped by `managerSessionId` so one manager can never learn about
   *  another's removed entries. Sized to {@link CAP_QUEUE_MAX} (oldest evicted first) so it can never
   *  grow past the live registry's own bound. {@link requeueFront} deletes an entry's record back out the
   *  moment it goes back onto the queue (a transient drain failure) — it's no longer "gone" at that point. */
  private readonly removedReasons = new Map<string, { managerSessionId: string; reason: CapQueueGoneReason }>();

  /** `now` is injectable — real `Date.now` in prod, a fake clock in tests (so TTL reap is testable
   *  without a real 30-minute wait). Defaults to `Date.now`, so every existing/production construction
   *  (`new CapQueueRegistry()`) is byte-identical.
   *
   *  `onReap` (optional, card e3c6ec8a) is invoked by {@link prune} with EVERY entry it just reaped,
   *  across ALL managers, from WHICHEVER public method triggered that prune pass — `record`/
   *  `listByManager`/`takeOldest`/`takeOldestOrReaped`/`cancel` alike, not just the drain. Before this,
   *  only {@link SessionService.maybeDrainCapQueue}'s own `takeOldestOrReaped` call ever reported a TTL
   *  reap anywhere; a plain read (e.g. `worker_list`'s `listByManager`) silently dropped a stale entry
   *  with no notice at all. Omitted (the default) in a bare unit-test construction — reaping then stays
   *  silent exactly as before, so every existing test construction is unaffected. */
  constructor(private readonly now: () => number = Date.now, private readonly onReap?: (entries: CapQueuedSpawn[]) => void) {}

  /** For a popped entry a drain drops because of a kill-all. */
  markKilled(e: CapQueueEntry): void {
    this.markRemoved(e, "killed");
  }

  private markRemoved(e: CapQueueEntry, reason: CapQueueGoneReason): void {
    if (!this.removedReasons.has(e.opId) && this.removedReasons.size >= CAP_QUEUE_MAX) {
      const oldestKey = this.removedReasons.keys().next().value;
      if (oldestKey !== undefined) this.removedReasons.delete(oldestKey);
    }
    this.removedReasons.set(e.opId, { managerSessionId: e.managerSessionId, reason });
  }

  /** Returns whatever this call actually reaped (across every manager) — {@link takeOldestOrReaped} uses
   *  this to notice an entry that aged out for ITS OWN manager before ever being drained (card 5ab3c664
   *  Part 2).
   *
   *  @decision e3c6ec8a — every caller now reports what it reaped via {@link onReap}, not just the drain. */
  private prune(nowMs: number): CapQueueEntry[] {
    const reaped: CapQueueEntry[] = [];
    for (const [key, e] of this.entries) {
      if (nowMs - Date.parse(e.queuedAt) >= CAP_QUEUE_TTL_MS) {
        this.entries.delete(key);
        this.markRemoved(e, "reaped");
        reaped.push(e);
      }
    }
    if (reaped.length > 0 && this.onReap) {
      try { this.onReap(reaped.map(toPublic)); } catch { /* best-effort — never let a notifier failure break the caller's own read/write */ }
    }
    return reaped;
  }

  /**
   * Record a cap-rejected spawn intent. Returns the PUBLIC projection (opId + kickoffLabel + queuedAt —
   * never the full kickoffPrompt) so the caller can echo it back on the enriched cap-reject error.
   *
   * `reviewSpec` (optional, mutually exclusive `reviewOfWorkerSessionId`/`reviewOfTaskId`) carries a REVIEW
   * spawn's target forward into the entry so {@link SessionService.maybeDrainCapQueue}'s later replay can
   * pass it back to `spawnWorker` — WITHOUT this, the replay silently degraded into a plain HEAD-forked
   * spawn (no reviewed branch, no `reviewOf` on the result), the exact silent-contract-violation worker_spawn's
   * own tool description promises never happens ("A bad/unresolvable reviewOf* id is a hard {error} — it
   * never silently falls back to a HEAD-forked spawn") — card daf7dfa1.
   */
  record(
    managerSessionId: string, agentId: string, taskId: string | null, kickoffPrompt: string,
    reviewSpec?: { reviewOfWorkerSessionId?: string; reviewOfTaskId?: string },
  ): CapQueuedSpawn {
    const nowMs = this.now();
    this.prune(nowMs);
    if (this.entries.size >= CAP_QUEUE_MAX) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    const queuedAt = new Date(nowMs).toISOString();
    const key = taskId ?? `taskless:${agentId}:${queuedAt}:${randomUUID()}`;
    const entry: CapQueueEntry = {
      opId: randomUUID(),
      managerSessionId,
      agentId,
      taskId,
      kickoffLabel: kickoffPrompt.length > KICKOFF_LABEL_MAX ? `${kickoffPrompt.slice(0, KICKOFF_LABEL_MAX)}…` : kickoffPrompt,
      kickoffPrompt,
      queuedAt,
      ...(reviewSpec?.reviewOfWorkerSessionId ? { reviewOfWorkerSessionId: reviewSpec.reviewOfWorkerSessionId } : {}),
      ...(reviewSpec?.reviewOfTaskId ? { reviewOfTaskId: reviewSpec.reviewOfTaskId } : {}),
    };
    this.entries.set(key, entry);
    return toPublic(entry);
  }

  /** Remove and return EVERY manager's entries, for a kill-all. No prune and no reap callback: it cannot fail. */
  takeAll(): CapQueueEntry[] {
    const all = [...this.entries.values()];
    this.entries.clear();
    for (const e of all) this.markRemoved(e, "killed");
    return all;
  }

  /** The managers that have something queued. */
  managerIds(): string[] {
    return [...new Set([...this.entries.values()].map((e) => e.managerSessionId))];
  }

  /** Clear a tasked marker once a spawn actually succeeds for the same taskId — the natural "I re-drove
   *  it" signal. No-op if nothing was ever queued for it (the common case — most spawns never hit the cap). */
  clearForTask(taskId: string): void {
    this.entries.delete(taskId);
  }

  /**
   * Clear the taskless marker for one agentId on this manager that corresponds to the SAME review
   * target as the spawn that just succeeded — a taskless entry has no single stable key to delete
   * directly (see class doc), so this matches on `agentId` PLUS the review identity instead of `agentId`
   * alone.
   *
   * @decision beb6f2b5 — matching on `agentId` alone used to bulk-clear every sibling taskless entry for
   * that agent, silently dropping one queued for a different review target with no notice at all.
   *
   * @decision e3c6ec8a — two PLAIN taskless entries for the same agent are still indistinguishable here,
   * so clear only the OLDEST match, never every match — prefer {@link clearByOpId} when the caller
   * already holds the popped entry's own opId.
   */
  clearTasklessForAgent(
    managerSessionId: string, agentId: string,
    reviewOf?: { reviewOfWorkerSessionId?: string; reviewOfTaskId?: string },
  ): void {
    const reviewOfWorkerSessionId = reviewOf?.reviewOfWorkerSessionId;
    const reviewOfTaskId = reviewOf?.reviewOfTaskId;
    for (const [key, e] of this.entries) {
      if (
        e.taskId === null && e.managerSessionId === managerSessionId && e.agentId === agentId
        && e.reviewOfWorkerSessionId === reviewOfWorkerSessionId && e.reviewOfTaskId === reviewOfTaskId
      ) {
        this.entries.delete(key);
        return; // OLDEST match only (Map iteration preserves insertion order) — never bulk-clear siblings
      }
    }
  }

  /**
   * Clear ONE entry by its EXACT opId, scoped to `managerSessionId` — for a caller that already holds the
   * popped entry's own opId (e.g. {@link SessionService.maybeDrainCapQueue}'s replay) and so has no need
   * of {@link clearTasklessForAgent}'s heuristic agent+review match, which can still collide between two
   * sibling entries that are BOTH plain (no review target) for the same agent.
   *
   * @decision e3c6ec8a — no-op if the opId is already gone (the common case: a drained entry is already
   * removed by `takeOldest`/`takeOldestOrReaped` before this ever runs) — never throws.
   */
  clearByOpId(managerSessionId: string, opId: string): void {
    for (const [key, e] of this.entries) {
      if (e.opId === opId && e.managerSessionId === managerSessionId) {
        this.entries.delete(key);
        return;
      }
    }
  }

  /** Read-only listing of every still-live cap-queued entry for one manager — for worker_list's
   *  cap-queued placeholder rows. Never consumes, never leaks the full kickoffPrompt (public projection only). */
  listByManager(managerSessionId: string): CapQueuedSpawn[] {
    this.prune(this.now());
    return [...this.entries.values()].filter((e) => e.managerSessionId === managerSessionId).map(toPublic);
  }

  /**
   * Pop (remove + return) the OLDEST still-live queued entry for one manager, FIFO by original queue
   * position (the `entries` Map preserves insertion order; `record()` on an already-queued taskId
   * REPLACES in place without moving it, so a re-record never jumps the line). Returns the INTERNAL shape
   * (carries the full `kickoffPrompt`) — for {@link SessionService.maybeDrainCapQueue}'s own replay via
   * `spawnWorker`, never surfaced on any MCP response. `undefined` when this manager has nothing queued.
   */
  takeOldest(managerSessionId: string): CapQueueEntry | undefined {
    this.prune(this.now());
    for (const [key, e] of this.entries) {
      if (e.managerSessionId === managerSessionId) {
        this.entries.delete(key);
        this.markRemoved(e, "already-fired");
        return e;
      }
    }
    return undefined;
  }

  /**
   * Same as {@link takeOldest}, plus `reapedForManager` — any entries belonging to THIS manager that this
   * call's own TTL prune just removed (card 5ab3c664 Part 2), scoped for a caller that only cares about
   * its own manager (e.g. a diagnostic/test read). The actual manager NOTIFICATION for a reap — for THIS
   * manager and any other — now happens inside {@link prune} itself via {@link onReap} (card e3c6ec8a), so
   * `reapedForManager` is no longer the only path a reap's existence reaches a caller through; it is kept
   * here for callers that want the reaped rows directly, not just a side-effect notification.
   */
  takeOldestOrReaped(managerSessionId: string): { entry: CapQueueEntry | undefined; reapedForManager: CapQueueEntry[] } {
    const reapedForManager = this.prune(this.now()).filter((e) => e.managerSessionId === managerSessionId);
    for (const [key, e] of this.entries) {
      if (e.managerSessionId === managerSessionId) {
        this.entries.delete(key);
        this.markRemoved(e, "already-fired");
        return { entry: e, reapedForManager };
      }
    }
    return { entry: undefined, reapedForManager };
  }

  /**
   * Re-insert a previously-`takeOldest`'d entry at the FRONT of the queue (oldest position) — for a drain
   * attempt that hit a TRANSIENT condition (the manager is usage-limited) rather than a genuine failure of
   * this entry, so it must not lose its place or be dropped. Rebuilds the Map with `entry` first, then the
   * rest in their existing order (O(queue size), bounded by CAP_QUEUE_MAX) — Map has no cheaper
   * "reinsert at front" primitive. Keyed the same way `record()` would key it.
   */
  requeueFront(entry: CapQueueEntry): void {
    // It's back on the queue — no longer "gone", so undo the `takeOldest`/`takeOldestOrReaped` marking
    // above, or a cancel() against its opId right after would wrongly report "already-fired".
    this.removedReasons.delete(entry.opId);
    const key = entry.taskId ?? `taskless:${entry.agentId}:${entry.queuedAt}:${randomUUID()}`;
    const rest = [...this.entries];
    this.entries.clear();
    this.entries.set(key, entry);
    for (const [k, e] of rest) this.entries.set(k, e);
  }

  /**
   * Re-key every entry belonging to `oldManagerId` onto `newManagerId`, IN PLACE (mutates `managerSessionId`
   * on each qualifying entry; the Map's own key is never `managerSessionId`-derived for a tasked entry and
   * carries no FIFO-position meaning worth touching for a taskless one either, so insertion order/FIFO is
   * untouched). Card daf7dfa1: a manager recycle (`recycleManager`) reparents live workers/wakes/questions
   * onto its successor but — before this — NEVER reparented this registry, so a cap-queued entry recorded
   * under the predecessor was silently ORPHANED: no future retirement is ever attributed to the (now-dead)
   * predecessor id again (every live worker was just reparented to the successor, so ITS future onExit calls
   * `maybeDrainCapQueue(successorId)`), so the entry can never drain — it just sits until its 30-min TTL
   * reaps it, and even that reap's notification is sent to a session that no longer exists. Returns the
   * count reparented, for the caller's own event/audit trail.
   */
  reparent(oldManagerId: string, newManagerId: string): number {
    let count = 0;
    for (const e of this.entries.values()) {
      if (e.managerSessionId === oldManagerId) { e.managerSessionId = newManagerId; count++; }
    }
    // The successor asks about the same opIds: move why they are gone too.
    for (const r of this.removedReasons.values()) if (r.managerSessionId === oldManagerId) r.managerSessionId = newManagerId;
    return count;
  }

  /**
   * Cancel one queued entry, scoped to the calling manager (never lets a manager cancel — or learn
   * anything about — another manager's queued spawn or removed-entry history). `opId` accepts the FULL id
   * OR an unambiguous id-PREFIX among THIS manager's own still-LIVE entries — mirrors `gate_cancel`/
   * `gate_status`'s shared {@link resolveIdPrefix} (card 7878e45a: before this, only an exact full id ever
   * matched here, so the short 8-char id Loom displays everywhere else — `gate_status`, `gate_cancel`,
   * `tasks_get`, `worker_spawn`'s own `taskId` — silently fell through to a false "already gone" read on
   * this ONE tool). A live match is cancelled outright, no `removedReasons` bookkeeping needed (it was
   * never "gone"). Otherwise, since a gone entry has nothing left to prefix-resolve against, this falls
   * back to an EXACT-opId lookup in the bounded {@link removedReasons} record for why — `"already-fired"`
   * or `"reaped"` — collapsing to `"not-found"` for a wrong owner, a genuinely unknown opId, or one aged
   * out of that bounded record too.
   */
  cancel(managerSessionId: string, opId: string): CapQueueCancelResult {
    this.prune(this.now());
    const candidates = [...this.entries.entries()]
      .filter(([, e]) => e.managerSessionId === managerSessionId)
      .map(([key, e]) => ({ id: e.opId, key }));
    const r = resolveIdPrefix(candidates, opId);
    if (r.kind === "found") {
      this.entries.delete(r.record.key);
      return { outcome: "cancelled" };
    }
    if (r.kind === "ambiguous") return { outcome: "ambiguous", ids: r.ids };
    const removed = this.removedReasons.get(opId);
    if (removed && removed.managerSessionId === managerSessionId) return { outcome: "not-cancelled", reason: removed.reason };
    return { outcome: "not-cancelled", reason: "not-found" };
  }
}

/**
 * Thrown by spawnWorker when a spawn is rejected purely because the concurrency cap is at capacity.
 * Carries the recorded {@link CapQueuedSpawn} so the MCP surface can enrich the bare `{error}` shape
 * ADDITIVELY — `capQueued: {opId, taskId, queuedAt}` — telling the caller the intent was recorded and
 * is visible in worker_list, not lost. `.message` stays the EXACT pre-existing string
 * (`concurrency cap reached (${cap})`), so anything that only reads `.message` (e.g. the existing
 * "concurrency cap reached" assertions in worker-spawn-taskless.mjs / worker-spawn-cap-toctou-race.mjs)
 * is unaffected.
 *
 * `capQueued` is OPTIONAL: {@link SessionService.maybeDrainCapQueue}'s own internal re-call of spawnWorker
 * (via `internal.skipCapQueueRecord`) hits this SAME cap-reject branch when it races a slot back to full,
 * but must NOT have spawnWorker `record()` a brand-new entry for it — the drain already holds the ORIGINAL
 * popped entry and re-queues THAT at the front (preserving its opId/FIFO position — see
 * {@link CapQueueRegistry.requeueFront}) rather than letting record() mint a new opId at the BACK of the
 * queue, which would demote it behind younger entries and silently invalidate any `worker_stop({opId})`
 * a caller already holds for it. `capQueued` is `undefined` in exactly that internal-recall case; every
 * MANUAL worker_spawn cap-reject (the only case that reaches the MCP surface) still always carries it.
 */
export class CapQueueRejectedError extends Error {
  readonly capQueued: CapQueuedSpawn | undefined;
  constructor(cap: number, capQueued?: CapQueuedSpawn, note = "") {
    super(`concurrency cap reached (${cap})${note}`);
    this.name = "CapQueueRejectedError";
    this.capQueued = capQueued;
  }
}
