// B1 DB round 8, a recycle successor that dies before SessionStart (TS test recycle-successor-dies-before-session-start).
import { waitFor } from "../lib/client.mjs";
import { bootedWithheld, eventsOf, exited, nextOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

/** A worker recycled into a successor whose engine never sends SessionStart. */
async function withheldWorkerSuccessor(c, mgr, a) {
  withholdSessionStart(c);
  const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: a.id, handoffSummary: "carry on" })).data;
  const bId = recycled.newWorkerSessionId;
  c.check("(setup) the worker is recycled into a successor", typeof bId === "string", JSON.stringify(recycled).slice(0, 300));
  await bootedWithheld(c, bId);
  const b = await rowOf(c, bId);
  c.eq("(setup) the successor never started: recycled from the worker, no engine session, not ready", [b?.recycledFrom, !!b?.engineSessionId, !!b?.reachedReadyAt], [a.id, false, false]);
  return bId;
}
const failuresOf = async (c, id, field) => (await eventsOf(c, "recycle_failed")).filter((e) => e[field] === id);

export default [
  own("db-a-a-worker-recycle-successor-that-dies-before-session-start-is-unlinked-and-reported-to-its-manager", "a worker recycle successor whose engine dies before SessionStart is unlinked from its predecessor, and one recycle failure is filed under the manager, the successor and the task, naming the predecessor and the death before SessionStart, while worker_list still lists the predecessor's unmerged work as dangling and the successor not at all", ["worker_recycle", "worker_stop", "worker_list", "GET /api/archived-sessions/:id", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const a = await c.worker(mgr, { title: "feat(judge): a successor that dies at once" });
    await c.idle(a.id);
    c.commitIn(a.worktreePath, "kept.txt", "kept\n", "feat(judge): work the predecessor keeps");
    const bId = await withheldWorkerSuccessor(c, mgr, a);
    const stopped = (await mgr.orch.call("worker_stop", { workerSessionId: bId })).data;
    c.check("(setup) the successor is stopped", stopped.stopped === true, JSON.stringify(stopped).slice(0, 200));
    c.check("(setup) the successor exits", await exited(c, bId, "the successor exiting"));
    const failed = await waitFor(async () => { const f = await failuresOf(c, bId, "workerSessionId"); return f.length ? f : null; }, { what: "the successor's recycle failure", timeoutMs: 20000 }).catch(() => []);
    c.eq("one recycle failure is filed under the manager, the successor and the task", [failed.length, failed[0]?.managerSessionId, failed[0]?.taskId], [1, mgr.sess.id, a.task.id]);
    c.eq("it names the predecessor and the death before SessionStart", [failed[0]?.detail?.recycledFrom, failed[0]?.detail?.diedBeforeSessionStart], [a.id, true]);
    c.eq("the successor's own link to the predecessor is cut", (await rowOf(c, bId))?.recycledFrom ?? null, null);
    const listed = (await mgr.orch.call("worker_list", {})).data;
    const dangling = (id) => listed.some((r) => r.workerSessionId === id && r.processState === "dangling");
    c.eq("worker_list shows the predecessor's unmerged work as dangling and the successor that never started as none", [dangling(a.id), dangling(bId)], [true, false]);
  }),

  own("db-a-a-manager-recycle-successor-that-dies-before-session-start-is-unlinked-and-reported-under-its-predecessor", "a manager recycle successor whose engine dies before SessionStart is unlinked from its predecessor, and the one recycle failure is filed under the predecessor manager and under no worker", ["recycle_me", "POST /api/sessions/:id/stop", "GET /api/orchestration/events"], async (c) => {
    const first = await c.manager();
    withholdSessionStart(c);
    const one = (await first.orch.call("recycle_me", { continuationPrompt: "successor: carry on" })).data;
    c.check("(setup) the manager recycles", !one.error, JSON.stringify(one).slice(0, 300));
    const next = await nextOf(c, first.sess.id);
    await bootedWithheld(c, next.id);
    c.eq("(setup) the successor never started", [(await rowOf(c, next.id))?.recycledFrom, !!(await rowOf(c, next.id))?.engineSessionId, !!(await rowOf(c, next.id))?.reachedReadyAt], [first.sess.id, false, false]);
    c.status("(setup) the successor is stopped", await c.api.post(`/api/sessions/${next.id}/stop`, { mode: "hard" }), 200);
    c.check("(setup) the successor exits", await exited(c, next.id, "the successor exiting"));
    const failed = await waitFor(async () => { const f = await failuresOf(c, first.sess.id, "managerSessionId"); return f.length ? f : null; }, { what: "the predecessor's recycle failure", timeoutMs: 20000 }).catch(() => []);
    c.eq("one recycle failure is filed under the predecessor manager and under no worker", [failed.length, failed[0]?.workerSessionId ?? null], [1, null]);
    c.eq("it names the predecessor, the dead successor and the death before SessionStart", [failed[0]?.detail?.recycledFrom, failed[0]?.detail?.failedSuccessorId, failed[0]?.detail?.diedBeforeSessionStart], [first.sess.id, next.id, true]);
    c.eq("the successor's own link to the predecessor is cut", (await rowOf(c, next.id))?.recycledFrom ?? null, null);
  }),

  own("db-a-a-worker-recycle-successor-that-reported-before-it-died-stays-linked-and-no-recycle-failure-is-filed", "a worker recycle successor that filed a worker report before its engine died, with no SessionStart, keeps its link to its predecessor and no recycle failure is filed for it", ["worker_recycle", "worker_report", "worker_stop", "GET /api/archived-sessions/:id", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const a = await c.worker(mgr, { title: "feat(judge): a successor that reported" });
    await c.idle(a.id);
    const bId = await withheldWorkerSuccessor(c, mgr, a);
    const worker = c.mcp({ id: bId, boot: () => c.bootOf(bId) }, "loom-orchestration");
    await worker.init();
    const report = (await worker.call("worker_report", { status: "progress", summary: "a real report before the successor died" })).data;
    c.check("(setup) the successor files a progress report", !report.error, JSON.stringify(report).slice(0, 300));
    c.eq("(setup) the report is on record for the successor", (await eventsOf(c, "worker_report")).filter((e) => e.workerSessionId === bId).length, 1);
    const stopped = (await mgr.orch.call("worker_stop", { workerSessionId: bId })).data;
    c.check("(setup) the successor is stopped", stopped.stopped === true, JSON.stringify(stopped).slice(0, 200));
    c.check("(setup) the successor exits", await exited(c, bId, "the successor exiting"));
    c.eq("the successor is still linked to its predecessor", (await rowOf(c, bId))?.recycledFrom, a.id);
    c.eq("no recycle failure is filed for it", (await failuresOf(c, bId, "workerSessionId")).length, 0);
  }),

  own("db-a-a-manager-recycle-successor-made-ready-by-the-readiness-fallback-stays-linked-when-it-dies", "a manager recycle successor whose engine sent no SessionStart but was made ready by the daemon's readiness fallback keeps its link to its predecessor when it is stopped, and no recycle failure is filed", ["recycle_me", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const first = await c.manager();
    withholdSessionStart(c);
    const one = (await first.orch.call("recycle_me", { continuationPrompt: "successor: carry on" })).data;
    c.check("(setup) the manager recycles", !one.error, JSON.stringify(one).slice(0, 300));
    const next = await nextOf(c, first.sess.id);
    await bootedWithheld(c, next.id);
    const ready = await waitFor(async () => { const r = await rowOf(c, next.id); return r?.reachedReadyAt ? r : null; }, { what: "the successor made ready by the daemon's fallback", timeoutMs: 60000 }).catch(() => null);
    c.eq("(setup) the successor is ready without an engine session", [!!ready, !!ready?.engineSessionId], [true, false]);
    c.status("(setup) the successor is stopped", await c.api.post(`/api/sessions/${next.id}/stop`, { mode: "hard" }), 200);
    c.check("(setup) the successor exits", await exited(c, next.id, "the successor exiting"));
    c.eq("the successor is still linked to its predecessor", (await rowOf(c, next.id))?.recycledFrom, first.sess.id);
    c.eq("no recycle failure is filed under the predecessor", (await failuresOf(c, first.sess.id, "managerSessionId")).length, 0);
  }),
];
