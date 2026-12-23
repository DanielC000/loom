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

/** Where the standing pauses outlive the daemon. `write(undefined)` removes the stored value. */
export interface PauseStore {
  read(): string | undefined;
  write(value: string | undefined): void;
  /** Keep a value this daemon could not read, before anything overwrites it. */
  keepUnreadable(value: string): void;
  /** True inside a transaction, where a write is not yet known to land. */
  inTransaction?(): boolean;
}

/** When a standing pause was made (null: not known) and whether it stands because the stored value was unreadable. */
interface PauseMeta {
  since: number | null;
  unreadable?: boolean;
}

/** One standing pause, for a surface that shows it. */
export interface StandingPause {
  scope: string;
  since: string | null;
  unreadable?: true;
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "");

/**
 * Orchestration safety rails (phase-2 §17a): the pause-scope registry.
 *
 * A scope is "global" or one manager's recycle lineage, named by any of its session ids. A manager's worker_spawn is
 * refused if the global scope is paused OR that manager's own scope is paused, so the human (or a
 * supervising process) can halt new work either fleet-wide ("global") or for one runaway manager.
 *
 * @decision b4256302 — a standing pause is stored and loaded before anything can start. Memory changes first; a failed
 * write never lifts the brake, and a stored value that cannot be read means PAUSED.
 *
 * While a pause stands, no agent and no automatic path starts a worker process where none is running; turns for
 * running workers go on. It does not touch worker_message/report/merge or stop in-flight workers — pause = "stop
 * taking on more"; killing in-flight workers is killAllWorkers.
 *
 * @decision 4bd01bb0 — keep the pause check on the agent/automatic entry points, never inside resume().
 */
export class OrchestrationControl {
  /** Standing pauses, in the order they were made. */
  private scopes = new Map<PauseScope, PauseMeta>();
  /** Every covered id of a standing lineage pause, so a read is one lookup. */
  private byId = new Map<string, PausedLineage>();
  private store?: PauseStore;
  private dirty = false;
  /** A write was made inside a transaction that may still roll back. */
  private unconfirmed = false;
  /** The read at boot failed: nothing is written until the stored value has been read. */
  private unread = false;
  /** Ids of manager pauses a late read brought back, not yet told to a pause or resume call. */
  private restored = new Set<string>();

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
   * The session ids of `id`'s recycle lineage, oldest first, `id` included. Read when that manager is paused and
   * when a stored pause is loaded; later successors arrive through {@link recycleLinked}. Unset (no
   * SessionService), a pause covers `id` alone.
   * @decision 4bd01bb0 — never resolve a lineage on a read, the kill path or a status broadcast.
   */
  resolveLineage?: (id: string) => string[];

  /** Clock for the pause history; a test overrides it. */
  now: () => number = Date.now;
  /** Recent pause intervals, newest last, so an expiry that happened under a lifted pause can still be told. */
  private history: { scope: PauseScope; from: number; until?: number }[] = [];

  /**
   * Read the stored pauses and keep them written from here on. Once per instance; call it before anything can start.
   * @decision b4256302 — never narrow a stored lineage by what the recycle links say now: union only.
   */
  load(store: PauseStore): void {
    if (this.store) return;
    this.store = store;
    let raw: string | undefined;
    try {
      raw = store.read();
    } catch (e) {
      // Not written back: a value that could not be read must not be replaced by a guess.
      console.error(`[orchestration] PAUSED: the stored pause could not be read (${(e as Error)?.message ?? String(e)})`);
      this.unread = true;
      // @decision b4256302 — unsaved until a write succeeds, so the owner's next Pause is written or warned about.
      this.dirty = true;
      this.open("global", { since: null, unreadable: true });
      return;
    }
    if (raw !== undefined) this.take(store, raw, false);
  }

  /**
   * After a failed read at boot, read again before the first write; throws while it still cannot be read.
   * @decision b4256302 — never overwrite a stored value that has not been read.
   */
  private readAgain(): void {
    if (!this.unread || !this.store) return;
    let raw: string | undefined;
    try { raw = this.store.read(); }
    catch (e) { throw new Error(`the stored pause still cannot be read: ${(e as Error)?.message ?? String(e)}`); }
    this.unread = false;
    // @decision b4256302 — the global pause made for the failed read keeps its mark until the owner acts on it.
    if (raw !== undefined) this.take(this.store, raw, true);
  }

