// A manager recycle whose wakes handoff fails, PLANTED through a BEFORE UPDATE trigger on the wakes table written by a second writer under the live daemon (a product route to a failing handoff does not exist).
import { waitFor } from "./client.mjs";
import { editLive, openRead } from "./legacy-db.mjs";
import { nextOf } from "./never-started.mjs";

const TRIGGER = "judge_wakes_halt";
export const FAILED = "[loom:recycle-ownership-transfer-failed]";
export const BLOCKED = "[loom:recycle-blocked]";
export const softWait = (fn, opts) => waitFor(fn, opts).catch(() => undefined);
export const wakesOf = async (c, id) => ((await c.api.get(`/api/sessions/${id}/wakes`)).json ?? []).map((w) => ({ id: w.id, note: w.note }));
export const triggerCount = (c) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(TRIGGER).n; } finally { db.close(); } };
export const plant = (c) => editLive(c, (db) => db.exec(`CREATE TRIGGER ${TRIGGER} BEFORE UPDATE ON wakes BEGIN SELECT RAISE(ABORT, 'planted: a wake cannot change owner'); END`));
export const unplant = (c) => editLive(c, (db) => db.exec(`DROP TRIGGER ${TRIGGER}`));
export const nudged = (c, id, prefix) => softWait(() => c.promptsOf(id).find((p) => p.startsWith(prefix)), { what: `a ${prefix} prompt reaching ${id.slice(0, 8)}`, timeoutMs: 30000 });

/** A manager holding one wake (and one live worker when `withWorker`), recycled under the planted trigger: the recycle halts and the successor exists. `beforeRecycle` runs after the plant, just before the recycle. */
export async function halted(c, note, { withWorker = false, beforeRecycle } = {}) {
  const a = await c.manager();
  const tasks = c.mcp(a.sess, "loom-tasks");
  await tasks.init();
  c.check("(setup) the manager's wake is scheduled", !(await tasks.call("wake_me", { minutes: 600, note })).isError);
  const wake = (await wakesOf(c, a.sess.id)).find((w) => w.note === note);
  c.check("(setup) the wake is listed under the manager", !!wake, JSON.stringify(await wakesOf(c, a.sess.id)));
  const w = withWorker ? await c.worker(a) : null;
  plant(c);
  c.eq("(setup) the trigger is planted", triggerCount(c), 1);
  if (beforeRecycle) await beforeRecycle();
  const result = (await a.orch.call("recycle_me", { continuationPrompt: "successor: halted handoff" })).data;
  const b = await nextOf(c, a.sess.id);
  return { a, b, wake, result, w };
}

/** The refusal a halted successor gets while its predecessor is live, in full. */
export const liveRefusal = (aId) => `cannot recycle: your own immediate predecessor ${aId.slice(0, 8)}'s ownership-transfer handoff to you is still unresolved (halted) — ask it to call recycle_reattempt (it received halted:true from its own recycle_me and is expected to retry once the failing step is fixed), or escalate to a human/Platform Lead to ask them to do so on its behalf. You have NOT been recycled and remain fully live.`;

/** The refusal a halted successor gets while its predecessor is dead and the forward settle still fails on the wakes step, in full. */
export const forwardRefusal = (aId) => `cannot recycle: your own immediate predecessor ${aId.slice(0, 8)} is NOT live, and its ownership-transfer handoff to you is STILL unresolved after an attempted forward settle (failed step(s): wakes) — recycle_reattempt requires a LIVE predecessor, so recycle_reattempt cannot fix this on its own right now. A human must RESUME your predecessor first (e.g. the Sessions UI, or POST /api/sessions/${aId}/resume — no override flag needed, this exact pairing is already sanctioned to coexist), after which it can call recycle_reattempt. A [loom:orphaned-fleet] banner has been raised on your predecessor for visibility. You have NOT been recycled and remain fully live.`;

/** The banner stamped on a dead predecessor whose successor tried to recycle further. */
export const orphanBanner = (aId, bId) => `[loom:orphaned-fleet] Your successor ${bId.slice(0, 8)} tried to recycle itself further, but your own ownership-transfer handoff to it is still unresolved (halted) and could not be settled forward automatically — and this predecessor is NOT live to resolve it (recycle_reattempt requires a live session). A human must RESUME this session (e.g. the Sessions UI, or POST /api/sessions/${aId}/resume — no override flag needed, this exact pairing is already sanctioned to coexist) so it can call recycle_reattempt; once resolved, ${bId.slice(0, 8)} can recycle again.`;

const ONCE_TRIGGER = "judge_wakes_once";
/** Makes exactly the first ownership move of any wake fail (the failing statement's own insert into the counter table survives RAISE(FAIL)), so a retry of that step succeeds. */
export const plantOnce = (c) => editLive(c, (db) => db.exec(`CREATE TABLE judge_once (n INTEGER); CREATE TRIGGER ${ONCE_TRIGGER} BEFORE UPDATE ON wakes WHEN (SELECT COUNT(*) FROM judge_once) = 0 BEGIN INSERT INTO judge_once VALUES (1); SELECT RAISE(FAIL, 'planted: one transient wake failure'); END`));
export const onceFired = (c) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT COUNT(*) AS n FROM judge_once").get().n; } finally { db.close(); } };

/** The id a predecessor's settle-in-flight marker names, or null once it is cleared. */
export const settleMarker = (c, id) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT recycle_settle_pending_for AS f FROM sessions WHERE id = ?").get(id)?.f ?? null; } finally { db.close(); } };
