// B1 park round 2, sections B and F of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts resumeForWake and WakeService.tick):
// (B) a parked worker's timed wake resumes the SAME engine session, delivers the wake's note and clears the park; (F) a parked worker holds no slot of the worker cap, an unpark at a full cap is refused, and a due wake at a full cap is deferred, kept and announced to the manager once.
// A retired worker's due wake being refused is b1-park-r3-reach.mjs: a wake_me filed through the worker's own MCP session while its engine still ignores the graceful stop (FAKE:IGNORE_INT) outlives the stop's wake cancellation. The pause-latched and merge-in-flight deferrals of a due park wake (K10, K11), the dropped-wake manager notice (K5, PLANTED) and the kill route (K9) are there too.
import { waitFor } from "../lib/client.mjs";
import { archived, awaited, eventsFor, rowOf, sameEngineFacts, stateOf, stopAndWait, wakesOf } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_WAKE_INTERVAL_MS: "5000" };
const CAP = (n) => ({ config: { orchestration: { maxConcurrentWorkers: n } } });
const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString();
const WAKE_NOTE = "[loom:park-wake] your timed park has ended — you were resumed with your context intact; continue where you left off.";

export default [
  S("worker-park-timed-wake-resumes-the-same-engine-session-delivers-its-note-and-clears-the-park", "a parked worker's timed wake boots the engine again on the same engine session id, hands it the park wake's note, files worker_unparked, leaves the wake consumed and the worker live, unparked and not archived, with no wake dropped", ["worker_park", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pw"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): timed wake worker");
    const engineId = (await c.sessionRow(w.id))?.engineSessionId;
    const boots = c.bootCount(w.id);
    const parked = await mgr.orch.call("worker_park", { workerSessionId: w.id, wakeAt: inSeconds(32) });
    c.eq("(setup) the worker is parked with its one wake", [parked.data?.parked, (await wakesOf(c, w.id)).map((x) => x.id)], [true, [parked.data?.wakeId]]);
    await waitFor(async () => (await rowOf(mgr, w.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 }).catch(() => null);
    c.eq("the park holds: process gone, parked, unarchived and no second boot", [(await rowOf(mgr, w.id))?.processState, (await rowOf(mgr, w.id))?.parked, await archived(c, w.id), c.bootCount(w.id)], ["exited", true, false, boots]);

    await waitFor(async () => (await eventsFor(c, w.id, "worker_unparked")).length === 1, { what: "the timed wake unparking the worker", timeoutMs: 120000 }).catch(() => null);
    const boot = await c.bootAfter(w.id, boots, { timeoutMs: 30000 }).catch(() => null);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("[loom:park-wake]")), { what: "the wake's note reaching the resumed engine", timeoutMs: 40000 }).catch(() => null);
    c.eq("the engine booted again on the same engine session: resume id, own id, no fork flag and the session row's id after the note", await sameEngineFacts(c, w.id, boot), [engineId, engineId, false, engineId]);
    c.eq("the wake's note reached the engine whole", c.promptsOf(w.id).filter((p) => p.includes("[loom:park-wake]")).map((p) => p.includes(WAKE_NOTE)), [true]);
    const row = await rowOf(mgr, w.id);
    c.eq("the row reads live and not parked with no park wake, the wake is consumed and the worker is not archived", [row?.processState, row?.parked, row?.parkedWakeAt, (await wakesOf(c, w.id)).length, await archived(c, w.id)], ["live", false, null, 0, false]);
    c.eq("the park and its end are the only park events, the end naming a resume, and no retirement or dropped wake exists", [(await eventsFor(c, w.id)).map((e) => [e.kind, e.detail?.reason ?? null]).sort(), ((await c.api.get(`/api/orchestration/events?kinds=wake_dropped`)).json ?? []).filter((e) => e.managerSessionId === w.id).length], [[["worker_parked", null], ["worker_unparked", "resume"]], 0]);
  }, { own: true, env: ENV }),

  S("worker-park-holds-no-cap-slot-and-a-due-wake-at-a-full-cap-is-deferred-kept-and-announced-to-the-manager-once-until-a-slot-frees", "with a worker cap of one a parked worker holds no slot so a second worker spawns, worker_unpark of the parked one is refused cap-full with the capacity and changes nothing, its due timed wake is deferred with one worker_park_wake_deferred event and one manager notice however many ticks follow, its wake is kept, and once the other worker is stopped the next tick resumes it on the same engine session", ["worker_park", "worker_unpark", "worker_stop", "worker_spawn", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pc"), CAP(1)));
    const p = await idleWorker(c, mgr, "feat(judge): parked at a full cap");
    const engineId = (await c.sessionRow(p.id))?.engineSessionId;
    const wakeAt = inSeconds(55);
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, wakeAt });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    const tasks = c.mcp(mgr.sess, "loom-tasks");
    await tasks.init();
    const anchor = await tasks.call("wake_me", { wakeAt: new Date(new Date(parked.data.wakeAt).getTime() + 15000).toISOString(), note: "judge tick anchor" });
    c.check("(setup) the manager holds a later wake that proves a tick ran after the deferral", !anchor.isError, JSON.stringify(anchor.data));
    await waitFor(async () => (await rowOf(mgr, p.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 }).catch(() => null);

    const f = await idleWorker(c, mgr, "feat(judge): fills the one slot");
    c.check("(setup) the cap-one worker spawned while the other is parked, and the park wake is not yet due", (await rowOf(mgr, f.id))?.processState === "live" && Date.now() < new Date(parked.data.wakeAt).getTime() - 8000);
    const state = await stateOf(c, mgr, p.id);
    const refused = await mgr.orch.call("worker_unpark", { workerSessionId: p.id });
    c.eq("worker_unpark at the full cap is refused cap-full with the capacity, whole, and changes nothing", [refused.isError, refused.data, await stateOf(c, mgr, p.id)], [false, { resumed: false, refused: true, reason: "cap-full", message: "worker concurrency cap reached (1); retry when a slot frees (a resume is not queued)", capacity: { cap: 1, live: 1, inFlight: 0, free: 0 } }, state]);

    await waitFor(async () => (await eventsFor(c, p.id, "worker_park_wake_deferred")).length >= 1, { what: "the due wake deferred at the full cap", timeoutMs: 120000 }).catch(() => null);
    await awaited(c, "the manager's own later wake fired, so a tick ran after the deferral", waitFor(async () => ((await c.api.get(`/api/orchestration/events?kinds=wake_fired`)).json ?? []).some((e) => e.managerSessionId === mgr.sess.id), { what: "a later tick firing the manager's own wake", timeoutMs: 60000 }));
    await waitFor(() => c.promptsOf(mgr.sess.id).some((x) => x.includes("[loom:park-wake-deferred]")), { what: "the deferral notice reaching the manager", timeoutMs: 40000 }).catch(() => null);
    const deferred = await eventsFor(c, p.id, "worker_park_wake_deferred");
    c.eq("exactly one deferral event names the full cap, and the deferred worker is still parked and exited", [deferred.map((e) => e.detail), (await rowOf(mgr, p.id))?.processState, (await rowOf(mgr, p.id))?.parked], [[{ phase: "cap_full", cap: 1, live: 1 }], "exited", true]);
    c.eq("the wake is kept as the same wake, and exactly one deferral notice reached the manager", [(await wakesOf(c, p.id)).map((x) => x.id), c.promptsOf(mgr.sess.id).filter((x) => x.includes(`[loom:park-wake-deferred] parked worker ${p.id}`)).length], [[parked.data.wakeId], 1]);

    const boots = c.bootCount(p.id);
    await stopAndWait(c, mgr, f);
    await waitFor(async () => (await eventsFor(c, p.id, "worker_unparked")).length === 1, { what: "the deferred wake resuming the worker once the slot freed", timeoutMs: 60000 }).catch(() => null);
    const boot = await c.bootAfter(p.id, boots, { timeoutMs: 30000 }).catch(() => null);
    c.eq("the deferred wake resumed the same engine session, unparked, with its wake consumed", [boot?.resumeId, (await rowOf(mgr, p.id))?.parked, (await wakesOf(c, p.id)).length], [engineId, false, 0]);
  }, { own: true, env: ENV }),
];
