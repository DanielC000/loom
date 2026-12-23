/** Why a worker that was being created must not go live. The cap-queue drain and the failed-spawn notice branch on it. */
export type SpawnHaltCause = "kill" | "pause" | "hold" | "card-gone" | "card-terminal";

export class SpawnHaltedError extends Error {
  constructor(readonly haltCause: SpawnHaltCause, message: string) {
    super(message);
    this.name = "SpawnHaltedError";
  }
}

const PAUSE_HISTORY_MAX = 100;

/** One paused recycle lineage, as plain data. */
export interface PausedLineage {
  /** Every session id the pause covers; a deleted or unlinked one stays. */
  ids: Set<string>;
  /** Oldest first; the last is the id listed for the pause. Never emptied. */
  chain: string[];
}
type PauseScope = "global" | PausedLineage;

/**
 * Orchestration safety rails (phase-2 §17a): an in-memory pause-scope registry.
 *
 * A scope is "global" or one manager's recycle lineage, named by any of its session ids. A manager's worker_spawn is
 * refused if the global scope is paused OR that manager's own scope is paused, so the human (or a
 * supervising process) can halt new work either fleet-wide ("global") or for one runaway manager.
 *
 * @decision sha:5d398a7b — in-memory is deliberate: resetting to "not paused" on daemon restart is
 * the SAFE failure, since a restart means nothing is spawning yet and there is no in-flight loop
 * left to bound.
 *
 * While a pause stands, no agent and no automatic path starts a worker process where none is running; turns for
 * running workers go on. It does not touch worker_message/report/merge or stop in-flight workers — pause = "stop
 * taking on more"; killing in-flight workers is killAllWorkers.
 *
 * @decision 4bd01bb0 — keep the pause check on the agent/automatic entry points, never inside resume().
 */
export class OrchestrationControl {
  /** Standing pauses, in the order they were made. */
  private scopes = new Set<PauseScope>();
  /** Every covered id of a standing lineage pause, so a read is one lookup. */
  private byId = new Map<string, PausedLineage>();

  /**
   * Best-effort hook fired after every pause()/resume() mutation — wired by `buildServer` (C5 of the WS
   * delta-push umbrella, 1efde4ba) to broadcast a `status` delta over `/ws/fleet`, the same shape
   * `Db.sessionChangeListener` wires session mutations to `FleetHub.markSessionDirty` for the session
   * feed. Optional so a bare `new OrchestrationControl()` (or a test double) needs no wiring, and a
   * throwing listener never breaks the pause/resume call that triggered it.
   */
  statusChangeListener?: () => void;

  /** Runs after a standing pause is lifted, on a later microtask, so it can neither throw into nor delay resume(). */
  resumeListener?: () => void;

  /**
   * The session ids of `id`'s recycle lineage, oldest first, `id` included. Read once, when that manager is paused;
   * later successors arrive through {@link recycleLinked}. Unset (no SessionService), a pause covers `id` alone.
   * @decision 4bd01bb0 — never resolve a lineage on a read, the kill path or a status broadcast.
   */
  resolveLineage?: (id: string) => string[];

  /** Clock for the pause history; a test overrides it. */
  now: () => number = Date.now;
  /** Recent pause intervals, newest last, so an expiry that happened under a lifted pause can still be told. */
  private history: { scope: PauseScope; from: number; until?: number }[] = [];

  /** Pause a scope (default the global scope). Idempotent. */
  pause(scope = "global"): void {
    if (scope === "global") {
      if (!this.scopes.has("global")) this.open("global");
    } else if (!this.byId.has(scope)) {
      const chain = this.resolveLineage?.(scope) ?? [scope];
      const lineage: PausedLineage = { ids: new Set(chain), chain: [...chain] };
      for (const id of chain) this.byId.set(id, lineage);
      this.open(lineage);
    }
    this.notifyStatusChanged();
  }

  private open(scope: PauseScope): void {
    this.scopes.add(scope);
    this.history.push({ scope, from: this.now() });
    if (this.history.length > PAUSE_HISTORY_MAX) this.history.shift();
  }

  /** Resume (un-pause) a scope (default the global scope). Idempotent. */
  resume(scope = "global"): void {
    const target = scope === "global" ? "global" : this.byId.get(scope);
    const lifted = !!target && this.scopes.delete(target);
    if (target && lifted) {
      if (target !== "global") for (const id of target.ids) this.byId.delete(id);
      for (const h of this.history) if (h.scope === target && h.until === undefined) h.until = this.now();
    }
    this.notifyStatusChanged();
    if (lifted) queueMicrotask(() => {
      try { this.resumeListener?.(); } catch (e) { console.error(`[orchestration] resume listener failed: ${(e as Error)?.message ?? String(e)}`); }
    });
  }

  /**
   * A recycle successor's row is about to be inserted: every pause (standing or past) on its predecessor covers it.
   * @decision 4bd01bb0 — called by Db before the insert, so a failure here refuses the successor.
   */
  recycleLinked(predecessorId: string, successorId: string): void {
    const lineages = new Set<PausedLineage>();
    const standing = this.byId.get(predecessorId);
    if (standing) lineages.add(standing);
    for (const h of this.history) if (h.scope !== "global" && h.scope.ids.has(predecessorId)) lineages.add(h.scope);
    for (const l of lineages) {
      l.ids.add(successorId);
      l.chain.push(successorId);
      if (this.scopes.has(l)) this.byId.set(successorId, l);
    }
  }

  /** A session was deleted or unlinked from its recycle lineage: stop naming a pause by it. It stays covered. */
  dropFromListing(sessionId: string): void {
    const lineage = this.byId.get(sessionId);
    const i = lineage ? lineage.chain.indexOf(sessionId) : -1;
    if (lineage && i >= 0 && lineage.chain.length > 1) lineage.chain.splice(i, 1);
  }

  /** Whether a global or this manager's pause covered the instant `atMs`. */
  wasPausedAt(managerId: string, atMs: number): boolean {
    return this.history.some((h) => (h.scope === "global" || h.scope.ids.has(managerId)) && h.from <= atMs && (h.until === undefined || h.until >= atMs));
  }

  /** A manager is paused if the global scope is paused or its recycle lineage's scope is paused. */
  isPaused(managerId: string): boolean {
    return this.scopes.has("global") || this.byId.has(managerId);
  }

  isGloballyPaused(): boolean {
    return this.scopes.has("global");
  }

  private kills = 0;

  /**
   * Count one kill-all. Global, like the kill itself (no kill targets one manager). Call it before the kill reads
   * the worker list, with no await between.
   * @decision 35564f3c — a resume() lifts the pause but never un-counts a kill.
   */
  recordKillAll(): void {
    this.kills++;
  }

  /** Snapshot before a create/replace path's first await; a later different value means a kill-all ran meanwhile. */
  killCount(): number {
    return this.kills;
  }

  /** The currently-paused scopes (for the /api/orchestration/status surface), each as an id the owner can act on. */
  pausedScopes(): string[] {
    return [...this.scopes].map((s) => (s === "global" ? s : s.chain[s.chain.length - 1]!));
  }

  private notifyStatusChanged(): void {
    if (this.statusChangeListener) {
      try { this.statusChangeListener(); } catch { /* listener faults never break pause/resume */ }
    }
  }
}
