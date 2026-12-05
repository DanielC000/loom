// B1 DB round 4, a manager that exits with workers still live (TS test archive-on-exit-live-fleet): the row stays on the live list and an alert names the stranded fleet.
import { waitFor } from "../lib/client.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

const eventsOf = (c, id) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT manager_session_id AS managerSessionId, detail_json AS detail FROM orchestration_events WHERE kind = 'manager_exited_with_live_workers' AND worker_session_id = ?").all(id).map((r) => ({ ...r, detail: JSON.parse(r.detail) })); } finally { db.close(); } };

export default [
  S("db-manager-exiting-with-live-workers-stays-listed-with-an-alert-and-a-childless-one-is-archived", "a manager whose engine exits while two of its workers are still live is not archived: it stays on the live list with an orphaned-fleet notice naming the count and one alert event listing both worker ids, while a manager with no workers, or whose only worker already ended, is archived with no alert, and so is a worker that exits", ["POST /api/sessions/:id/input", "GET /api/sessions", "GET /api/archived-sessions/:id"], async (c) => {
    const exit = async (id) => { c.status(`(setup) ${id.slice(0, 8)} is told to exit`, await c.api.post(`/api/sessions/${id}/input`, { text: "FAKE:EXIT 1" }), 200); await waitFor(async () => { const live = await c.sessionRow(id); return live ? live.processState === "exited" : (await c.api.get(`/api/archived-sessions/${id}`)).status === 200; }, { what: `${id} exited` }); };
    const isArchived = async (id) => (await c.api.get(`/api/archived-sessions/${id}`)).status === 200 && !(await c.sessionRow(id));
    const archived = async (id) => { try { await waitFor(() => isArchived(id), { timeoutMs: 8000, what: `${id} archived` }); return true; } catch { return false; } };

    const busy = await c.manager();
    const w1 = await c.worker(busy, { title: "feat(judge): live one" });
    const w2 = await c.worker(busy, { title: "feat(judge): live two" });
    await c.idle(w1.id); await c.idle(w2.id);
    const idle = await c.manager();
    c.status("(setup) crash recovery is off for that project, so its worker's exit is final", await c.api.patch(`/api/projects/${idle.p.id}/config`, { orchestration: { crashRecoveryMaxAttempts: 0 } }), 200);
    const gone = await c.worker(idle, { title: "feat(judge): ended before the manager" });
    await c.idle(gone.id);
    const lone = await c.manager();

    await exit(gone.id);
    c.eq("a worker that exits is archived and raises no fleet alert", [await archived(gone.id), eventsOf(c, gone.id).length], [true, 0]);
    await exit(lone.sess.id);
    c.eq("a manager with no workers is archived with no alert", [await archived(lone.sess.id), eventsOf(c, lone.sess.id).length], [true, 0]);
    await exit(idle.sess.id);
    c.eq("a manager whose only worker already ended is archived with no alert", [await archived(idle.sess.id), eventsOf(c, idle.sess.id).length], [true, 0]);

    await exit(busy.sess.id);
    await waitFor(() => eventsOf(c, busy.sess.id).length, { timeoutMs: 8000, what: "the fleet alert" }).catch(() => null);
    const row = await c.sessionRow(busy.sess.id);
    c.eq("a manager that exits with two live workers stays on the live list, exited, not archived", [row?.processState, row?.archivedAt ?? null], ["exited", null]);
    c.check("its last error is the orphaned-fleet notice naming two workers", /^\[loom:orphaned-fleet\]/.test(row?.lastError ?? "") && /2 worker/.test(row?.lastError ?? ""), row?.lastError);
    const ev = eventsOf(c, busy.sess.id);
    c.eq("one alert event names the count and both workers", [ev.length, ev[0]?.detail.count, [...(ev[0]?.detail.workerIds ?? [])].sort()], [1, 2, [w1.id, w2.id].sort()]);
    c.eq("the alert is filed under the manager itself", ev[0]?.managerSessionId, busy.sess.id);
  }),
];
