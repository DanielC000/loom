/** Why a worker that was being created must not go live. The cap-queue drain and the failed-spawn notice branch on it. */
export type SpawnHaltCause = "kill" | "pause" | "hold" | "card-gone" | "card-terminal";

export class SpawnHaltedError extends Error {
  constructor(readonly haltCause: SpawnHaltCause, message: string) {
    super(message);
    this.name = "SpawnHaltedError";
  }
}

/**
 * Orchestration safety rails (phase-2 §17a): an in-memory pause-scope registry.
 *
 * A "scope" is either the string "global" or a manager session id. A manager's worker_spawn is
 * refused if the global scope is paused OR that manager's own scope is paused, so the human (or a
 * supervising process) can halt new work either fleet-wide ("global") or for one runaway manager.
 *
 * @decision sha:5d398a7b — in-memory is deliberate: resetting to "not paused" on daemon restart is
 * the SAFE failure, since a restart means nothing is spawning yet and there is no in-flight loop
 * left to bound.
 *
 * This gates NEW work only (worker_spawn). It does not touch worker_message/report/merge or stop
 * in-flight workers — pause = "stop taking on more"; killing in-flight workers is killAllWorkers.
 */
export class OrchestrationControl {
  private paused = new Set<string>();

  /**
   * Best-effort hook fired after every pause()/resume() mutation — wired by `buildServer` (C5 of the WS
   * delta-push umbrella, 1efde4ba) to broadcast a `status` delta over `/ws/fleet`, the same shape
   * `Db.sessionChangeListener` wires session mutations to `FleetHub.markSessionDirty` for the session
   * feed. Optional so a bare `new OrchestrationControl()` (or a test double) needs no wiring, and a
   * throwing listener never breaks the pause/resume call that triggered it.
   */
  statusChangeListener?: () => void;

  /** Pause a scope (default the global scope). Idempotent. */
  pause(scope = "global"): void {
    this.paused.add(scope);
    this.notifyStatusChanged();
  }

  /** Resume (un-pause) a scope (default the global scope). Idempotent. */
  resume(scope = "global"): void {
    this.paused.delete(scope);
    this.notifyStatusChanged();
  }

  /** A manager is paused if the global scope is paused or its own scope is paused. */
  isPaused(managerId: string): boolean {
    return this.paused.has("global") || this.paused.has(managerId);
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

  /** The currently-paused scopes (for the /api/orchestration/status surface). */
  pausedScopes(): string[] {
    return [...this.paused];
  }

  private notifyStatusChanged(): void {
    if (this.statusChangeListener) {
      try { this.statusChangeListener(); } catch { /* listener faults never break pause/resume */ }
    }
  }
}