  /**
   * Make a stored value stand. `late` is the read after a failed one: the global pause in memory has stood (or
   * been lifted) since boot, so the stored one only dates it and never brings it back.
   */
  private take(store: PauseStore, raw: string, late: boolean): void {
    let readable = true;
    let grew = false;
    try {
      const doc = JSON.parse(raw) as { v?: unknown; pauses?: unknown };
      if (doc?.v !== 1 || !Array.isArray(doc.pauses)) throw new Error("unknown shape");
      for (const p of doc.pauses as Record<string, unknown>[]) {
        const since = typeof p?.since === "string" && Number.isFinite(Date.parse(p.since)) ? Date.parse(p.since) : null;
        if (p?.scope === "global") {
          const meta: PauseMeta = { since, ...(p.unreadable === true ? { unreadable: true } : {}) };
          // Late, a stored mark adds nothing: what stands in memory carries it unless the owner has acted since.
          if (!late || (this.scopes.has("global") && !meta.unreadable)) this.open("global", meta);
        } else if (p?.scope === "lineage" && isStringList(p.ids) && isStringList(p.chain)) {
          const lineage: PausedLineage = { ids: new Set([...p.ids, ...p.chain]), chain: [...p.chain] };
          grew = this.unionWithLinks(lineage) || grew;
          this.cover(lineage, since);
          if (late) for (const id of lineage.ids) this.restored.add(id);
        } else {
          readable = false;
        }
      }
    } catch {
      readable = false;
    }
    if (!readable) {
      console.error("[orchestration] PAUSED: the stored pause is not readable; lifting the global pause clears it");
      try { store.keepUnreadable(raw); } catch (e) { console.error(`[orchestration] could not keep the unreadable pause value: ${(e as Error)?.message ?? String(e)}`); }
      if (!late || this.scopes.has("global")) this.open("global", { since: this.scopes.get("global")?.since ?? null, unreadable: true });
    }
    if (!late && (grew || !readable)) this.flush();
  }

  /** What a late read has to tell, worded from what stands when it is returned: this call may have lifted it. */
  private takeNotes(): string[] {
    const standing = new Set([...this.restored].map((id) => this.byId.get(id)).filter((l): l is PausedLineage => !!l));
    this.restored.clear();
    if (standing.size === 0) return [];
    const managers = [...standing].map((l) => l.chain[l.chain.length - 1]!);
    return [`The stored pause could not be read at boot and has been read now: the pause on ${managers.join(", ")} still stands.`];
  }

  /**
   * Make `next` stand, merged with every standing pause that shares a session with it; returns whether that
   * changed anything.
   * @decision b4256302 — two standing pauses never share a session: one of them could then not be lifted.
   */
  private cover(next: PausedLineage, since: number | null): boolean {
    const met = [...new Set([...next.ids].map((id) => this.byId.get(id)).filter((l): l is PausedLineage => !!l))];
    const target = met.shift();
    if (!target) {
      for (const id of next.ids) this.byId.set(id, next);
      this.open(next, { since });
      return true;
    }
    let changed = false;
    for (const other of [...met, next]) {
      if ([...other.ids].every((id) => target.ids.has(id))) continue;
      for (const id of other.ids) { target.ids.add(id); this.byId.set(id, target); }
      changed = true;
    }
    if (changed || met.length > 0) {
      // Oldest first, in `next`'s order: what only a standing chain names was cut from the links, so it is older.
      const standing = [target, ...met].flatMap((l) => l.chain).filter((id) => !next.chain.includes(id));
      target.chain = [...new Set([...standing, ...next.chain])];
      changed = true;
    }
    // The merged pause has stood since the oldest of them, `next` included.
    const known = [since, ...[target, ...met].map((l) => this.scopes.get(l)!.since)].filter((s): s is number => s !== null);
    for (const other of met) {
      this.scopes.delete(other);
      for (const h of this.history) if (h.scope === other) h.scope = target;
    }
    const oldest = known.length > 0 ? Math.min(...known) : null;
    if (oldest !== this.scopes.get(target)!.since) {
      this.scopes.set(target, { since: oldest });
      changed = true;
    }
    return changed;
  }

  /** Add every session the recycle links now join to `lineage`; a link read that fails leaves it as stored. */
  private unionWithLinks(lineage: PausedLineage): boolean {
    let grew = false;
    for (const id of [...lineage.ids]) {
      let linked: string[];
      try { linked = this.resolveLineage?.(id) ?? []; }
      catch (e) { console.error(`[orchestration] could not re-read the recycle links of paused session ${id}: ${(e as Error)?.message ?? String(e)}`); continue; }
      const at = linked.indexOf(id);
      linked.forEach((other, i) => {
        if (lineage.ids.has(other)) return;
        lineage.ids.add(other);
        if (i > at) lineage.chain.push(other);
        grew = true;
      });
    }
    return grew;
  }

  private serialize(without?: PausedLineage[]): string | undefined {
    const pauses = [...this.scopes]
      .filter(([scope]) => scope === "global" || !without?.includes(scope))
      .map(([scope, meta]) => {
        const since = meta.since === null ? null : new Date(meta.since).toISOString();
        return scope === "global"
          ? { scope: "global", since, ...(meta.unreadable ? { unreadable: true } : {}) }
          : { scope: "lineage", since, ids: [...scope.ids], chain: scope.chain };
      });
    return pauses.length > 0 ? JSON.stringify({ v: 1, pauses }) : undefined;
  }

