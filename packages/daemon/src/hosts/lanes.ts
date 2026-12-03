/**
 * Per-host lane admission (card 0e742b2a). A deliberately SMALL semaphore, not a second `GateSemaphore` instance:
 * `GateSemaphore` is built around worktree / repo / project descriptors and the local `maxConcurrentGates` budget,
 * and remote work must neither consume nor hide behind that budget. One lane set per host id, cap = the host's
 * declared lanes, read fresh on every call (a human edit applies to the next run). FIFO within a host. A queued
 * entry is cancellable before it ever starts; a running entry is asked to stop through its AbortSignal.
 * Two tiers: a queued `priority:"high"` op (a merge extra-leg) is admitted ahead of queued normal ops (named jobs, offloaded
 * self-checks), mirroring the gate semaphore's merge-before-worker tiering; an op already holding a lane is never preempted.
 *
 * Process-local only; the REMOTE flock lane lock (runner-script.ts) is what stops a second client — or a human
 * running the same box by hand — from oversubscribing the machine.
 */

export interface HostLaneEntry {
  opId: string;
  hostId: string;
  projectId: string;
  sessionId: string | null;
  /** What kind of op holds the lane; `cancelSession` selects on it so it never touches a merge extra-leg. */
  tag: "self-check" | null;
  phase: "queued" | "running";
  enqueuedAt: number;
  startedAt: number | null;
}

interface Waiter { entry: HostLaneEntry; high: boolean; grant: (c: AbortController) => void; cancel: (detail: string) => void }

export class HostLaneCancelledError extends Error {
  constructor(public readonly detail: string) { super(`host run cancelled before it started: ${detail}`); this.name = "HostLaneCancelledError"; }
}

export class HostLanes {
  private readonly active = new Map<string, Map<string, { entry: HostLaneEntry; controller: AbortController }>>();
  private readonly queues = new Map<string, Waiter[]>();
  private readonly caps = new Map<string, number>();

  private activeFor(hostId: string): Map<string, { entry: HostLaneEntry; controller: AbortController }> {
    let m = this.active.get(hostId);
    if (!m) { m = new Map(); this.active.set(hostId, m); }
    return m;
  }

