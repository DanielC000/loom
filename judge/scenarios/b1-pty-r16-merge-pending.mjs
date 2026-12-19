// B1 pty round 16 (TS test merge-reuse-idle-nudge-purge, L228, L229-L230 and L233-L234, the queued half): a manager asleep in a turn holds the idle notice of each worker that went idle after a progress report as a QUEUED message.
// The notice of a worker whose branch then lands must leave the manager's queue (it would drain after the merge claiming the worker still awaits a reply); a sibling's queued notice must stay.
// Round 15's merge-reuse scenario reaches only the held FYI half of the purge, because a worker idle while its merge is in flight draws an FYI copy; here both notices are drawn before the confirm.
import { waitFor } from "../lib/client.mjs";
import { confirm, fixture, setCfg } from "../lib/fsgit.mjs";
import { holdManager, idleSpans, idleWorker, queueOf, report } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const committed = async (c, mgr, name) => {
  const w = await idleWorker(c, mgr, `feat(judge): ${name}`);
  c.commitIn(w.worktreePath, `${name}.txt`, "x\n", `feat(judge): ${name} work`);
  return w;
};

const noticesOf = async (c, mgr, w) => idleSpans((await queueOf(c, mgr.sess.id)).map((q) => q.text).join("\n---\n"), w.id).length;

export default [
  S("pty-idle-notice-queued-behind-a-busy-manager-is-dropped-when-its-worker-merges-and-a-siblings-stays", "with the manager asleep, the queued idle notices of two workers that reported progress are both held; merging one worker drops only its own notice from the manager's queue", ["POST /api/sessions/:id/merge", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const f = await fixture(c);
    const w = await committed(c, f.mgr, "pending-purge");
    const sib = await committed(c, f.mgr, "pending-keep");
    c.status("(setup) room for two workers", await setCfg(c, f.p, { maxConcurrentWorkers: 4 }), 200);
    for (const x of [w, sib]) c.check(`(setup) the progress report of ${x.id} is accepted`, (await report(x, { status: "progress", summary: "halfway" })).data?.reported === true);
    await holdManager(c, f.mgr, 240000);
    c.status("(setup) a one-minute idle-worker window, set once the manager sleeps", await setCfg(c, f.p, { idleWorkerMinutes: 1 }), 200);
    await waitFor(async () => (await noticesOf(c, f.mgr, w)) > 0 && (await noticesOf(c, f.mgr, sib)) > 0, { what: "the watcher's notices for both workers", timeoutMs: 150000, intervalMs: 500 });
    c.check("(setup) the merged worker's done report is accepted", (await report(w, { status: "done", summary: "finished" })).data?.reported === true);
    await f.mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const result = await confirm(f.mgr, w);
    c.eq("(setup) the confirm merged the worker", result.merged, true);
    c.eq("the merged worker's queued idle notice left the manager's queue and the sibling's stayed", [await noticesOf(c, f.mgr, w), (await noticesOf(c, f.mgr, sib)) > 0], [0, true]);
  }, { own: true, env: { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" } }),
];
