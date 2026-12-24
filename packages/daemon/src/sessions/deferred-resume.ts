/**
 * Sessions a boot wanted to resume and could not, because the transcript folder gave no answer. Stored, so a later
 * boot still knows them: nothing else would, since they were not live when it started.
 *
 * @decision 20ddf9da — an entry leaves only when its session is resumed or deliberately ended, never because a look
 * failed. While it is listed it keeps its worktree, its task and its queued messages.
 */
import type { SessionRole } from "@loom/shared";
import type { Db } from "../db.js";

const META_KEY = "deferred_resumes";

export interface DeferredPending { text: string; giveUpHeldUntil?: number; mintedAtWallClock?: number; logicalId?: string }

export interface DeferredResume {
  sessionId: string;
  role: SessionRole | null;
  parentSessionId: string | null;
  /** Which boot path wanted it back, for the wording of the continuation note. */
  origin: "restart" | "crash";
  /** This session asked for the restart. */
  requester?: boolean;
  /** Its unfinished input from the restart intent, which this entry now carries instead. */
  pending: DeferredPending[];
  since: string;
  /** The first prompt that never landed, bare, once a redirect has framed it: the next redirect frames this again. */
  firstPrompt?: { text: string; logicalId: string };
}

const carriedKey = (sessionId: string, p: DeferredPending): string => `${sessionId}\n${JSON.stringify(p)}`;

export class DeferredResumes {
  /**
   * @decision 20ddf9da — `handed` counts input handed over but still in the stored list, so that a failed list write
   * cannot hand it over again. Keep it a COUNT and drop it once the shortened list is written: equal texts are real.
   */
  constructor(private readonly db: Db, private readonly handed: Map<string, number> = new Map()) {}

  handedOver(sessionId: string, items: DeferredPending[]): void {
    for (const p of items) {
      const key = carriedKey(sessionId, p);
      this.handed.set(key, (this.handed.get(key) ?? 0) + 1);
    }
  }

  /** `entries` come from `list()`, so writing them stores the shortened inputs; a `removed` session's count stays for a rollback. */
  private write(entries: DeferredResume[], removed?: string): void {
    this.db.setMeta(META_KEY, JSON.stringify(entries));
    for (const key of [...this.handed.keys()]) if (!removed || !key.startsWith(`${removed}\n`)) this.handed.delete(key);
  }

  list(): DeferredResume[] {
    let raw: string | undefined;
    // A stand-in database in a test has no meta store: that reads as nothing deferred.
    try { raw = this.db.getMeta?.(META_KEY); } catch { return []; }
    if (!raw) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    const good = Array.isArray(parsed) ? parsed.filter((e): e is DeferredResume => !!e && typeof e.sessionId === "string" && Array.isArray(e.pending)) : [];
    if (!Array.isArray(parsed) || good.length !== parsed.length) this.setAside(raw, good);
    if (this.handed.size === 0) return good;
    const left = new Map(this.handed);
    return good.map((e) => ({
      ...e,
      pending: e.pending.filter((p) => {
        const key = carriedKey(e.sessionId, p);
        const skip = left.get(key) ?? 0;
        if (skip > 0) left.set(key, skip - 1);
        return skip === 0;
      }),
    }));
  }

  /** @decision 20ddf9da — a damaged list is said and kept beside the good part, never silently overwritten. */
  private setAside(raw: string, good: DeferredResume[]): void {
    const key = `${META_KEY}_damaged_${Date.now()}`;
    try {
      this.db.setMeta(key, raw);
      this.db.setMeta(META_KEY, JSON.stringify(good));
      console.warn(`[deferred-resume] the stored list of waiting sessions is damaged; the damaged text is kept under "${key}" in app_meta and ${good.length} readable entries stay listed`);
    } catch (e) {
      console.warn(`[deferred-resume] the stored list of waiting sessions is damaged and could not be set aside: ${(e as Error)?.message ?? e}`);
    }
  }

  get(sessionId: string): DeferredResume | undefined {
    return this.list().find((e) => e.sessionId === sessionId);
  }

  /** Adds the entry, or keeps the one already there (it may carry input the new one does not). */
  add(entry: DeferredResume): void {
    const all = this.list();
    if (all.some((e) => e.sessionId === entry.sessionId)) return;
    this.write([...all, entry]);
  }

  /** Narrows an entry's carried input to what is still to be stored. */
  keepOnly(sessionId: string, pending: DeferredPending[]): void {
    this.write(this.list().map((e) => (e.sessionId === sessionId ? { ...e, pending } : e)));
  }

  keepFirstPrompt(sessionId: string, firstPrompt: NonNullable<DeferredResume["firstPrompt"]>): void {
    this.write(this.list().map((e) => (e.sessionId === sessionId ? { ...e, firstPrompt } : e)));
  }

  remove(sessionId: string): DeferredResume | undefined {
    const all = this.list();
    const found = all.find((e) => e.sessionId === sessionId);
    if (!found) return undefined;
    this.write(all.filter((e) => e !== found), sessionId);
    return found;
  }
}
