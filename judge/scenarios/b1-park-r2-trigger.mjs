// B1 park round 2, section E's control of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts resume(), the retirement refusal that only the narrow liftWorkerRetirement of worker_resume skips):
// an AUTOMATIC resume of a stopped worker stays refused. The black-box door is an event trigger wake (event-triggers.ts resolveWakeDeliveryTarget -> resume() with no lift); the control is the same trigger aimed at a parked, un-retired worker, which it resumes.
// NOT covered: a boot-time or crash-recovery resume of a stopped worker (crash-orphan derivation skips an archived row before the bar is read, so that door cannot discriminate), and a due timed wake (a worker_stop cancels every wake of the worker).
import { waitFor } from "../lib/client.mjs";
import { archived, eventsFor, rowOf, sameEngineFacts, stateOf, stopAndWait } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const TICK_MS = 100000;
const firedFor = async (c, triggerId) => ((await c.api.get("/api/orchestration/events?kinds=event_trigger_fired")).json ?? []).filter((e) => e.detail?.eventTriggerId === triggerId);
const triggerOn = async (c, targetSessionId) => (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", targetSessionId })).json;
const handled = (c, id) => waitFor(async () => (await c.api.get("/api/event-triggers")).json.find((t) => t.id === id)?.lastFiredAt, { what: `trigger ${id.slice(0, 8)} stamped as handled`, timeoutMs: TICK_MS });

export default [
  S("worker-an-automatic-resume-through-an-event-trigger-wake-is-refused-for-a-stopped-worker-and-resumes-a-parked-one", "an event trigger wake aimed at a stopped worker fires nothing, boots no engine, files no lift and leaves it archived and exited, while the same trigger aimed at a parked worker resumes it as the same engine session and ends its park", ["POST /api/event-triggers", "GET /api/event-triggers", "worker_stop", "worker_park", "worker_report", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("tg"), { config: { orchestration: { maxConcurrentWorkers: 6 } } }));
    const stopped = await idleWorker(c, mgr, "feat(judge): stopped trigger target");
    const parked = await idleWorker(c, mgr, "feat(judge): parked trigger target");
    const reporter = await idleWorker(c, mgr, "feat(judge): reporting worker");
    const engineId = (await c.sessionRow(parked.id))?.engineSessionId;
    await stopAndWait(c, mgr, stopped);
    c.check("(setup) the second worker is parked", (await mgr.orch.call("worker_park", { workerSessionId: parked.id, minutes: 600 })).data?.parked === true);
    await waitFor(async () => (await rowOf(mgr, parked.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 });
    c.eq("(setup) the stopped worker is retired and archived, the parked one is parked and not retired", [await archived(c, stopped.id), (await eventsFor(c, stopped.id, "worker_retired")).length, (await rowOf(mgr, parked.id))?.parked, (await eventsFor(c, parked.id, "worker_retired")).length], [true, 1, true, 0]);

    const toStopped = await triggerOn(c, stopped.id);
    const toParked = await triggerOn(c, parked.id);
    c.check("(setup) both triggers are created", !!toStopped?.id && !!toParked?.id, JSON.stringify([toStopped, toParked]));
    const state = await stateOf(c, mgr, stopped.id);
    const parkedBoots = c.bootCount(parked.id);
    const r = await (await reporter.mcp()).call("worker_report", { status: "progress", summary: "a report that fires the triggers" });
    c.check("(setup) the report is accepted", !r.data?.error, JSON.stringify(r.data).slice(0, 200));

    await waitFor(async () => (await firedFor(c, toParked.id)).length === 1, { what: "the trigger aimed at the parked worker fired", timeoutMs: TICK_MS });
    const stamp = await handled(c, toStopped.id).catch(() => null);
    c.check("the tick handled the trigger aimed at the stopped worker (its fired stamp is set)", !!stamp, String(stamp));
    const boot = await c.bootAfter(parked.id, parkedBoots, { timeoutMs: 40000 });
    c.eq("the parked worker was resumed by its trigger as the same engine session and is no longer parked", [...(await sameEngineFacts(c, parked.id, boot)), (await rowOf(mgr, parked.id))?.parked, (await eventsFor(c, parked.id, "worker_unparked")).length], [engineId, engineId, false, engineId, false, 1]);
    c.eq("the stopped worker's trigger fired nothing, the worker booted no engine, filed no lift and is as it was: exited, archived and retired", [(await firedFor(c, toStopped.id)).length, await stateOf(c, mgr, stopped.id), (await eventsFor(c, stopped.id, "worker_retirement_lifted")).length], [0, state, 0]);
  }, { own: true }),
];
