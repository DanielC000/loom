// B1 pty round 4: queued worker notes that name a session that no longer exists (TS test idle-nudge-recycle-purge).
// The manager is held busy with FAKE:SLEEP so the worker-idle notes are queued instead of delivered, and the queue is read over REST.
import { waitFor } from "../lib/client.mjs";
import { calm, driveEdge, holdManager, idleWorker, queueOf } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const tag = (id) => `[loom:worker-idle] worker ${id} `;
const notesFor = async (c, mgr, id) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(tag(id)));

export default [
  S("pty-recycling-a-worker-drops-its-queued-idle-note-and-no-one-elses-while-its-successor-draws-its-own", "with the manager busy, the idle notes of two workers that finished a turn without reporting are queued; recycling one of them drops its note from the queue and leaves the other worker's note queued once, and when the recycled worker's successor then ends a turn without reporting the queue gets one note naming the successor and none naming the retired worker", ["worker_recycle", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const gone = await idleWorker(c, mgr, "feat(judge): worker to recycle");
    const kept = await idleWorker(c, mgr, "feat(judge): worker that stays");
    await holdManager(c, mgr, 90000);
    await driveEdge(c, gone, mgr);
    await driveEdge(c, kept, mgr);
    c.eq("(setup) each worker's idle note waits once in the busy manager's queue", [(await notesFor(c, mgr, gone.id)).length, (await notesFor(c, mgr, kept.id)).length], [1, 1]);

    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: gone.id, handoffSummary: "carry on from here" })).data;
    c.check("(setup) the worker is recycled into a successor", typeof recycled?.newWorkerSessionId === "string", JSON.stringify(recycled).slice(0, 300));
    c.check("(setup) the manager was still busy when the recycle returned", (await c.sessionRow(mgr.sess.id)).busy === true);
    c.eq("the retired worker's note is gone from the queue while the other worker's note stays, once", [(await notesFor(c, mgr, gone.id)).length, (await notesFor(c, mgr, kept.id)).length], [0, 1]);

    const successor = { id: recycled.newWorkerSessionId };
    await waitFor(() => c.bootOf(successor.id), { what: "the successor engine booted" });
    await c.idle(successor.id);
    await calm(c, successor.id);
    await driveEdge(c, successor, mgr);
    await waitFor(async () => (await notesFor(c, mgr, successor.id)).length > 0, { what: "the successor's own idle note", timeoutMs: 30000 });
    c.eq("the successor's own idle note is queued once beside the other worker's, and none names the retired worker", [(await notesFor(c, mgr, successor.id)).length, (await notesFor(c, mgr, kept.id)).length, (await notesFor(c, mgr, gone.id)).length], [1, 1, 0]);
    const successorNotes = await notesFor(c, mgr, successor.id);
    c.eq("the successor's own idle note does not name the retired worker anywhere in its text", successorNotes.map((q) => q.text.includes(gone.id)), [false]);
  }),
];
