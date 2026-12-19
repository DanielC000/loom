// B1 pty round 3: a worker-report note that waits in a busy manager's queue is dropped once the manager has learned the report another way
// (TS tests worker-report-nudge-purge, worker-report-nudge-purge-on-merge). The manager's engine is held in FAKE:SLEEP, so every note is queued, and its queue is read over REST.
import { holdBusy, queueOf } from "../lib/drain.mjs";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const HOLD_MS = 40000;
const reportEventOf = async (c, mgr, marker) => ((await mgr.orch.call("events_search", { sessionId: mgr.sess.id, kind: ["worker_report"], limit: 50 })).data.events ?? []).find((e) => JSON.stringify(e).includes(marker));
const textsOf = async (c, id) => (await queueOf(c, id)).map((q) => q.text);
const holding = (texts, marker) => texts.filter((t) => t.includes(marker)).length;

export default [
  S("pty-reading-a-report-drops-only-that-reports-queued-note-and-leaves-an-unread-earlier-one", "with the manager busy, a worker's progress report and then its done report wait in the manager's queue beside an unrelated message, reading the latest report with worker_report_get drops only the done report's note, the unread progress note and the unrelated message stay, reading the progress report by its event id drops that note too, and reading again changes nothing", ["worker_report_get", "worker_report", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await holdBusy(c, mgr.sess.id, "purge-read-phase", HOLD_MS);
    const wm = await w.mcp();
    const r1 = await wm.call("worker_report", { status: "progress", summary: "checkpoint-marker-ONE" });
    const r2 = await wm.call("worker_report", { status: "done", summary: "final-marker-TWO", noChanges: true });
    c.eq("(setup) both reports are accepted and held for the busy manager", [r1.data?.reported, r2.data?.reported, r1.data?.deliveryStatus, r2.data?.deliveryStatus], [true, true, "queued", "queued"]);
    c.status("(setup) an unrelated message is typed to the manager", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "unrelated direction, must survive" }), 200);
    const queued = await textsOf(c, mgr.sess.id);
    c.eq("(setup) the queue holds one note for each report and the unrelated message", [holding(queued, "checkpoint-marker-ONE"), holding(queued, "final-marker-TWO"), holding(queued, "unrelated direction"), queued.length], [1, 1, 1, 3]);
    const earlier = await reportEventOf(c, mgr, "checkpoint-marker-ONE");
    c.check("(setup) the progress report's event is found for the later read by id", !!earlier?.id, JSON.stringify(earlier));

    const latest = (await mgr.orch.call("worker_report_get", { workerSessionId: w.id })).data;
    c.check("worker_report_get returns the latest report, the done one", JSON.stringify(latest).includes("final-marker-TWO") && !JSON.stringify(latest).includes("checkpoint-marker-ONE"), JSON.stringify(latest).slice(0, 300));
    const afterLatest = await textsOf(c, mgr.sess.id);
    c.eq("reading it dropped the done report's note only: the unread progress note and the unrelated message are still queued", [holding(afterLatest, "final-marker-TWO"), holding(afterLatest, "checkpoint-marker-ONE"), holding(afterLatest, "unrelated direction"), afterLatest.length], [0, 1, 1, 2]);

    const read1 = (await mgr.orch.call("worker_report_get", { workerSessionId: w.id, eventId: earlier?.id })).data;
    c.check("reading the progress report by its event id returns that report", JSON.stringify(read1).includes("checkpoint-marker-ONE"), JSON.stringify(read1).slice(0, 300));
    const afterEarlier = await textsOf(c, mgr.sess.id);
    c.eq("that read dropped the progress note too, and only the unrelated message is left", [holding(afterEarlier, "checkpoint-marker-ONE"), holding(afterEarlier, "unrelated direction"), afterEarlier.length], [0, 1, 1]);

    const again = (await mgr.orch.call("worker_report_get", { workerSessionId: w.id })).data;
    c.check("reading the latest report again still returns it", JSON.stringify(again).includes("final-marker-TWO"), JSON.stringify(again).slice(0, 300));
    c.eq("and the queue is as it was", (await textsOf(c, mgr.sess.id)).length, 1);
  }),

  S("pty-landing-a-worker-drops-every-queued-report-note-of-that-worker-and-no-others-and-a-review-drops-none", "with the manager busy, the queued report notes of two workers survive the manager's review of the first worker's branch, then the landing of that branch drops both of its notes, the progress one and the done one, while the other worker's note stays queued", ["worker_merge", "worker_merge_confirm", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const a = await c.worker(mgr, { title: "feat(judge): first worker" });
    const b = await c.worker(mgr, { title: "feat(judge): second worker" });
    await c.idle(a.id);
    await c.idle(b.id);
    c.commitIn(a.worktreePath, "a.txt", "a\n", "feat(judge): first worker change");
    await holdBusy(c, mgr.sess.id, "purge-merge-phase", HOLD_MS);
    const am = await a.mcp();
    const bm = await b.mcp();
    await am.call("worker_report", { status: "progress", summary: "MERGE-A-progress-marker" });
    await am.call("worker_report", { status: "done", summary: "MERGE-A-done-marker" });
    await bm.call("worker_report", { status: "done", summary: "MERGE-B-done-marker", noChanges: true });
    const queued = await textsOf(c, mgr.sess.id);
    c.eq("(setup) the queue holds both notes of the first worker and the note of the second", [holding(queued, "MERGE-A-progress-marker"), holding(queued, "MERGE-A-done-marker"), holding(queued, "MERGE-B-done-marker")], [1, 1, 1]);

    const review = (await mgr.orch.call("worker_merge", { workerSessionId: a.id })).data;
    c.check("(setup) the review of the first worker's branch ran", review.filesChanged >= 1, JSON.stringify(review).slice(0, 300));
    const afterReview = await textsOf(c, mgr.sess.id);
    c.eq("the review dropped nothing: it is not a decision about the branch", [holding(afterReview, "MERGE-A-progress-marker"), holding(afterReview, "MERGE-A-done-marker"), holding(afterReview, "MERGE-B-done-marker")], [1, 1, 1]);

    const confirm = { data: await soloVerdictOfOp(c.api, a.id) };
    c.check("(setup) the first worker's branch lands", confirm.data?.merged === true, JSON.stringify(confirm.data).slice(0, 300));
    const afterMerge = await textsOf(c, mgr.sess.id);
    c.eq("the landing dropped both notes of that worker and kept the other worker's note", [holding(afterMerge, "MERGE-A-progress-marker"), holding(afterMerge, "MERGE-A-done-marker"), holding(afterMerge, "MERGE-B-done-marker")], [0, 0, 1]);
  }),
];
