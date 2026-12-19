// B1 park round 1, sections A and C of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts parkWorker/parkCore/resumeWorkerForManager):
// (A) a manager parks an idle worker: the process goes, the session is neither retired nor archived and keeps its wake, a second park is idempotent; worker_stop is the retiring control.
// (C) worker_unpark resumes the parked worker as the same engine session, cancels the park's own wake and delivers the nudge; a second unpark and an unpark of a stopped worker are refused and change nothing.
import { waitFor } from "../lib/client.mjs";
import { archived, eventsFor, parkAndWait, rowOf, sameEngineFacts, stateOf, stopAndWait, wakesOf } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const CAP2 = { config: { orchestration: { maxConcurrentWorkers: 4 } } };
const isoWake = (s) => typeof s === "string" && new Date(s).toISOString() === s;

export default [
  S("worker-park-stops-the-process-keeps-the-session-unretired-with-its-wake-and-a-second-park-is-idempotent-while-stop-retires", "a manager's worker_park of an idle worker answers parked with the wake it filed, the worker's process exits, the worker_list row reads parked with that wake time, no worker_retired event is filed, the session is not archived and its wake is kept; a second park answers alreadyParked with the same wake and files nothing, while worker_stop of another worker retires it, cancels its wake and archives it", ["worker_park", "worker_stop", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pk"), CAP2));
    const w = await idleWorker(c, mgr, "feat(judge): parked worker");
    const before = await rowOf(mgr, w.id);
    c.eq("(setup) the live worker's row reads not parked, with no park wake", [before?.processState, before?.parked, before?.parkedWakeAt], ["live", false, null]);
    const engineBefore = (await c.sessionRow(w.id))?.engineSessionId;

    const r = await parkAndWait(c, mgr, w);
    const wakes = await wakesOf(c, w.id);
    c.eq("worker_park answers parked with the id, the wake it filed and the wake's own time, and no refusal flag", [r.isError, Object.keys(r.data).sort(), r.data.parked, r.data.workerSessionId, wakes.length === 1 && r.data.wakeId === wakes[0].id, wakes.length === 1 && r.data.wakeAt === wakes[0].wakeAt, isoWake(r.data.wakeAt)], [false, ["parked", "wakeAt", "wakeId", "workerSessionId"], true, w.id, true, true, true]);
    const row = await rowOf(mgr, w.id);
    c.eq("the worker_list row reads exited and parked, with the park wake's time", [row?.processState, row?.parked, row?.parkedWakeAt], ["exited", true, r.data.wakeAt]);
    c.eq("the park is not a retirement: no worker_retired event, one worker_parked event naming the manager as the source, the wake and its time", [(await eventsFor(c, w.id, "worker_retired")).length, (await eventsFor(c, w.id, "worker_parked")).map((e) => e.detail)], [0, [{ source: "manager", wakeId: r.data.wakeId, wakeAt: r.data.wakeAt }]]);
    c.eq("the parked worker is not archived, keeps its one wake and keeps its engine session id", [await archived(c, w.id), (await wakesOf(c, w.id)).length, (await c.sessionRow(w.id))?.engineSessionId], [false, 1, engineBefore]);

    const again = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1200 });
    c.eq("a second park answers alreadyParked with the first wake, and files no second wake and no second event", [again.data, (await wakesOf(c, w.id)).length, (await eventsFor(c, w.id, "worker_parked")).length], [{ parked: true, alreadyParked: true, workerSessionId: w.id, wakeId: r.data.wakeId, wakeAt: r.data.wakeAt }, 1, 1]);

    const stopped = await idleWorker(c, mgr, "feat(judge): stopped control worker");
    c.check("(control setup) the second worker is told to hold a wake of its own", !(await (await stopped.mcp("loom-tasks")).call("wake_me", { minutes: 600, note: "control wake" })).isError);
    c.eq("(control setup) the control worker holds that wake", (await wakesOf(c, stopped.id)).length, 1);
    await stopAndWait(c, mgr, stopped);
    c.eq("the control: worker_stop retires the worker, archives it, cancels its wake and files no park event", [(await eventsFor(c, stopped.id, "worker_retired")).length, await archived(c, stopped.id), (await wakesOf(c, stopped.id)).length, (await eventsFor(c, stopped.id, "worker_parked")).length], [1, true, 0, 0]);
  }),

  S("worker-unpark-resumes-the-same-engine-session-cancels-the-park-wake-and-queues-the-nudge-and-a-second-unpark-or-an-unpark-of-a-stopped-worker-is-refused", "worker_unpark of a parked worker answers resumed with its engine session id, task, branch and worktree, wasParked true and nudgeQueued true, boots the engine again on the same engine session id, delivers the nudge text, cancels the park wake and files worker_unparked; a second unpark is refused already-live and an unpark of a stopped worker is refused not-parked, each with nothing changed", ["worker_park", "worker_unpark", "worker_stop", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("up"), CAP2));
    const w = await idleWorker(c, mgr, "feat(judge): unparked worker");
    const engineId = (await c.sessionRow(w.id))?.engineSessionId;
    const parked = await parkAndWait(c, mgr, w);
    c.check("(setup) the worker is parked with one wake", parked.data?.parked === true && (await wakesOf(c, w.id)).length === 1);
    const boots = c.bootCount(w.id);

    const r = await mgr.orch.call("worker_unpark", { workerSessionId: w.id, text: "judge unpark nudge" });
    const boot = await c.bootAfter(w.id, boots, { timeoutMs: 20000 }).catch(() => null);
    c.eq("worker_unpark answers resumed, naming the engine session, task, branch and worktree, parked and not retired, the nudge queued and the capacity", [r.isError, r.data, boot?.resumeId], [false, { resumed: true, workerSessionId: w.id, engineSessionId: engineId, taskId: w.task.id, branch: w.branch, worktreePath: w.worktreePath, wasParked: true, wasRetired: false, nudgeQueued: true, capacity: { cap: 4, live: 1, inFlight: 0, free: 3 } }, engineId]);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("judge unpark nudge")), { what: "the nudge text reaching the resumed engine", timeoutMs: 40000 });
    c.eq("the nudge reached the resumed engine with the manager tag", c.promptsOf(w.id).filter((p) => p.includes("judge unpark nudge")).map((p) => p.includes("[loom:from-manager] judge unpark nudge")), [true]);
    c.eq("the resumed engine is the same engine session: resume id, own id, no fork flag and the session row's id after the nudge", await sameEngineFacts(c, w.id, boot), [engineId, engineId, false, engineId]);
    const row = await rowOf(mgr, w.id);
    c.eq("the row reads live and not parked, the park wake is gone and one worker_unparked event names the resume", [row?.processState, row?.parked, row?.parkedWakeAt, (await wakesOf(c, w.id)).length, (await eventsFor(c, w.id, "worker_unparked")).map((e) => e.detail)], ["live", false, null, 0, [{ reason: "resume" }]]);
    c.eq("no retirement event was filed or lifted by an unpark", [(await eventsFor(c, w.id, "worker_retired")).length, (await eventsFor(c, w.id, "worker_retirement_lifted")).length], [0, 0]);

    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the resumed worker idle again", timeoutMs: 40000 });
    const live = await stateOf(c, mgr, w.id);
    const second = await mgr.orch.call("worker_unpark", { workerSessionId: w.id });
    c.eq("a second unpark is refused already-live, whole, and changes nothing", [second.isError, second.data, await stateOf(c, mgr, w.id)], [false, { resumed: false, refused: true, reason: "already-live", message: "that worker is already live" }, live]);

    const other = await idleWorker(c, mgr, "feat(judge): stopped not parked");
    await stopAndWait(c, mgr, other);
    const stoppedState = await stateOf(c, mgr, other.id);
    const wrong = await mgr.orch.call("worker_unpark", { workerSessionId: other.id });
    c.eq("the control: an unpark of a stopped worker is refused not-parked, whole, names worker_resume and changes nothing", [wrong.isError, wrong.data, await stateOf(c, mgr, other.id)], [false, { resumed: false, refused: true, reason: "not-parked", message: "that worker is not parked (use worker_resume for a worker you stopped)" }, stoppedState]);
  }),
];
