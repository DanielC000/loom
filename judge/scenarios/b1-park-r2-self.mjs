// B1 park round 2, section J of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts parkSelf and runPendingSelfPark):
// a worker's own park_me needs a wake, schedules it at once and parks only when its turn ends; a refusal at the call leaves nothing scheduled and a refusal at the idle edge leaves the worker live with its wake and a deferral event.
// The park_me too-many-wakes refusal (K13 for park_me) is in b1-park-r3-reach.mjs; its worker_park twin is in b1-park-r2-refusals.mjs.
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { archived, eventsFor, rowOf, stateOf, wakesOf } from "../lib/park.mjs";
import { S } from "../lib/runner.mjs";

const CAP = { config: { orchestration: { maxConcurrentWorkers: 6 } } };
const sleepTurn = async (c, id, ms) => {
  c.status("(setup) the worker is given a long turn", await c.api.post(`/api/sessions/${id}/input`, { text: `FAKE:SLEEP ${ms}` }), 200);
  await waitFor(async () => (await c.sessionRow(id))?.busy === true, { what: `worker ${id} busy` });
};

export default [
  S("worker-park-me-needs-a-wake-schedules-it-at-once-and-parks-the-worker-only-when-its-turn-ends", "a worker's park_me without a wake is an error that schedules nothing, with a wake answers parkScheduled with the wake and leaves the worker live and unparked while its turn runs, and once that turn ends parks it (process gone, parked by itself, wake kept with the worker's own note)", ["park_me", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("ps"), CAP));
    const w = await idleWorker(c, mgr, "feat(judge): parks itself");
    const orch = await w.mcp();
    const before = await stateOf(c, mgr, w.id);
    const none = await orch.call("park_me", {});
    c.eq("park_me with no minutes and no wakeAt is an error, whole, and schedules nothing", [none.isError, none.data, await stateOf(c, mgr, w.id)], [false, { error: "provide exactly one of minutes or wakeAt" }, before]);

    await sleepTurn(c, w.id, 9000);
    const r = await orch.call("park_me", { minutes: 1000, note: "round 3: check the state file" });
    const midTurn = { busy: (await c.sessionRow(w.id))?.busy, row: await rowOf(mgr, w.id), parked: (await eventsFor(c, w.id, "worker_parked")).length };
    const wakes = await wakesOf(c, w.id);
    c.eq("park_me answers parkScheduled with the wake it filed and the wake's own time", [r.isError, Object.keys(r.data).sort(), r.data.parkScheduled, wakes.length === 1 && r.data.wakeId === wakes[0].id, wakes.length === 1 && r.data.wakeAt === wakes[0].wakeAt], [false, ["parkScheduled", "wakeAt", "wakeId"], true, true, true]);
    c.eq("while the turn still runs the worker is live, not parked and has filed no park event", [midTurn.busy, midTurn.row?.processState, midTurn.row?.parked, midTurn.parked], [true, "live", false, 0]);

    await waitFor(async () => (await eventsFor(c, w.id, "worker_parked")).length === 1, { what: "the park at the turn's end", timeoutMs: 60000 });
    await waitFor(async () => (await rowOf(mgr, w.id))?.processState === "exited", { what: "the parked worker's process gone", timeoutMs: 30000 });
    const row = await rowOf(mgr, w.id);
    c.eq("at the idle edge the worker parked itself: exited, parked with its wake's time, the event naming itself, unarchived, its wake kept with its own note", [row?.processState, row?.parked, row?.parkedWakeAt, (await eventsFor(c, w.id, "worker_parked")).map((e) => e.detail), await archived(c, w.id), (await wakesOf(c, w.id)).map((x) => [x.id, x.note])], ["exited", true, r.data.wakeAt, [{ source: "self", wakeId: r.data.wakeId, wakeAt: r.data.wakeAt }], false, [[r.data.wakeId, "round 3: check the state file"]]]);
  }),

  S("worker-park-me-with-manager-direction-queued-is-refused-at-the-call-and-a-gate-at-the-turn-end-leaves-the-worker-live-with-its-wake", "a worker's park_me while a manager message waits in its queue is refused queued-direction with nothing scheduled, and a park_me whose worker then starts a gate self-check that is still running when the turn ends is not parked at the edge: it stays live and keeps its wake, and one worker_park_wake_deferred event names the refused park", ["park_me", "worker_message", "run_gate", "GET /api/sessions/:id/queue", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pg"), CAP));
    const hold = holdUntil(c, 0);
    c.status("(setup) a gate command that holds until released", await setCfg(c, mgr.p, { gateCommand: hold.command }), 200);
    c.onDone(async () => { hold.release(); });
    const q = await idleWorker(c, mgr, "feat(judge): park_me with queued direction");
    await sleepTurn(c, q.id, 9000);
    const sent = await mgr.orch.call("worker_message", { workerSessionId: q.id, text: "judge direction while busy" });
    c.check("(setup) the manager's message is accepted", !sent.isError, JSON.stringify(sent.data));
    const queued = await stateOf(c, mgr, q.id);
    const refused = await (await q.mcp()).call("park_me", { minutes: 1000 });
    c.eq("park_me with direction queued is refused queued-direction, whole, and schedules nothing", [refused.isError, refused.data, await stateOf(c, mgr, q.id)], [false, { parkScheduled: false, refused: true, reason: "queued-direction", message: "the worker has queued, unconsumed direction; let it drain and act on it first" }, queued]);

    const g = await idleWorker(c, mgr, "feat(judge): park_me then a gate");
    const orch = await g.mcp();
    await sleepTurn(c, g.id, 25000);
    const scheduled = await orch.call("park_me", { minutes: 1000, note: "judge edge wake" });
    c.check("(setup) the park is scheduled for the turn's end", scheduled.data?.parkScheduled === true, JSON.stringify(scheduled.data));
    const started = await orch.call("run_gate", {});
    c.eq("(setup) the worker's gate self-check is running and the turn is still on", [started.data?.status, (await c.sessionRow(g.id))?.busy], ["pending", true]);
    await waitFor(async () => (await eventsFor(c, g.id, "worker_park_wake_deferred")).length === 1, { what: "the refused park at the turn's end", timeoutMs: 60000 }).catch(() => null);
    const row = await rowOf(mgr, g.id);
    c.eq("the park was refused at the idle edge: one deferral event names the gate, the worker is live and not parked, and its wake is kept", [(await eventsFor(c, g.id, "worker_park_wake_deferred")).map((e) => e.detail), row?.processState, row?.parked, (await eventsFor(c, g.id, "worker_parked")).length, (await wakesOf(c, g.id)).map((x) => x.id)], [[{ phase: "self_park_refused", reason: "gate-in-flight" }], "live", false, 0, [scheduled.data.wakeId]]);
  }),
];
