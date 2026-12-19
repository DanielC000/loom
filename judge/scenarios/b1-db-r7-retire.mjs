// B1 DB round 7, the retirement of a worker (TS tests worker-retired-cancels-wakes, worker-retired-merge-confirm): a deliberate end of a worker cancels its
// pending wakes and files one worker_retired event, a crash does neither and the crashed worker is resumed by its wake.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;
const wakesOf = async (c, id) => (await c.api.get(`/api/sessions/${id}/wakes`)).json;
const retiredOf = async (c, id) => (await eventsOf(c, "worker_retired")).filter((e) => e.workerSessionId === id);

async function workerWithWake(c, mgr, title, delaySeconds = 3600) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  const tasks = await w.mcp("loom-tasks");
  const set = await tasks.call("wake_me", { delaySeconds, note: `wake of ${title}` });
  c.eq(`(setup) ${title}: the worker sets one pending wake`, [set.isError, (await wakesOf(c, w.id)).length], [false, 1]);
  return w;
}

export default [
  own("db-a-ending-a-worker-on-purpose-cancels-its-wakes-and-a-crash-does-not", "a worker stopped by its manager, a worker reported done with no changes and every worker stopped by the emergency kill each lose their pending wakes and get one worker_retired event with the reason and the count cancelled, while a worker whose engine crashes keeps its wake, files no worker_retired event and is resumed when the wake falls due", ["worker_stop", "worker_report (noChanges)", "POST /api/orchestration/kill", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project(c.uniq("rt"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);

    const stopped = await workerWithWake(c, mgr, "feat(judge): stopped worker");
    const stop = (await mgr.orch.call("worker_stop", { workerSessionId: stopped.id })).data;
    c.check("(setup) the manager stops the worker", stop.stopped === true, JSON.stringify(stop).slice(0, 200));
    const r1 = await retiredOf(c, stopped.id);
    c.eq("worker_stop: the wake is cancelled and one worker_retired event names the reason and the one wake it cancelled", [(await wakesOf(c, stopped.id)).length, r1.length, r1[0]?.detail?.reason, r1[0]?.detail?.cancelledWakes], [0, 1, "worker_stop", 1]);

    const noop = await workerWithWake(c, mgr, "feat(judge): no-op worker");
    const report = (await (await noop.mcp()).call("worker_report", { status: "done", summary: "nothing to change", noChanges: true })).data;
    c.check("(setup) the no-changes report retires the worker on its own", report.autoRetired === true, JSON.stringify(report).slice(0, 300));
    const r2 = await retiredOf(c, noop.id);
    c.eq("a no-changes report: the wake is cancelled and the event names the declared no-op and the one wake it cancelled", [(await wakesOf(c, noop.id)).length, r2.length, r2[0]?.detail?.reason, r2[0]?.detail?.cancelledWakes], [0, 1, "auto_retire:declared-no-op", 1]);

    const crashed = await workerWithWake(c, mgr, "feat(judge): crashing worker", 30);
    const bootsBefore = c.bootCount(crashed.id);
    c.status("(setup) the worker's engine is told to crash", await c.api.post(`/api/sessions/${crashed.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${crashed.id}`)).status === 200 ? true : null, { what: "the crashed worker archived" });
    c.eq("a crash: the wake is kept and no worker_retired event is filed", [(await wakesOf(c, crashed.id)).length, (await retiredOf(c, crashed.id)).length], [1, 0]);
    await waitFor(async () => (await eventsOf(c, "wake_fired")).some((e) => e.managerSessionId === crashed.id) ? true : null, { what: "the due wake fired", timeoutMs: 60000 }).catch(() => null);
    await c.bootAfter(crashed.id, bootsBefore, { timeoutMs: 60000 });
    const fired = (await eventsOf(c, "wake_fired")).filter((e) => e.managerSessionId === crashed.id);
    const dropped = (await eventsOf(c, "wake_dropped")).filter((e) => e.managerSessionId === crashed.id);
    c.eq("the due wake resumed the crashed worker: one wake_fired event, none dropped, the wake is gone and the worker is live", [fired.length, dropped.length, (await wakesOf(c, crashed.id)).length, (await c.sessionRow(crashed.id))?.processState], [1, 0, 0, "live"]);
    await mgr.orch.call("worker_stop", { workerSessionId: crashed.id });

    const recycled = await workerWithWake(c, mgr, "feat(judge): recycled worker");
    const rec = (await mgr.orch.call("worker_recycle", { workerSessionId: recycled.id, handoffSummary: "carry on" })).data;
    c.check("(setup) the worker is recycled", typeof rec.newWorkerSessionId === "string", JSON.stringify(rec).slice(0, 300));
    c.eq("a recycle: the wake moves to the successor and the predecessor is not retired", [(await wakesOf(c, recycled.id)).length, (await wakesOf(c, rec.newWorkerSessionId)).length, (await retiredOf(c, recycled.id)).length], [0, 1, 0]);
    if (rec.newWorkerSessionId) { await waitFor(() => c.bootOf(rec.newWorkerSessionId), { what: "the successor's engine boot" }); await mgr.orch.call("worker_stop", { workerSessionId: rec.newWorkerSessionId }); }

    const k1 = await workerWithWake(c, mgr, "feat(judge): killed worker one");
    const k2 = await workerWithWake(c, mgr, "feat(judge): killed worker two");
    const kill = await c.api.post("/api/orchestration/kill", {});
    c.eq("the emergency kill stops exactly the two live workers", [kill.status, kill.json?.stopped], [200, 2]);
    for (const w of [k1, k2]) {
      const r = await retiredOf(c, w.id);
      c.eq(`the emergency kill: ${w.task.title} loses its wake and has one worker_retired event naming the kill and the one wake it cancelled`, [(await wakesOf(c, w.id)).length, r.length, r[0]?.detail?.reason, r[0]?.detail?.cancelledWakes], [0, 1, "kill_all_workers", 1]);
    }
  }, { own: true, env: { LOOM_WAKE_INTERVAL_MS: "1000", LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS: "3600000" } }),
];
