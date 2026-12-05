// B1 DB round 10, a manager recycle successor retired at boot (TS test resume-refuses-retired-recycle-successor): which automatic and human doors refuse it and which do not.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { bootedWithheld, eventsOf, exited, nextOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const TICK_MS = 100000;
const dbRow = (c, id) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT recycled_from AS recycledFrom, archived_at AS archivedAt, resumability, process_state AS processState, engine_session_id AS engineSessionId FROM sessions WHERE id = ?").get(id); } finally { db.close(); } };
const stopHard = async (c, id, what) => { c.status(`(setup) ${what} is stopped`, await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200); c.check(`(setup) ${what} exits`, await exited(c, id, what)); };
const triggerOn = async (c, targetSessionId) => (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", targetSessionId })).json;
const softWait = (fn, opts) => waitFor(fn, opts).catch(() => undefined);
const softBoot = (c, id, before, opts) => c.bootAfter(id, before, opts).catch(() => undefined);
const settled = (c, id) => softWait(async () => (await c.api.get("/api/event-triggers")).json.find((t) => t.id === id)?.lastFiredAt, { what: `trigger ${id.slice(0, 8)} stamped as handled`, timeoutMs: 30000 });
const firedFor =async (c, triggerId) => (await eventsOf(c, "event_trigger_fired")).filter((e) => e.detail?.eventTriggerId === triggerId);
const NUDGE = "[loom:trigger] 1 orchestration event(s) of kind 'worker_report' matched this trigger.";
const nudged = (c, id) => softWait(() => c.promptsOf(id).find((p) => p.startsWith(NUDGE)), { what: `the matched events reaching ${id.slice(0, 8)} as a prompt`, timeoutMs: 30000 });

/** The control trigger on the ordinary archived manager is what proves the tick ran: it fired once, resumed that manager and its events reached it. */
async function controlWoke(c, controlId, m3, boots) {
  await softBoot(c, m3, boots, { timeoutMs: 40000 });
  const nudge = await nudged(c, m3);
  c.eq("(control) the tick fired the control trigger once and the ordinary archived manager was resumed by it and received its events", [(await firedFor(c, controlId)).length, c.bootCount(m3) - boots, dbRow(c, m3).archivedAt, !!nudge], [1, 1, null, true]);
}

/** M1 recycled into M2 whose engine never sent SessionStart, a restart that retires M2 and resumes M1, and an ordinary archived manager M3. */
async function retiredSuccessor(c) {
  const m3 = await c.manager();
  await stopHard(c, m3.sess.id, "the control manager");
  const m1 = await c.manager();
  const lift = withholdSessionStart(c);
  const out = (await m1.orch.call("recycle_me", { continuationPrompt: "successor: the handoff" })).data;
  c.check("(setup) the manager recycles", !out.error, JSON.stringify(out).slice(0, 300));
  const m2 = await nextOf(c, m1.sess.id);
  await bootedWithheld(c, m2.id);
  const m1Row = dbRow(c, m1.sess.id);
  const cwd = path.resolve((await rowOf(c, m2.id)).cwd);
  const dir = path.join(c.daemon.sandboxHome, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const ids = fs.readdirSync(dir).map((f) => f.replace(/\.jsonl$/, "")).filter((id) => id !== m1Row.engineSessionId);
  c.eq("(setup) the successor never captured an engine id, never reached ready, and its own engine wrote one transcript", [dbRow(c, m2.id).engineSessionId, ids.length], [null, 1]);
  lift();
  const before = c.bootCount(m1.sess.id);
  await downgradeAndBoot(c, (db) => db.prepare("UPDATE sessions SET engine_session_id = ? WHERE id = ?").run(ids[0], m2.id));
  await c.bootAfter(m1.sess.id, before, { timeoutMs: 60000 });
  await waitFor(() => dbRow(c, m2.id)?.archivedAt, { what: "the successor retired at boot", timeoutMs: 30000 });
  return { m1: m1.sess.id, m2: m2.id, m3: m3.sess.id, engineId: ids[0] };
}

async function reportFromAWorker(c) {
  const hm = await c.manager();
  const w = await c.worker(hm, { title: "feat(judge): a worker that reports" });
  const orch = await w.mcp();
  return async () => { const r = (await orch.call("worker_report", { status: "progress", summary: "a report that fires the triggers" })).data; c.check("(setup) the worker report is accepted", !r.error, JSON.stringify(r).slice(0, 200)); };
}

/** A live manager recycled into its successor: resolves to the successor's id once the predecessor has exited. */
async function recycled(c, mgr, orch, note) {
  const out = (await orch.call("recycle_me", { continuationPrompt: note })).data;
  c.check(`(setup) the manager recycles: ${note}`, !out.error, JSON.stringify(out).slice(0, 300));
  const next = await nextOf(c, mgr);
  c.check(`(setup) the predecessor exits once ${note} took over`, await exited(c, mgr, "the predecessor exiting"));
  return next.id;
}

const retiredChecks =(c, s, label) => {
  const row = dbRow(c, s.m2);
  c.eq(`${label} the successor is unlinked, dead and archived with its engine id and transcript intact`, [row.recycledFrom, row.resumability, !!row.archivedAt, row.engineSessionId], [null, "dead", true, s.engineId]);
};

export default [
  own("db-resume-a-wake-aimed-at-a-retired-recycle-successor-is-redirected-to-its-live-predecessor-and-an-ordinary-archived-manager-is-resumed", "a manager recycle successor that never started and was retired at boot is not resumed by an event trigger wake while its predecessor is live: the wake is redirected to the predecessor, filed under it, and the trigger is re-pointed there, while an ordinary archived manager is resumed by the same door", ["POST /api/event-triggers", "GET /api/event-triggers", "GET /api/orchestration/events"], async (c) => {
    const s = await retiredSuccessor(c);
    retiredChecks(c, s, "(setup)");
    const marker = (await eventsOf(c, "recycle_successor_retired")).filter((e) => e.workerSessionId === s.m2);
    c.eq("the retirement is on record for the successor under its predecessor", [marker.length, marker[0]?.managerSessionId, marker[0]?.detail?.predecessorId], [1, s.m1, s.m1]);
    c.eq("(setup) the predecessor was resumed and the ordinary control stayed archived", [dbRow(c, s.m1).processState, !!dbRow(c, s.m3).archivedAt], ["live", true]);
    const report = await reportFromAWorker(c);

    const toRetired = await triggerOn(c, s.m2);
    const toControl = await triggerOn(c, s.m3);
    const m3Boots = c.bootCount(s.m3);
    await report();
    const redirect = await softWait(async () => (await eventsOf(c, "wake_target_redirected")).find((e) => e.detail?.originalTargetId === s.m2), { what: "the wake redirect", timeoutMs: TICK_MS });
    c.eq("with its predecessor live the wake is redirected there and filed under the predecessor", [redirect?.managerSessionId, redirect?.detail?.source], [s.m1, "event-trigger"]);
    await softWait(async () => (await firedFor(c, toRetired.id)).length === 1 && (await firedFor(c, toControl.id)).length === 1, { what: "both triggers fired", timeoutMs: 30000 });
    c.eq("the redirected trigger fired into the predecessor and is now pointed at it", [(await firedFor(c, toRetired.id))[0]?.managerSessionId, (await c.api.get("/api/event-triggers")).json.find((t) => t.id === toRetired.id)?.targetSessionId], [s.m1, s.m1]);
    const toPredecessor = await nudged(c, s.m1);
    c.check("the matched events reached the predecessor as a prompt", !!toPredecessor, String(toPredecessor));
    await softBoot(c, s.m3, m3Boots, { timeoutMs: 40000 });
    c.eq("the ordinary archived manager was resumed by its trigger and the retired successor was not", [dbRow(c, s.m3).archivedAt, dbRow(c, s.m2).processState], [null, "exited"]);
    const successor = dbRow(c, s.m2);
    c.eq("the retired successor stays archived and dead after the redirect", [!!successor.archivedAt, successor.resumability], [true, "dead"]);
  }, { own: true }),

  own("db-resume-refuses-a-retired-recycle-successor-to-an-event-trigger-wake-by-the-marker-alone-after-a-view-only-restore", "with the predecessor stopped, a retired recycle successor whose archive stamp a view-only Archive restore cleared is still not resumed by an event trigger wake, which is not redirected either, while an ordinary archived manager is resumed by the same door", ["POST /api/sessions/:id/restore", "POST /api/event-triggers", "GET /api/orchestration/events"], async (c) => {
    const s = await retiredSuccessor(c);
    retiredChecks(c, s, "(setup)");
    const report = await reportFromAWorker(c);
    const restored = await c.api.post(`/api/sessions/${s.m2}/restore`, {});
    c.eq("a view-only restore clears the archive stamp and leaves the successor dead and unresumed", [restored.status, restored.json.restored, dbRow(c, s.m2).archivedAt, dbRow(c, s.m2).resumability, dbRow(c, s.m2).processState], [200, s.m2, null, "dead", "exited"]);
    await stopHard(c, s.m1, "the predecessor");
    const m2Boots = c.bootCount(s.m2);
    const alone = await triggerOn(c, s.m2);
    const live = await triggerOn(c, s.m3);
    const m3Boots = c.bootCount(s.m3);
    await report();
    await softWait(async () => (await firedFor(c, live.id)).length === 1, { what: "the control trigger fired", timeoutMs: TICK_MS });
    const handled = await settled(c, alone.id);
    c.check("the tick handled the trigger aimed at the restored successor (its fired stamp is set)", !!handled, String(handled));
    await controlWoke(c, live.id, s.m3, m3Boots);
    c.eq("with no live predecessor the wake to the restored, still dead successor is refused: nothing fired for it, it was not redirected and has no new boot", [(await firedFor(c, alone.id)).length, (await eventsOf(c, "wake_target_redirected")).filter((e) => e.detail?.originalTargetId === s.m2).length, c.bootCount(s.m2) - m2Boots, dbRow(c, s.m2).processState], [0, 0, 0, "exited"]);
    c.eq("the marker is still the only thing refusing it: it stays dead, unarchived and unlinked", [dbRow(c, s.m2).resumability, dbRow(c, s.m2).archivedAt, dbRow(c, s.m2).recycledFrom], ["dead", null, null]);
  }, { own: true }),

  own("db-resume-lets-a-human-force-a-retired-recycle-successor-once-and-the-next-automatic-wake-refuses-it-again", "a retired recycle successor is resumed by a human once its predecessor is stopped: it heals to resumable and loses its archive stamp but keeps the retirement on record, and after it exits again an event trigger wake is refused while an ordinary manager is still woken by the same door", ["POST /api/sessions/:id/resume", "POST /api/event-triggers", "GET /api/orchestration/events"], async (c) => {
    const s = await retiredSuccessor(c);
    retiredChecks(c, s, "(setup)");
    const report = await reportFromAWorker(c);
    const blocked = await c.api.post(`/api/sessions/${s.m2}/resume`, {});
    c.eq("a human resume is refused while the predecessor is live, naming it", [blocked.status, blocked.json.holderSessionId, dbRow(c, s.m2).processState], [409, s.m1, "exited"]);
    await stopHard(c, s.m1, "the predecessor");
    const before = c.bootCount(s.m2);
    const resumed = await c.api.post(`/api/sessions/${s.m2}/resume`, {});
    c.status("a human resume of the retired successor succeeds once the predecessor is stopped", resumed, 200);
    await softBoot(c, s.m2, before, { timeoutMs: 40000 });
    const row = dbRow(c, s.m2);
    c.eq("it is live again, healed to resumable, unarchived, and still holds its engine id", [row.processState, row.resumability, row.archivedAt, row.engineSessionId], ["live", "resumable", null, s.engineId]);
    c.eq("the retirement is still on record: a human revival never clears it", (await eventsOf(c, "recycle_successor_retired")).filter((e) => e.workerSessionId === s.m2).length, 1);
    await stopHard(c, s.m2, "the revived successor");
    c.check("(setup) the successor is archived again by its exit", !!dbRow(c, s.m2).archivedAt);
    const boots = c.bootCount(s.m2);
    const toRetired = await triggerOn(c, s.m2);
    const toControl = await triggerOn(c, s.m3);
    const m3Boots = c.bootCount(s.m3);
    await report();
    await softWait(async () => (await firedFor(c, toControl.id)).length === 1, { what: "the control trigger fired", timeoutMs: TICK_MS });
    const handled = await settled(c, toRetired.id);
    c.check("the tick handled the trigger aimed at the revived-then-exited successor (its fired stamp is set)", !!handled, String(handled));
    await controlWoke(c, toControl.id, s.m3, m3Boots);
    c.eq("the next automatic wake to the successor is refused although it is now resumable: nothing fired for it and it has no new boot", [(await firedFor(c, toRetired.id)).length, c.bootCount(s.m2) - boots, dbRow(c, s.m2).processState, dbRow(c, s.m2).resumability], [0, 0, "exited", "resumable"]);
  }, { own: true }),

  own("db-resume-a-wake-aimed-at-a-recycled-manager-is-redirected-to-its-newest-live-successor-and-never-resumes-the-stale-row", "an event trigger aimed at a manager that was recycled is redirected to the live successor of the same agent, the redirect is filed under the successor, the trigger is re-pointed there and the recycled manager is not resumed", ["POST /api/event-triggers", "GET /api/event-triggers", "GET /api/orchestration/events", "recycle_me"], async (c) => {
    const report = await reportFromAWorker(c);
    const m1 = await c.manager();
    const m2 = await recycled(c, m1.sess.id, m1.orch, "successor: first handoff");
    await waitFor(() => c.bootOf(m2), { what: "the first successor's engine boot", timeoutMs: 40000 });
    const o2 = c.mcp({ id: m2, boot: () => c.bootOf(m2) }, "loom-orchestration");
    await o2.init();
    const stale = await triggerOn(c, m1.sess.id);
    const boots1 = c.bootCount(m1.sess.id);
    await report();
    const first = await softWait(async () => (await eventsOf(c, "wake_target_redirected")).find((e) => e.detail?.originalTargetId === m1.sess.id), { what: "the wake redirect", timeoutMs: TICK_MS });
    c.eq("a trigger aimed at the recycled manager is redirected to its live successor, filed under the successor by the event trigger", [first?.managerSessionId, first?.detail?.source], [m2, "event-trigger"]);
    await softWait(async () => (await firedFor(c, stale.id)).length === 1, { what: "the redirected trigger fired", timeoutMs: 30000 });
    c.eq("it fired into the successor, the trigger is now pointed at the successor and the recycled manager was not resumed", [(await firedFor(c, stale.id))[0]?.managerSessionId, (await c.api.get("/api/event-triggers")).json.find((t) => t.id === stale.id)?.targetSessionId, c.bootCount(m1.sess.id) - boots1, dbRow(c, m1.sess.id).processState], [m2, m2, 0, "exited"]);
  }, { own: true }),

  own("db-resume-a-wake-aimed-at-the-oldest-of-two-recycled-managers-lands-on-the-newest-live-one-and-resumes-neither-stale-row", "an event trigger aimed at a manager that was recycled twice is redirected to the newest live manager of the agent, filed under it, with the trigger re-pointed there and neither stale manager resumed", ["POST /api/event-triggers", "GET /api/event-triggers", "GET /api/orchestration/events", "recycle_me"], async (c) => {
    const report = await reportFromAWorker(c);
    const m1 = await c.manager();
    const m2 = await recycled(c, m1.sess.id, m1.orch, "successor: first handoff");
    await waitFor(() => c.bootOf(m2), { what: "the first successor's engine boot", timeoutMs: 40000 });
    const o2 = c.mcp({ id: m2, boot: () => c.bootOf(m2) }, "loom-orchestration");
    await o2.init();
    const m3 = await recycled(c, m2, o2, "successor: second handoff");
    await waitFor(() => c.bootOf(m3), { what: "the second successor's engine boot", timeoutMs: 40000 });
    const oldest = await triggerOn(c, m1.sess.id);
    const boots = [m1.sess.id, m2].map((id) => c.bootCount(id));
    await report();
    const second = await softWait(async () => (await eventsOf(c, "wake_target_redirected")).find((e) => e.detail?.originalTargetId === m1.sess.id && e.managerSessionId === m3), { what: "the second wake redirect", timeoutMs: TICK_MS });
    c.eq("a trigger still aimed at the oldest manager lands on the newest live one, not the middle one", [second?.managerSessionId, second?.detail?.originalTargetId], [m3, m1.sess.id]);
    await softWait(async () => (await firedFor(c, oldest.id)).length === 1, { what: "the second redirected trigger fired", timeoutMs: 30000 });
    c.eq("it fired into the newest manager, is pointed at it, and neither stale manager was resumed", [(await firedFor(c, oldest.id))[0]?.managerSessionId, (await c.api.get("/api/event-triggers")).json.find((t) => t.id === oldest.id)?.targetSessionId, [m1.sess.id, m2].map((id) => c.bootCount(id)), [m1.sess.id, m2].map((id) => dbRow(c, id).processState)], [m3, m3, boots, ["exited", "exited"]]);
  }, { own: true }),

  own("db-spawn-an-event-trigger-spawn-aimed-at-an-agent-with-a-live-manager-is-delivered-to-that-manager-and-mints-no-second-one", "an event trigger in spawn mode whose agent already has a live manager does not start a second manager: the matched events are sent to the live manager as its next prompt, the trigger is filed as fired under it and a spawn redirect is on record", ["POST /api/event-triggers", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const report = await reportFromAWorker(c);
    const holder = await c.manager();
    const agentId = (await rowOf(c, holder.sess.id)).agentId;
    const profile = (await c.api.get("/api/profiles")).json.find((p) => p.role === "manager");
    c.status("(setup) the agent is bound to a manager-role profile, so a fresh start of it resolves to a manager", await c.api.post(`/api/agents/${agentId}`, { profileId: profile.id }), 200);
    const live = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId && s.processState === "live").map((s) => s.id);
    c.eq("(setup) the agent has exactly the one live manager", await live(), [holder.sess.id]);
    const made = await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "spawn", agentId });
    c.status("(setup) a spawn-mode trigger is created for the agent", made, 201);
    const trigger = made.json;
    await report();
    const redirect = await softWait(async () => (await eventsOf(c, "spawn_target_redirected")).find((e) => e.managerSessionId === holder.sess.id), { what: "the spawn redirect", timeoutMs: TICK_MS });
    c.eq("a spawn redirect is on record under the live manager, from the event trigger, for its agent", [redirect?.detail?.source, redirect?.detail?.agentId], ["event-trigger", agentId]);
    await softWait(async () => (await firedFor(c, trigger.id)).length === 1, { what: "the trigger fired", timeoutMs: 30000 });
    const fired = (await firedFor(c, trigger.id))[0];
    c.eq("the trigger is filed as fired under the live manager in spawn mode", [fired?.managerSessionId, fired?.detail?.mode], [holder.sess.id, "spawn"]);
    c.eq("no second manager was minted for the agent", await live(), [holder.sess.id]);
    const delivered = await nudged(c, holder.sess.id);
    c.check("the matched events reached the live manager as a prompt", !!delivered, String(delivered));
  }, { own: true }),
];