  /** Write the standing pauses; throws on failure. Db calls it inside the transaction that must not land without it. */
  save(): void {
    try {
      this.readAgain();
      this.store?.write(this.serialize());
      this.dirty = false;
      this.unconfirmed = !!this.store?.inTransaction?.();
    } catch (e) {
      this.dirty = true;
      throw e;
    }
  }

  /** Write the standing pauses without throwing; returns what failed. Memory is already right either way. */
  flush(): string | undefined {
    try { this.save(); return undefined; }
    catch (e) {
      const why = (e as Error)?.message ?? String(e);
      console.error(`[orchestration] could not save the pause: ${why}`);
      return why;
    }
  }

  /** True while the last write failed, so what a restart would load differs from what stands now. */
  isUnsaved(): boolean {
    this.confirmWrite();
    return this.dirty;
  }

  /** A write made inside a transaction counts only once it is read back outside it. */
  private confirmWrite(): void {
    if (!this.unconfirmed || this.store?.inTransaction?.()) return;
    this.unconfirmed = false;
    try { this.dirty = this.store!.read() !== this.serialize(); }
    catch { this.dirty = true; }
  }

  /**
   * Pause a scope (default the global scope). Idempotent. Returns what the caller must be told.
   * `deferSave` is for the kill-all, which stops the workers before it writes: it calls {@link flush} itself.
   */
  pause(scope = "global", opts: { deferSave?: boolean } = {}): string[] {
    const warnings: string[] = [];
    let changed = false;
    if (scope === "global") {
      // An explicit Pause makes a pause that stands for an unreadable value into an ordinary one, dated now.
      const standing = this.scopes.get("global");
      if (!standing || standing.unreadable) { this.open("global", { since: this.now() }); changed = true; }
    } else {
      let chain: string[] | undefined;
      try { chain = this.resolveLineage?.(scope) ?? [scope]; }
      catch (e) {
        if (!this.byId.has(scope)) {
          chain = [scope];
          warnings.push(`Paused ${scope}, but its older or newer generations could not be read (${(e as Error)?.message ?? String(e)}), so they may not be covered.`);
        }
      }
      if (chain) changed = this.cover({ ids: new Set([scope, ...chain]), chain: [...chain] }, this.now());
    }
    this.confirmWrite();
    if (!opts.deferSave && (changed || this.dirty)) {
      const failed = this.flush();
      if (failed) warnings.push(`The pause stands now but could not be saved (${failed}), so a restart ${this.unread ? "may" : "would"} lift it. Pause again to retry.`);
    }
    if (!opts.deferSave) warnings.push(...this.takeNotes());
    this.notifyStatusChanged();
    return warnings;
  }

  private open(scope: PauseScope, meta: PauseMeta): void {
    const standing = this.scopes.has(scope);
    this.scopes.set(scope, meta);
    if (standing) return;
    this.history.push({ scope, from: meta.since ?? this.now() });
    if (this.history.length > PAUSE_HISTORY_MAX) {
      const closed = this.history.findIndex((h) => h.until !== undefined);
      this.history.splice(Math.max(closed, 0), 1);
    }
  }

  private close(scope: PauseScope): boolean {
    if (!this.scopes.delete(scope)) return false;
    if (scope !== "global") for (const id of scope.ids) this.byId.delete(id);
    for (const h of this.history) if (h.scope === scope && h.until === undefined) h.until = this.now();
    return true;
  }

  private notifyLifted(): void {
    queueMicrotask(() => {
      try { this.resumeListener?.(); } catch (e) { console.error(`[orchestration] resume listener failed: ${(e as Error)?.message ?? String(e)}`); }
    });
  }

  /** Resume (un-pause) a scope (default the global scope). Idempotent. Returns what the caller must be told. */
  resume(scope = "global"): string[] {
    const warnings: string[] = [];
    // Before the target is looked up, so that a pause only the stored value holds can be lifted by this call.
    try { this.readAgain(); } catch { /* still unreadable: the write below says so */ }
    this.confirmWrite();
    const target = scope === "global" ? "global" : this.byId.get(scope);
    const lifted = !!target && this.close(target);
    if (lifted || this.dirty) {
      const failed = this.flush();
      if (failed && !lifted && this.unread) warnings.push(`Nothing was lifted for ${scope}: the stored pause still cannot be read, and it may hold one.`);
      else if (failed) warnings.push(`The pause is lifted now, but that could not be saved (${failed}): it ${this.unread ? "may" : "will"} come back at the next restart unless it is lifted again.`);
    }
    if (scope === "global" && lifted && this.unread) {
      warnings.push("Manager pauses may be stored that are not in force now, and they may come back at the next restart.");
    }
    warnings.push(...this.takeNotes());
    this.notifyStatusChanged();
    if (lifted) this.notifyLifted();
    return warnings;
  }

