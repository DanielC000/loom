// B1 DB round 14, a halted manager recycle whose successor dies while the wakes fault stays planted (TS test recycle-manager-halted-successor-dies, sections A and A5).
// The successor's death is a hard stop through the sessions route, the TS test kills its fake pty. The watch stands down once it observes the successor alive and ready (service.ts:17810-17821), so a ready successor stopped this way is not reclaimed, consistent with that code path; TS A4/A5 depend on death inside one poll gap, which the judge cannot time black-box: only the never-started successor is built.
import { waitFor } from "../lib/client.mjs";
import { halted, softWait, wakesOf } from "../lib/halted-recycle.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { bootedWithheld, eventsOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const recoveredOf = async (c, a, b) => (await eventsOf(c, "recycle_fleet_recovered")).filter((e) => e.managerSessionId === a.sess.id && e.detail?.deadSuccessorId === b.id);
const parentOf = async (c, id) => (await c.api.get("/api/sessions")).json.find((s) => s.id === id)?.parentSessionId;

/** Stops the halted successor and checks what the predecessor gets back. */
async function stopAndReclaim(c, { a, b, wake, w }) {
  const haltFailed = (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === b.id);
  c.eq("(setup) the recycle halted: one transfer-failed event under the successor naming the predecessor", [haltFailed.length, haltFailed[0]?.workerSessionId], [1, a.sess.id]);
  c.eq("(setup) the worker transferred to the successor, the wake stayed with the predecessor, and the successor is linked to it", [await parentOf(c, w.id), (await wakesOf(c, a.sess.id)).map((x) => x.id), (await c.api.get("/api/sessions")).json.filter((s) => s.recycledFrom === a.sess.id).map((s) => s.id)], [b.id, [wake.id], [b.id]]);
  c.eq("(setup) no fleet-recovered event exists yet", (await recoveredOf(c, a, b)).length, 0);
  const bootsBefore = c.bootCount(a.sess.id);
  c.status("the halted successor is hard-stopped", await c.api.post(`/api/sessions/${b.id}/stop`, { mode: "hard" }), 200);
  await softWait(async () => (await recoveredOf(c, a, b)).length > 0, { what: "the fleet-recovered event", timeoutMs: 30000 });
  const rec = await recoveredOf(c, a, b);
  c.eq("exactly one fleet-recovered event is filed under the predecessor naming the dead successor and the one worker moved back", [rec.length, rec[0]?.detail?.reparentedWorkers, rec[0]?.detail?.oldStillLive], [1, 1, true]);
  c.eq("the worker is back on the predecessor, which is live and was never stopped and re-booted", [await parentOf(c, w.id), (await rowOf(c, a.sess.id))?.processState, c.bootCount(a.sess.id) === bootsBefore], [a.sess.id, "live", true]);
  const archived = await c.api.get(`/api/archived-sessions/${b.id}`);
  c.eq("the dead successor is archived and unlinked from the predecessor, and the never-transferred wake is still the predecessor's", [archived.status, archived.json?.id, archived.json?.recycledFrom ?? null, (await wakesOf(c, a.sess.id)).map((x) => x.id)], [200, b.id, null, [wake.id]]);
}

export default [
  own("db-halted-recycle-a-halted-successor-that-never-started-and-is-stopped-hands-the-fleet-back-to-the-live-predecessor", "a halted manager recycle whose successor never sent SessionStart and is then stopped: the worker that did transfer is reclaimed onto the predecessor, which stays live, the successor is archived and unlinked, and the stranded wake stays put", ["recycle_me", "wake_me", "worker_spawn", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/archived-sessions/:id", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const h = await halted(c, "wake of the never-started lineage", { withWorker: true, beforeRecycle: async () => { withholdSessionStart(c); } });
    await bootedWithheld(c, h.b.id);
    c.check("(setup) the successor never reached ready", !(await rowOf(c, h.b.id))?.reachedReadyAt);
    await stopAndReclaim(c, h);
  }),

  own("db-halted-recycle-a-resolved-marker-for-an-unrelated-successor-does-not-stand-the-watch-down", "a halted manager recycle whose predecessor already carries a resolved-handoff event naming some other successor still has its stopped successor's fleet reclaimed, so the watch matches the successor id and not the mere presence of a resolved marker", ["recycle_me", "wake_me", "worker_spawn", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/archived-sessions/:id", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const h = await halted(c, "wake of the decoy-marker lineage", { withWorker: true, beforeRecycle: async () => { withholdSessionStart(c); } });
    await bootedWithheld(c, h.b.id);
    editLive(c, (db) => db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json) VALUES (?, ?, ?, ?, 'recycle_ownership_transfer_resolved', ?)").run("judge-decoy-resolved", new Date().toISOString(), "judge-decoy-successor", h.a.sess.id, JSON.stringify({ successorId: "judge-decoy-successor", gen: 999 })));
    const decoy = (await eventsOf(c, "recycle_ownership_transfer_resolved")).filter((e) => e.workerSessionId === h.a.sess.id);
    c.eq("(setup) a resolved-handoff event for the predecessor now exists and names an unrelated successor", [decoy.length, decoy[0]?.detail?.successorId], [1, "judge-decoy-successor"]);
    await stopAndReclaim(c, h);
  }),
];
