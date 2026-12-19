// B1 park round 3, section H of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference orchestration/crash-orphaned-workers.ts, sessions/boot-backstop.ts and sessions/service.ts resumeFleetOnBoot):
// a crash INSIDE the park's stop window leaves the parked worker still LIVE in the database, so the boot recovery sees it. The engine ignores Ctrl-C (FAKE:IGNORE_INT) and LOOM_GRACEFUL_KILL_MS is wide, so the stop is still escalating when the daemon is killed.
// Recovery must resume the un-parked twin but not the parked worker, and the boot archive backstop must not archive it.
import { waitFor } from "../lib/client.mjs";
import { archived, eventsFor, ignoreCtrlC, wakesOf } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_WAKE_INTERVAL_MS: "5000", LOOM_GRACEFUL_KILL_MS: "180000" };
const view = async (c, id) => (await c.sessionRow(id)) ?? null;

export default [
  S("worker-crash-inside-the-parks-stop-window-resumes-the-un-parked-twin-but-neither-resumes-nor-archives-the-parked-worker", "a daemon crash while a parked worker's engine still ignores the graceful stop leaves that worker live in the database, and the boot recovery then resumes its un-parked live twin on its own engine session but does not resume, archive or unpark the parked worker, which keeps its one wake", ["worker_park", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("hw"), { config: { orchestration: { maxConcurrentWorkers: 6 } } }));
    const twin = await idleWorker(c, mgr, "feat(judge): live twin at the crash");
    const p = await idleWorker(c, mgr, "feat(judge): parked inside its stop window");
    await ignoreCtrlC(c, p.id);
    const twinEngine = (await view(c, twin.id))?.engineSessionId;
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, minutes: 1000 });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    await waitFor(async () => (await eventsFor(c, p.id, "worker_parked")).length === 1, { what: "the park event", timeoutMs: 30000 });
    await waitFor(() => c.eventsOf(p.id).some((e) => e.ev === "sigint-ignored"), { what: "the engine refusing the graceful stop", timeoutMs: 30000 });
    c.eq("(setup) the stop is still escalating: the parked worker's row reads live", [(await view(c, p.id))?.processState, (await view(c, p.id))?.resumability], ["live", "resumable"]);
    const twinBoots = c.bootCount(twin.id);
    const parkedBoots = c.bootCount(p.id);
    await c.daemon.crashAndRestart();

    const back = await c.bootAfter(twin.id, twinBoots, { timeoutMs: 90000 });
    await waitFor(() => c.promptsOf(twin.id).some((x) => x.includes("[loom:crash-recovered]")), { what: "the recovery's note reaching the resumed twin", timeoutMs: 60000 });
    c.eq("(control) the un-parked live twin was resumed by the boot recovery on its own engine session", [back?.resumeId, (await view(c, twin.id))?.engineSessionId], [twinEngine, twinEngine]);
    const row = await view(c, p.id);
    c.eq("the parked worker was not resumed, archived or unparked by the recovery, and still holds its wake", [c.bootCount(p.id), row?.processState, await archived(c, p.id), (await eventsFor(c, p.id, "worker_unparked")).length, (await wakesOf(c, p.id)).map((x) => x.id)], [parkedBoots, "exited", false, 0, [parked.data.wakeId]]);
  }, { own: true, env: ENV }),
];
