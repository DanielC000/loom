// B1 DB round 8, recycle chains of successors that never reached SessionStart (TS test recycle-successor-double-recycle-chain).
import { waitFor } from "../lib/client.mjs";
import { eventsOf, exited, nextOf, rowOf, withheld, withholdSessionStart } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-a-a-manager-recycled-twice-before-its-successor-started-keeps-the-link-of-the-middle-manager", "a manager recycled into a successor that never sent SessionStart, which recycles itself again, keeps its own link to the first manager when it is stopped before its predecessor's deferred stop and no recycle failure is filed", ["recycle_me", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const first = await c.manager();
    withholdSessionStart(c);
    const one = (await first.orch.call("recycle_me", { continuationPrompt: "successor: first handoff" })).data;
    c.check("(setup) the manager recycles", !one.error, JSON.stringify(one).slice(0, 300));
    const mid = await nextOf(c, first.sess.id);
    await waitFor(() => c.bootOf(mid.id), { what: "the middle manager's engine boot", timeoutMs: 40000 });
    await waitFor(() => withheld(c, mid.id), { what: "the middle manager's engine withholding SessionStart", timeoutMs: 20000 }).catch(() => null);
    c.eq("(setup) the middle manager never started", [(await rowOf(c, mid.id))?.recycledFrom, !!(await rowOf(c, mid.id))?.engineSessionId, withheld(c, mid.id)], [first.sess.id, false, true]);
    const orch = c.mcp({ id: mid.id, boot: () => c.bootOf(mid.id) }, "loom-orchestration");
    await orch.init();
    const two = (await orch.call("recycle_me", { continuationPrompt: "successor: second handoff" })).data;
    c.check("(setup) the never-started manager recycles again", !two.error, JSON.stringify(two).slice(0, 300));
    const last = await nextOf(c, mid.id);
    c.eq("(setup) the last manager is not yet ready, so its predecessor's own deferred stop has not fired", [(await rowOf(c, last.id))?.reachedReadyAt ?? null, (await rowOf(c, mid.id))?.processState], [null, "live"]);
    c.status("(setup) the middle manager is stopped here, as its deferred stop would", await c.api.post(`/api/sessions/${mid.id}/stop`, { mode: "hard" }), 200);
    c.check("(setup) the middle manager exits", await exited(c, mid.id, "the middle manager exiting"));
    c.eq("the middle manager is still recycled from the first and the last from the middle", [(await rowOf(c, mid.id))?.recycledFrom, (await rowOf(c, last.id))?.recycledFrom], [first.sess.id, mid.id]);
    c.eq("no recycle failure was filed for the first manager", (await eventsOf(c, "recycle_failed")).filter((e) => e.managerSessionId === first.sess.id || e.managerSessionId === mid.id).length, 0);
  }),


  own("db-a-recycling-a-never-started-successor-keeps-its-own-link-and-a-dead-third-generation-unlinks-only-itself", "a worker recycled into a successor that never sent SessionStart, then recycled again, keeps its own link to the first worker and files no recycle failure; when the third generation dies before it started, only its own link is cut and one recycle failure is filed for it", ["worker_recycle", "worker_stop", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const a = await c.worker(mgr, { title: "feat(judge): a recycle chain" });
    await c.idle(a.id);
    withholdSessionStart(c);
    const first = (await mgr.orch.call("worker_recycle", { workerSessionId: a.id, handoffSummary: "first handoff" })).data;
    const bId = first.newWorkerSessionId;
    c.check("(setup) the worker is recycled into a successor", typeof bId === "string", JSON.stringify(first).slice(0, 300));
    await waitFor(() => c.bootOf(bId), { what: "the successor's engine boot", timeoutMs: 40000 });
    await waitFor(() => withheld(c, bId), { what: "the successor's engine withholding SessionStart", timeoutMs: 20000 }).catch(() => null);
    const b = await rowOf(c, bId);
    c.eq("(setup) the successor never started: recycled from the first worker, no engine session, not ready", [b?.recycledFrom, !!b?.engineSessionId, !!b?.reachedReadyAt, withheld(c, bId)], [a.id, false, false, true]);

    const second = (await mgr.orch.call("worker_recycle", { workerSessionId: bId, handoffSummary: "second handoff" })).data;
    const cId = second.newWorkerSessionId;
    c.check("the never-started successor is recycled again", typeof cId === "string", JSON.stringify(second).slice(0, 300));
    c.check("(setup) the second recycle stopped the middle worker", await exited(c, bId, "the middle worker exiting"));
    const bNow = await rowOf(c, bId);
    const cNow = await rowOf(c, cId);
    c.eq("the middle worker is still recycled from the first and the third from the middle", [bNow?.recycledFrom, cNow?.recycledFrom], [a.id, bId]);
    c.eq("no recycle failure was filed for the middle worker's own teardown", (await eventsOf(c, "recycle_failed")).filter((e) => e.workerSessionId === bId).length, 0);

    c.eq("(setup) the third generation never started either", [!!cNow?.engineSessionId, !!cNow?.reachedReadyAt], [false, false]);
    const stopped = (await mgr.orch.call("worker_stop", { workerSessionId: cId })).data;
    c.check("(setup) the third generation is stopped", stopped.stopped === true, JSON.stringify(stopped).slice(0, 200));
    c.check("(setup) the third generation exits", await exited(c, cId, "the third generation exiting"));
    const failed = await waitFor(async () => { const f = (await eventsOf(c, "recycle_failed")).filter((e) => e.workerSessionId === cId); return f.length ? f : null; }, { what: "the third generation's recycle failure", timeoutMs: 20000 }).catch(() => []);
    c.eq("one recycle failure names the third generation, its predecessor and the death before SessionStart", [failed.length, failed[0]?.detail?.recycledFrom, failed[0]?.detail?.failedSuccessorId, failed[0]?.detail?.diedBeforeSessionStart], [1, bId, cId, true]);
    const after = await rowOf(c, cId);
    c.eq("the third generation's own link is cut", after?.recycledFrom ?? null, null);
    c.eq("the earlier link from the middle worker to the first is undisturbed", (await rowOf(c, bId))?.recycledFrom, a.id);
  }),
];