  async runExclusive<T>(
    desc: { hostId: string; cap: number; opId: string; projectId: string; sessionId?: string | null; priority?: "high" | "normal"; tag?: "self-check" },
    fn: (startedAt: number, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.caps.set(desc.hostId, Math.max(1, desc.cap));
    const entry: HostLaneEntry = {
      opId: desc.opId, hostId: desc.hostId, projectId: desc.projectId, sessionId: desc.sessionId ?? null, tag: desc.tag ?? null,
      phase: "queued", enqueuedAt: Date.now(), startedAt: null,
    };
    const act = this.activeFor(desc.hostId);
    let controller: AbortController;
    if (act.size >= (this.caps.get(desc.hostId) ?? 1) || (this.queues.get(desc.hostId)?.length ?? 0) > 0) {
      // The slot is RESERVED for us by grantNext (synchronously, before this promise resolves), so a fresh
      // caller arriving in between can never over-admit.
      controller = await new Promise<AbortController>((resolve, reject) => {
        const q = this.queues.get(desc.hostId) ?? [];
        this.queues.set(desc.hostId, q);
        const high = desc.priority === "high";
        const w: Waiter = { entry, high, grant: resolve, cancel: (d) => reject(new HostLaneCancelledError(d)) };
        // "high" (a merge extra-leg) goes ahead of every queued "normal" (worker job / offload self-check), FIFO within a tier.
        // Never preempts a running op: only queue order changes.
        if (high) { const at = q.findIndex((x) => !x.high); if (at < 0) q.push(w); else q.splice(at, 0, w); } else q.push(w);
      });
    } else {
      controller = new AbortController();
      act.set(desc.opId, { entry, controller });
    }
    entry.phase = "running";
    entry.startedAt = Date.now();
    try {
      return await fn(entry.startedAt, controller.signal);
    } finally {
      act.delete(desc.opId);
      this.grantNext(desc.hostId);
    }
  }

  private grantNext(hostId: string): void {
    const q = this.queues.get(hostId);
    const act = this.activeFor(hostId);
    const cap = this.caps.get(hostId) ?? 1;
    while (q && q.length > 0 && act.size < cap) {
      const w = q.shift()!;
      const controller = new AbortController();
      act.set(w.entry.opId, { entry: w.entry, controller });
      w.grant(controller);
    }
  }

  /** Cancel one op by id: a queued one is withdrawn (its runExclusive rejects), a running one is aborted. */
  cancel(opId: string, detail: string): "queued" | "running" | null {
    for (const [hostId, q] of this.queues) {
      const i = q.findIndex((w) => w.entry.opId === opId);
      if (i >= 0) { const [w] = q.splice(i, 1); w!.cancel(detail); this.queues.set(hostId, q); return "queued"; }
    }
    for (const act of this.active.values()) {
      const a = act.get(opId);
      if (a) { a.controller.abort(detail); return "running"; }
    }
    return null;
  }

  /** True while `sessionId` has a queued or running op carrying `tag` (the same maps `cancelSession` walks). */
  hasSession(sessionId: string, tag: "self-check"): boolean {
    for (const q of this.queues.values()) if (q.some((w) => w.entry.sessionId === sessionId && w.entry.tag === tag)) return true;
    for (const act of this.active.values()) for (const a of act.values()) if (a.entry.sessionId === sessionId && a.entry.tag === tag) return true;
    return false;
  }

  /** Cancel every queued or running op of `sessionId` carrying `tag` (same per-op cancel as `cancel`). Returns how many were cancelled. */
  cancelSession(sessionId: string, tag: "self-check", detail: string): number {
    const ids: string[] = [];
    for (const q of this.queues.values()) for (const w of q) if (w.entry.sessionId === sessionId && w.entry.tag === tag) ids.push(w.entry.opId);
    for (const act of this.active.values()) for (const a of act.values()) if (a.entry.sessionId === sessionId && a.entry.tag === tag) ids.push(a.entry.opId);
    let n = 0;
    for (const id of ids) if (this.cancel(id, detail) !== null) n++;
    return n;
  }

  /** Withdraw a op ONLY while it still waits for a lane (never aborts a running one). True when it was withdrawn. */
  cancelIfQueued(opId: string, detail: string): boolean {
    for (const [hostId, q] of this.queues) {
      const i = q.findIndex((w) => w.entry.opId === opId);
      if (i >= 0) { const [w] = q.splice(i, 1); w!.cancel(detail); this.queues.set(hostId, q); return true; }
    }
    return false;
  }

  /** Resolve an op by full id or unambiguous prefix (queued or running). */
  find(opIdPrefix: string): { kind: "found"; entry: HostLaneEntry } | { kind: "ambiguous"; ids: string[] } | { kind: "none" } {
    const all: HostLaneEntry[] = [];
    for (const a of this.active.values()) for (const x of a.values()) all.push(x.entry);
    for (const q of this.queues.values()) for (const w of q) all.push(w.entry);
    const hits = all.filter((e) => e.opId === opIdPrefix || (opIdPrefix.length >= 8 && e.opId.startsWith(opIdPrefix)));
    if (hits.length === 1) return { kind: "found", entry: hits[0]! };
    return hits.length > 1 ? { kind: "ambiguous", ids: hits.map((h) => h.opId) } : { kind: "none" };
  }

  /** Additive gate_queue view: per-host occupancy next to the local lanes. */
  snapshot(): Array<{ hostId: string; cap: number; active: number; queued: number; entries: HostLaneEntry[] }> {
    const ids = new Set<string>([...this.active.keys(), ...this.queues.keys(), ...this.caps.keys()]);
    return [...ids].map((hostId) => {
      const act = [...this.activeFor(hostId).values()].map((a) => ({ ...a.entry }));
      const q = (this.queues.get(hostId) ?? []).map((w) => ({ ...w.entry }));
      return { hostId, cap: this.caps.get(hostId) ?? 1, active: act.length, queued: q.length, entries: [...act, ...q] };
    }).filter((h) => h.active > 0 || h.queued > 0);
  }
}
