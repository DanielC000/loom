// B1 park round 2, the park and resume refusals of section D and E that round 1 left out (TS test worker-park-and-resume sections D, E and K13; reference sessions/service.ts parkRefusal, resumeWorkerForManager):
// a worker_park with unconsumed manager direction queued, with a merge_batch it is a candidate of in flight, or with ten pending wakes is refused whole and changes nothing; a worker_resume of a stopped worker whose merge gate is held is refused merge-in-flight.
// The queued direction is reached by rate-limiting the worker through the engine's own StopFailure hook (the drain holds while rate-limited); the batch gate is held by a gate command that waits for a release file.
import { postHook, waitFor } from "../lib/client.mjs";
import { doneWorker, fixture, gitOk, holdGate, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { idleWorker, queueOf } from "../lib/idle.mjs";
import { stateOf, stopAndWait, wakesOf } from "../lib/park.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";
import { S } from "../lib/runner.mjs";

const CAP = { config: { orchestration: { maxConcurrentWorkers: 6 } } };
const refusal = (reason, message) => ({ parked: false, refused: true, reason, message });
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

export default [
  S("worker-park-is-refused-while-manager-direction-is-queued-for-the-worker-and-nothing-changes", "worker_park of an idle worker that holds a queued worker_message (its engine is rate-limited, so the drain holds) is refused queued-direction, whole, naming the drain, and leaves the worker live with its queue, wakes and events as they were", ["worker_park", "worker_message", "GET /api/sessions/:id/queue", "GET /api/sessions/:id/wakes"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pq"), CAP));
    const w = await idleWorker(c, mgr, "feat(judge): park with queued direction");
    c.status("(setup) the worker's engine reports a usage cap an hour out", await postHook(c.daemon, w.id, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: Math.floor(Date.now() / 1000) + 3600 }, c.hookToken({ boot: () => c.bootOf(w.id) })), 200);
    await waitFor(async () => !!(await c.sessionRow(w.id)).rateLimitedUntil, { what: `worker ${w.id} rate-limited`, timeoutMs: 20000 });
    const sent = await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "judge queued direction" });
    await waitFor(async () => (await queueOf(c, w.id)).length >= 1, { what: "the manager's message held in the worker's queue", timeoutMs: 20000 });
    c.eq("(setup) the message is queued, not delivered", [sent.isError, (await queueOf(c, w.id)).length, c.promptsOf(w.id).some((p) => p.includes("judge queued direction"))], [false, 1, false]);
    const state = await stateOf(c, mgr, w.id);
    const queue = await queueOf(c, w.id);
    const r = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("the park is refused queued-direction, whole, and changes nothing, queue included", [r.isError, r.data, await stateOf(c, mgr, w.id), await queueOf(c, w.id)], [false, refusal("queued-direction", "the worker has queued, unconsumed direction; let it drain and act on it first"), state, queue]);
  }, { own: true }),

  S("worker-park-is-refused-while-a-merge-batch-the-worker-is-a-candidate-of-is-in-flight-and-the-batch-lands-both-branches", "worker_park of an idle candidate of a merge_batch whose gate is held is refused merge-in-flight, whole, and changes nothing, and the batch still lands both candidates once its gate is released", ["worker_park", "merge_batch", "worker_report"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so two candidates can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const hold = holdGate(c);
    c.status("install the holding gate", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    const a = await doneWorker(c, f.mgr, { "park-a.txt": "a\n" }, "feat(judge): park batch a");
    const b = await doneWorker(c, f.mgr, { "park-b.txt": "b\n" }, "feat(judge): park batch b");
    const landing = batchResultOfLanded(f.mgr.orch, [a.id, b.id]);
    landing.catch(() => null);
    c.onDone(async () => { hold.release(); await landing.catch(() => null); });
    await waitFor(() => hold.runs() >= 1, { what: "the batch's gate running", timeoutMs: 120000 });
    const state = await stateOf(c, f.mgr, a.id);
    const r = await f.mgr.orch.call("worker_park", { workerSessionId: a.id, minutes: 1000 });
    c.eq("the park of a candidate is refused merge-in-flight, whole, and changes nothing", [r.isError, r.data, await stateOf(c, f.mgr, a.id)], [false, refusal("merge-in-flight", "a merge for this worker's task is in flight; park after it settles"), state]);
    hold.release();
    const landed = (await landing).data;
    c.eq("the refusal left the batch alone: it landed both candidates", [landed?.ok, (landed?.landed ?? []).length], [true, 2]);
  }),

  S("worker-resume-of-a-stopped-worker-is-refused-while-its-merge-gate-is-held", "worker_resume of a worker that was stopped while its worker_merge_confirm gate is held is refused merge-in-flight, whole, and changes nothing", ["worker_resume", "worker_stop", "worker_merge", "worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c, 0);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command, maxConcurrentWorkers: 6 }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const w = await idleWorker(c, f.mgr, "feat(judge): resume during a merge");
    c.commitIn(w.worktreePath, "resume-merge.txt", "x\n", "feat(judge): resume during a merge work");
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
    pending = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
    pending.catch(() => null);
    await waitFor(async () => (await c.sessionRow(w.id))?.pendingMerge?.state === "running", { what: "the merge op running on the worker's row", timeoutMs: 25000 });
    const stopped = await stopAndWait(c, f.mgr, w);
    c.check("(setup) the worker was stopped while its merge gate is held", !stopped.isError && !stopped.data?.error, JSON.stringify(stopped.data));
    const state = await stateOf(c, f.mgr, w.id);
    const r = await f.mgr.orch.call("worker_resume", { workerSessionId: w.id });
    c.eq("the resume is refused merge-in-flight, whole, and changes nothing", [r.isError, r.data, await stateOf(c, f.mgr, w.id)], [false, { resumed: false, refused: true, reason: "merge-in-flight", message: "a merge or gate for that worker's task is in flight; retry after it settles" }, state]);
  }),

  S("worker-park-at-the-pending-wake-maximum-is-refused-too-many-wakes-and-changes-nothing", "worker_park of an idle worker that already holds ten pending wakes is refused too-many-wakes, whole, naming wake_cancel, and files no wake and no event, and the same worker parks once one wake is cancelled", ["worker_park", "wake_me", "wake_cancel", "GET /api/sessions/:id/wakes"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("pm"), CAP));
    const w = await idleWorker(c, mgr, "feat(judge): park at the wake maximum");
    const tasks = await w.mcp("loom-tasks");
    for (let i = 0; i < 10; i++) c.check(`(setup) wake ${i + 1} of ten is scheduled`, !(await tasks.call("wake_me", { minutes: 600 + i, note: `judge wake ${i}` })).isError);
    c.eq("(setup) the worker holds ten wakes", (await wakesOf(c, w.id)).length, 10);
    const state = await stateOf(c, mgr, w.id);
    const r = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.eq("the park is refused too-many-wakes, whole, and changes nothing", [r.isError, r.data, await stateOf(c, mgr, w.id)], [false, refusal("too-many-wakes", "the worker already has the maximum number of pending wakes; cancel one (wake_cancel) before parking, since a park always files its own wake"), state]);
    const first = (await wakesOf(c, w.id))[0];
    c.check("(setup) one wake is cancelled", !(await tasks.call("wake_cancel", { wakeId: first.id })).isError);
    c.eq("(control) the same worker parks once a wake is cancelled", (await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 10 })).data?.parked, true);
  }),
];
