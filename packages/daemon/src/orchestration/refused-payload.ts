import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import type { SessionRole } from "@loom/shared";

/**
 * Where a refusal and what it was carrying go when there is no manager to tell: an event on the refused session,
 * which the owner is alerted to the way any failed resume is. Every text in full.
 */
export function keepForOwner(db: Pick<Db, "getSession" | "appendEvent">, sessionId: string, reason: string, texts?: string[]): void {
  const s = db.getSession(sessionId);
  db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(), managerSessionId: sessionId, taskId: s?.taskId ?? null,
    kind: "fleet_resume_entry_failed",
    detail: { role: s?.role ?? null, reason, resumeFailed: true, ...(texts ? { undeliveredInput: texts, undeliveredInputChars: texts.reduce((n, t) => n + t.length, 0) } : {}) },
  });
}

/**
 * A webhook or event trigger that could not resume its stopped target: neither retries, so the payload goes to the
 * worker's manager in words, and without one to the owner's side. Never throws.
 * @decision 717ac173 — never let a refused resume be the end of the payload.
 */
export function handRefusedPayload(
  db: Pick<Db, "getSession"> & Partial<Pick<Db, "appendEvent">>,
  send: ((sessionId: string, role: SessionRole | null, text: string, taskId: string | null) => void) | undefined,
  targetSessionId: string, source: "webhook" | "event trigger", payload: string, why: string,
): void {
  try {
    const s = db.getSession(targetSessionId);
    if (!s) return;
    if (s.role !== "worker" || !s.parentSessionId || !send) {
      if (db.appendEvent) keepForOwner(db as Pick<Db, "getSession" | "appendEvent">, s.id, `a ${source} could not resume it: ${why}`, [payload]);
      return;
    }
    send(s.parentSessionId, db.getSession(s.parentSessionId)?.role ?? null,
      `[loom:wake-refused] a ${source} meant for worker ${s.id}${s.taskId ? ` (task ${s.taskId})` : ""} could not resume it: ${why}. ` +
      `It was not delivered and will not be sent again. What it carried:\n${payload}`, s.taskId ?? null);
  } catch (e) {
    console.warn(`[wake-refused] could not hand on a ${source} payload for ${targetSessionId}: ${(e as Error)?.message ?? e}`);
  }
}