  /**
   * A recycle successor's row is about to be inserted: every pause (standing or past) on its predecessor covers it.
   * True when a STANDING pause changed, so the caller must {@link save} in the same transaction as the row.
   * @decision 4bd01bb0 — called by Db before the insert, so a failure here refuses the successor.
   */
  recycleLinked(predecessorId: string, successorId: string): boolean {
    const lineages = new Set<PausedLineage>();
    const standing = this.byId.get(predecessorId);
    if (standing) lineages.add(standing);
    for (const h of this.history) if (h.scope !== "global" && h.scope.ids.has(predecessorId)) lineages.add(h.scope);
    let changed = false;
    for (const l of lineages) {
      l.ids.add(successorId);
      l.chain.push(successorId);
      if (this.scopes.has(l)) { this.byId.set(successorId, l); changed = true; }
    }
    return changed;
  }

  /** A session was unlinked from its recycle lineage, or its insert failed: stop naming a pause by it. It stays covered. */
  dropFromListing(sessionId: string): void {
    const lineage = this.byId.get(sessionId);
    const i = lineage ? lineage.chain.indexOf(sessionId) : -1;
    if (lineage && i >= 0 && lineage.chain.length > 1) {
      lineage.chain.splice(i, 1);
      this.flush();
    }
  }

  /**
   * Session rows are being deleted, in a transaction still open. Writes what will stand once it commits and returns
   * the step that makes memory match, to run only after the commit, so a rolled-back delete changes nothing. A pause
   * whose every covered row is gone is dropped; if `rowExists` cannot answer, it stays.
   * @decision b4256302 — drop a lineage pause only when NO covered session has a row left.
   */
  planRowsDeleted(deletedIds: string[], rowExists: (id: string) => boolean): () => void {
    try { this.readAgain(); } catch { /* still unreadable: nothing is written below */ }
    const gone: PausedLineage[] = [];
    const relisted: { lineage: PausedLineage; chain: string[] }[] = [];
    for (const lineage of new Set(deletedIds.map((id) => this.byId.get(id)).filter((l): l is PausedLineage => !!l))) {
      let survivors: string[];
      try { survivors = [...lineage.ids].filter((id) => !deletedIds.includes(id) && rowExists(id)); }
      catch (e) { console.error(`[orchestration] keeping a pause whose sessions could not be checked: ${(e as Error)?.message ?? String(e)}`); continue; }
      if (survivors.length === 0) { gone.push(lineage); continue; }
      const kept = lineage.chain.filter((id) => !deletedIds.includes(id));
      const chain = kept.length > 0 ? kept : [survivors[survivors.length - 1]!];
      if (chain.join() !== lineage.chain.join()) relisted.push({ lineage, chain });
    }
    if (gone.length === 0 && relisted.length === 0) return () => {};
    const before = relisted.map((r) => r.lineage.chain);
    for (const r of relisted) r.lineage.chain = r.chain;
    let written = !this.unread;
    try { if (written) this.store?.write(this.serialize(gone)); }
    catch (e) { written = false; console.error(`[orchestration] could not save the pause after a delete: ${(e as Error)?.message ?? String(e)}`); }
    relisted.forEach((r, i) => { r.lineage.chain = before[i]!; });
    return () => {
      for (const r of relisted) r.lineage.chain = r.chain;
      for (const lineage of gone) this.close(lineage);
      this.dirty = !written;
      this.unconfirmed = written && !!this.store?.inTransaction?.();
      this.notifyStatusChanged();
    };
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

  /**
   * The check a ticker hands to a start that awaits first: throws while the global pause stands.
   * @decision 2fb82187 — call it after the start's last await, right before the synchronous spawn.
   */
  assertStartNotPaused(): void {
    if (this.isGloballyPaused()) throw new SpawnHaltedError("pause", "orchestration is paused: this start was not made");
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
    return this.standingPauses().map((p) => p.scope);
  }

  /** The standing pauses with their age, in the order they were made; `covering` keeps those that hold that session. */
  standingPauses(covering?: string): StandingPause[] {
    return [...this.scopes].filter(([s]) => s === "global" || covering === undefined || s.ids.has(covering)).map(([s, meta]) => ({
      scope: s === "global" ? s : s.chain[s.chain.length - 1]!,
      since: meta.since === null ? null : new Date(meta.since).toISOString(),
      ...(meta.unreadable ? { unreadable: true as const } : {}),
    }));
  }

  private notifyStatusChanged(): void {
    if (this.statusChangeListener) {
      try { this.statusChangeListener(); } catch { /* listener faults never break pause/resume */ }
    }
  }
}
