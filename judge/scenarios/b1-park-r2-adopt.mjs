// B1 park round 2, the adoption cases of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts adoptOrphanedWorkers and resumeWorkerForManager):
// the Platform Lead adopts the workers of a stopped manager whose only workers are PARKED, the new manager can then unpark them, and a stopped adopted worker is accepted by worker_resume.
// NOT covered (B2): the E-guard other-project and elevated-role refusals of worker_resume (no product path gives a manager a worker of another project or a non-worker child session; adoption refuses a manager of another project).
import { waitFor } from "../lib/client.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { archived, eventsFor, rowOf, stopAndWait } from "../lib/park.mjs";
import { own } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const CAP = { config: { orchestration: { maxConcurrentWorkers: 6 } } };

export default [
  own("platform-adopt-orphaned-workers-takes-a-stopped-managers-parked-workers-and-the-new-manager-can-unpark-and-resume-them", "session_adopt_orphaned_workers of a stopped manager whose only worker is parked is accepted and answers that worker, re-parents it to the new manager (parked and unarchived), the new manager unparks it, and after a worker_stop the new manager's worker_resume of it is accepted", ["session_adopt_orphaned_workers", "session_stop", "worker_park", "worker_unpark", "worker_resume", "worker_list"], async (c) => {
    const L = await lead(c);
    const p = await c.project(c.uniq("pa"), CAP);
    const oldMgr = await c.manager(p);
    const newAgent = await c.agent(p.id, c.uniq("mgr2"));
    const newMgr = { p, agent: newAgent, sess: await c.session(newAgent.id, "manager"), api: c.api };
    newMgr.orch = c.mcp(newMgr.sess, "loom-orchestration");
    await newMgr.orch.init();
    const w = await idleWorker(c, oldMgr, "feat(judge): adopted parked worker");
    c.check("(setup) the old manager parks its only worker", (await oldMgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 600 })).data?.parked === true);
    await waitFor(async () => (await rowOf(oldMgr, w.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 });
    c.eq("(setup) the old manager is stopped", (await L.call("session_stop", { sessionId: oldMgr.sess.id })).stopped, true);
    await waitFor(async () => (await c.sessionRow(oldMgr.sess.id))?.processState !== "live", { what: "the old manager stopped", timeoutMs: 30000 });

    const adopted = await L.call("session_adopt_orphaned_workers", { oldManagerId: oldMgr.sess.id, newManagerId: newMgr.sess.id });
    c.eq("the adoption is accepted and names the parked worker", [adopted.error ?? null, adopted.workerIds, adopted.reparentedWorkers], [null, [w.id], 1]);
    const row = await rowOf(newMgr, w.id);
    c.eq("the worker now belongs to the new manager, parked, exited and not archived, and the old manager's list no longer holds it", [row?.parked, row?.processState, await archived(c, w.id), (await c.sessionRow(w.id))?.parentSessionId ?? null], [true, "exited", false, newMgr.sess.id]);

    const boots = c.bootCount(w.id);
    const resumed = await newMgr.orch.call("worker_unpark", { workerSessionId: w.id });
    c.eq("the new manager's worker_unpark of the adopted worker is accepted", [resumed.data?.resumed, resumed.data?.wasParked, (await eventsFor(c, w.id, "worker_unparked")).length], [true, true, 1]);
    await c.bootAfter(w.id, boots, { timeoutMs: 30000 });
    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the unparked worker idle", timeoutMs: 40000 });
    await stopAndWait(c, newMgr, w);
    const back = await newMgr.orch.call("worker_resume", { workerSessionId: w.id });
    c.eq("after a worker_stop the new manager's worker_resume of the adopted worker is accepted", [back.data?.resumed, back.data?.wasRetired, (await eventsFor(c, w.id, "worker_retirement_lifted")).length], [true, true, 1]);
  }),
];
