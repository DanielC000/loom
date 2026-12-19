// B1 park round 2, section H of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference orchestration/crash-orphaned-workers.ts and sessions/boot-backstop.ts):
// after a daemon crash the boot recovery resumes a live worker that was cut off but leaves a parked worker parked, unarchived and with its wake, and that wake still fires after the restart and resumes the SAME engine session.
// The crash-orphan derivation's and the boot archive backstop's own skip of a parked worker are reached by a crash INSIDE the park's stop window: b1-park-r3-crash.mjs (FAKE:IGNORE_INT keeps the worker live in the database). The killAllWorkers retirement of a parked worker is b1-park-r3-reach.mjs.
// NOT mapped: the manager-recycle re-parent of a parked worker (reparentLiveWorkers, K8); reachability through a manager recycle was not examined, it is left to the Rust unit test of card 60b192b7.
import { waitFor } from "../lib/client.mjs";
import { archived, awaited, eventsFor, sameEngineFacts, wakesOf } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_WAKE_INTERVAL_MS: "5000" };
const view = async (c, id) => (await c.sessionRow(id)) ?? null;

export default [
  S("worker-boot-recovery-after-a-crash-resumes-a-cut-off-worker-but-leaves-a-parked-one-parked-and-its-timed-wake-still-resumes-it", "after a daemon crash the boot recovery resumes the cut-off live worker on its engine session and does not resume, archive or unpark the parked worker, which keeps its one wake and is resumed on the same engine session when that wake fires after the restart", ["worker_park", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("hb"), { config: { orchestration: { maxConcurrentWorkers: 6 } } }));
    const twin = await idleWorker(c, mgr, "feat(judge): cut off by the crash");
    const p = await idleWorker(c, mgr, "feat(judge): parked across the crash");
    const twinEngine = (await c.sessionRow(twin.id))?.engineSessionId;
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, wakeAt: new Date(Date.now() + 12 * 3600000).toISOString() });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    await waitFor(async () => (await c.sessionRow(p.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 });
    const q = await idleWorker(c, mgr, "feat(judge): parked with a wake due after the restart");
    const qEngine = (await c.sessionRow(q.id))?.engineSessionId;
    const qParked = await mgr.orch.call("worker_park", { workerSessionId: q.id, wakeAt: new Date(Date.now() + 70000).toISOString() });
    c.check("(setup) the second worker is parked", qParked.data?.parked === true, JSON.stringify(qParked.data));
    await waitFor(async () => (await c.sessionRow(q.id))?.processState === "exited", { what: "the second parked worker's process gone", timeoutMs: 30000 });
    const twinBoots = c.bootCount(twin.id);
    const parkedBoots = c.bootCount(p.id);
    const qBoots = c.bootCount(q.id);
    c.check("(setup) the second worker's wake is still in the future before the crash, so the wake is not fired by the live daemon", Date.now() < new Date(qParked.data.wakeAt).getTime() - 5000, JSON.stringify(qParked.data));
    c.eq("(setup) the second worker holds its one wake before the crash", (await wakesOf(c, q.id)).map((x) => x.id), [qParked.data.wakeId]);
    await c.daemon.crashAndRestart();

    const back = await c.bootAfter(twin.id, twinBoots, { timeoutMs: 90000 });
    c.eq("(control) the boot recovery resumed the cut-off worker on its own engine session", [back?.resumeId, (await view(c, twin.id))?.engineSessionId], [twinEngine, twinEngine]);
    const row = await view(c, p.id);
    c.eq("the parked worker was not resumed, archived or unparked by the recovery, and still holds its wake", [c.bootCount(p.id), row?.processState, await archived(c, p.id), (await eventsFor(c, p.id, "worker_unparked")).length, (await wakesOf(c, p.id)).map((x) => x.id)], [parkedBoots, "exited", false, 0, [parked.data.wakeId]]);

    await awaited(c, "the timed wake unparked the second worker after the restart", waitFor(async () => (await eventsFor(c, q.id, "worker_unparked")).length === 1, { what: "the timed wake unparking the worker after the restart", timeoutMs: 150000 }));
    const boot = await c.bootAfter(q.id, qBoots, { timeoutMs: 15000 }).catch(() => null);
    await awaited(c, "the wake's note reached the resumed engine", waitFor(() => c.promptsOf(q.id).some((x) => x.includes("[loom:park-wake]")), { what: "the wake's note reaching the resumed engine", timeoutMs: 15000 }));
    c.eq("the wake that survived the restart resumed the same engine session, and its wake is consumed", [...(await sameEngineFacts(c, q.id, boot)), (await wakesOf(c, q.id)).length], [qEngine, qEngine, false, qEngine, 0]);
    c.eq("the first parked worker, whose wake is far off, is still parked with its wake after the second one's wake fired", [c.bootCount(p.id), (await view(c, p.id))?.processState, (await wakesOf(c, p.id)).map((x) => x.id)], [parkedBoots, "exited", [parked.data.wakeId]]);
  }, { own: true, env: ENV }),
];
