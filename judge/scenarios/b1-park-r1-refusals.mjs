// B1 park round 1, section D of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts parkRefusal/insertParkWake/parkWorker):
// every way a manager's worker_park is refused leaves the worker exactly as it was, and the same worker parks once the condition is gone.
import { waitFor } from "../lib/client.mjs";
import { holdUntil, parkedOnGate } from "../lib/gate-park.mjs";
import { calm, idleWorker } from "../lib/idle.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";
import { eventsFor, rowOf, stateOf, stopAndWait, wakesOf } from "../lib/park.mjs";
import { S } from "../lib/runner.mjs";

const CAP4 = { config: { orchestration: { maxConcurrentWorkers: 4 } } };
const refusal = (reason, message) => ({ parked: false, refused: true, reason, message });

export default [
  S("worker-park-refusals-leave-the-worker-untouched-for-another-managers-worker-a-busy-worker-a-stopped-worker-and-every-bad-wake-window", "worker_park refuses a worker of another manager with not your worker, a mid-turn worker with busy, a stopped worker with retired, and every bad wake window with an error, whole and with nothing changed: the worker stays live, files no event and no wake, and the busy worker parks once its turn is over", ["worker_park", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project(c.uniq("pr"), CAP4);
    const mgr = await c.manager(p);
    const other = { orch: c.mcp(await c.session((await c.agent(p.id, c.uniq("mgr2"))).id, "manager"), "loom-orchestration") };
    await other.orch.init();
    const w = await idleWorker(c, mgr, "feat(judge): park refusals");
    const idle = await stateOf(c, mgr, w.id);
    c.eq("(setup) the idle worker is live, not parked and holds no wake", [idle.processState, idle.parked, idle.wakes.length, idle.events.length], ["live", false, 0, 0]);

    const foreign = await other.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("another manager's park is an error, whole, and changes nothing", [foreign.isError, foreign.data, await stateOf(c, mgr, w.id)], [false, { error: "not your worker" }, idle]);

    for (const [label, args, error] of [
      ["both minutes and wakeAt", { minutes: 10, wakeAt: new Date(Date.now() + 3600000).toISOString() }, "provide exactly one of minutes or wakeAt"],
      ["a window under thirty seconds", { minutes: 0.1 }, "a park wake must be at least 30s out"],
      ["a window over a day", { minutes: 1500 }, "a park wake must be within 86400s (~24h)"],
      ["a wakeAt that is no timestamp", { wakeAt: "next tuesday" }, "wakeAt must be a valid ISO timestamp"],
    ]) {
      const r = await mgr.orch.call("worker_park", { workerSessionId: w.id, ...args });
      c.eq(`(${label}) the park is an error, whole, and changes nothing`, [r.isError, r.data, await stateOf(c, mgr, w.id)], [false, { error }, idle]);
    }

    c.status("(setup) the worker is given a long turn", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 12000" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id))?.busy === true, { what: "the worker busy" });
    const busyState = await stateOf(c, mgr, w.id);
    const busy = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("(busy setup) the worker was still mid-turn when the park was asked", (await c.sessionRow(w.id))?.busy, true);
    c.eq("a park of a mid-turn worker is refused busy, whole, and changes nothing", [busy.isError, busy.data, await stateOf(c, mgr, w.id)], [false, refusal("busy", "the worker is mid-turn; wait for it to go idle (or worker_redirect it first), or have it call park_me"), busyState]);

    await calm(c, w.id);
    const ok = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("(control) the same worker, idle and with nothing else in flight, parks", [ok.data?.parked, ok.data?.alreadyParked], [true, undefined]);
    await waitFor(async () => (await rowOf(mgr, w.id))?.processState === "exited", { what: "the control worker parked", timeoutMs: 30000 }).catch(() => null);

    const stopped = await idleWorker(c, mgr, "feat(judge): park of a stopped worker");
    await stopAndWait(c, mgr, stopped);
    const stoppedState = await stateOf(c, mgr, stopped.id);
    const ret = await mgr.orch.call("worker_park", { workerSessionId: stopped.id, minutes: 1000 });
    c.eq("a park of a stopped worker is refused retired, whole, naming worker_resume, and changes nothing", [ret.isError, ret.data, await stateOf(c, mgr, stopped.id)], [false, refusal("retired", "this worker was stopped (retired); worker_resume brings it back, a park does not apply"), stoppedState]);
  }),

  S("worker-park-is-refused-while-the-worker-has-a-gate-self-check-running-and-the-gate-and-both-its-wakes-are-left-alone", "worker_park of an idle worker whose run_gate self-check is still running is refused gate-in-flight, whole, and cancels neither the gate nor either of the worker's wakes; once the gate has settled the same worker parks", ["worker_park", "run_gate", "wake_me", "GET /api/gates/active", "GET /api/sessions/:id/wakes"], async (c) => {
    const { mgr, w, hold } = await parkedOnGate(c, "feat(judge): park during a gate");
    const state = await stateOf(c, mgr, w.id);
    const r = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("the park is refused gate-in-flight, whole, naming a self-check or a merge", [r.isError, r.data], [false, refusal("gate-in-flight", "a gate run (self-check or merge) is live for this worker; park after it settles")]);
    c.eq("the refusal changed nothing: the gate is still running, both wakes are pending and no park event exists", [(await c.api.get("/api/gates/active")).json.gates.some((g) => g.sessionId === w.id && g.phase === "running"), await stateOf(c, mgr, w.id)], [true, state]);
    hold.release();
    await waitFor(async () => !(await c.api.get("/api/gates/active")).json.gates.some((g) => g.sessionId === w.id), { what: "the gate settled", timeoutMs: 40000 });
    await calm(c, w.id);
    const ok = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("(control) once the gate has settled the same worker parks, with its own wake pending", [ok.data?.parked, (await wakesOf(c, w.id)).some((x) => x.id === ok.data?.wakeId)], [true, true]);
  }),

  S("worker-park-is-refused-while-the-workers-merge-gate-is-running-and-the-merge-is-left-alone", "worker_park of an idle worker whose merge confirm is waiting on a running gate is refused gate-in-flight, whole, and leaves the merge running and the worker as it was", ["worker_park", "worker_merge", "worker_merge_confirm", "worker_list"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c, 0);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const w = await idleWorker(c, f.mgr, "feat(judge): park during a merge");
    c.commitIn(w.worktreePath, "park-merge.txt", "x\n", "feat(judge): park during a merge work");
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
    pending = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
    pending.catch(() => null);
    await waitFor(async () => (await c.sessionRow(w.id))?.pendingMerge?.state === "running", { what: "the merge op running on the worker's row", timeoutMs: 25000 });
    const state = await stateOf(c, f.mgr, w.id);
    const r = await f.mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("the park is refused gate-in-flight, whole, and changes nothing", [r.isError, r.data, await stateOf(c, f.mgr, w.id)], [false, refusal("gate-in-flight", "a gate run (self-check or merge) is live for this worker; park after it settles"), state]);
    c.eq("the refusal left the merge running", (await c.sessionRow(w.id))?.pendingMerge?.state, "running");
  }),
];
