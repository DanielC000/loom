// B1 idle-worker round 7: two classifier states the judge could not reach before, both by moving a recorded time rather than waiting for it.
// (1) TS test worker-idle-background-park case 5: a background park older than BACKGROUND_PARK_STALE_MINUTES (20) is told as stale. The TS case backdates a hand-appended report event; here the worker's real report
//     event gets its ts rewritten through a second DB writer (state a real 22-minute wait would also leave; no product route moves it).
// (2) TS test worker-idle-merge-parked cases e and f: a merge op that has just settled (retained for MERGE_OP_RETAIN_MS = 5 s, service.ts:1190) or been evicted no longer parks its worker.
import { waitFor } from "../lib/client.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { assertManagerBusy, calm, drained, driveEdge, holdManager, idleLines, idleSpans, idleWorker, queueOf, report, wholeCopy } from "../lib/idle.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

const reportEvents = async (c, mgr, w) => ((await c.api.get(`/api/orchestration/events?managerId=${mgr.sess.id}&kinds=worker_report`)).json ?? []).filter((e) => e.workerSessionId === w.id);
const backgroundCopy = (w) => wholeCopy(`[loom:worker-idle] worker ${w.id} (task ${w.task.id}) reported worker_report(progress) and flagged it's parked on its OWN backgrounded task (not you) — no reply owed; it flagged that it expects to continue on its own once that finishes (self-reported — Loom can't see an in-flight background task). Only step in if you want to redirect it: worker_transcript ${w.id} to check on it, or worker_message it.`);
const staleCopy = (w) => wholeCopy(`[loom:worker-idle] worker ${w.id} (task ${w.task.id}) flagged worker_report(progress) as parked on its OWN backgrounded task ~`, /\d+/, ` min ago and still hasn't re-engaged — that flag has no expiry of its own and this is now stale, so it may be dead rather than genuinely still running. Pull it: worker_transcript ${w.id} to check what actually happened, then worker_message it or worker_stop/worker_recycle it if the background task is gone.`);
const strandedCopy = (w) => wholeCopy(`[loom:worker-idle] worker ${w.id} (task ${w.task.id}) finished a turn and is idle but did NOT call worker_report (its task is still in_progress). Observed (single point-in-time read): turnSeq=`, /\d+/, ", ~", /\d+/, ` min since last activity — check these against how long this worker's turns normally take before treating either as decisive. It may be done-but-unreported or stalled — pull it: worker_transcript ${w.id} to see what it did, then worker_merge ${w.id} to review the diff before confirming (`, /[\s\S]+/, "), or worker_message it.");

/** The worker takes a turn and ends it: its idle edge, with no wait for calm first (the retention window of a settled merge is five seconds). */
const edgeNow = async (c, w) => {
  const n = c.promptsOf(w.id).length;
  c.status("(setup) the worker is given a turn", await c.api.post(`/api/sessions/${w.id}/input`, { text: "go on" }), 200);
  await waitFor(async () => c.promptsOf(w.id).length > n && (await c.sessionRow(w.id)).busy === false, { what: `worker ${w.id} turn ended`, timeoutMs: 30000 });
};

export default [
  S("idle-notice-for-a-worker-parked-on-a-background-task-turns-stale-after-twenty-minutes-and-not-before", "a worker whose progress report flagged a background task 22 minutes ago draws the stale notice, queued for a busy manager, that names the age and says the flag may be dead, while one flagged 18 minutes ago draws the held no-reply-owed notice and none is queued", ["worker_report", "GET /api/orchestration/events", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) room for three workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 3 }), 200);
    const old = await idleWorker(c, mgr, "feat(judge): background park 22 min");
    const young = await idleWorker(c, mgr, "feat(judge): background park 18 min");
    for (const w of [old, young]) c.check(`(setup) the background-flagged progress report of worker ${w.id} is accepted`, (await report(w, { status: "progress", summary: "waiting on a background build", awaiting: "background" })).data?.reported === true);
    await calm(c, mgr.sess.id);
    const shift = async (w, minutes) => {
      const found = await reportEvents(c, mgr, w);
      c.eq(`(setup) worker ${w.id} has exactly one report event, carrying the background flag`, [found.length, found[0]?.detail?.awaiting], [1, "background"]);
      editLive(c, (db) => db.prepare("UPDATE orchestration_events SET ts = ? WHERE id = ?").run(new Date(Date.now() - minutes * 60000).toISOString(), found[0].id));
    };
    await shift(old, 22);
    await shift(young, 18);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 40000);
    await driveEdge(c, old, mgr);
    await driveEdge(c, young, mgr);
    const held = (await queueOf(c, mgr.sess.id)).map((q) => q.text);
    const queuedFor = (w) => held.filter((t) => t.startsWith(`[loom:worker-idle] worker ${w.id} `));
    c.eq("(a) the manager's queue holds the 22-minute worker's stale notice, whole, and the 18-minute worker's none", [queuedFor(old).length, queuedFor(old).length === 1 && staleCopy(old).test(queuedFor(old)[0].trimEnd()), queuedFor(young).length], [1, true, 0]);
    const text = await drained(c, mgr, from);
    const oldSpans = idleSpans(text, old.id);
    const age = Number(/~(\d+) min ago/.exec(oldSpans[0] ?? "")?.[1]);
    c.eq("(a) the 22-minute worker's manager was told of it once, and the age read is 22 to 24 minutes", [oldSpans.length, age >= 22 && age <= 24], [1, true]);
    const youngSpans = idleSpans(text, young.id);
    c.eq("(b) the 18-minute worker's manager was told of it once, with the whole no-reply-owed copy and not the stale one", [youngSpans.length, youngSpans.length === 1 && backgroundCopy(young).test(youngSpans[0].trimEnd())], [1, true]);
    c.check("(b) that copy reached the manager only with its next real turn, never queued behind its sleep", queuedFor(young).length === 0 && idleLines(text, young.id).length === 1);
  }, { own: true }),

  S("idle-notice-for-a-worker-whose-merge-just-settled-or-was-evicted-is-the-did-not-report-copy-not-the-merge-parked-one", "a worker that never reported, whose merge confirm has settled red, draws the did-NOT-report notice both at a turn end inside the retention window of that settled op and, after the op is gone, at a later turn end, never the merge-parked notice", ["worker_merge_confirm", "worker_merge", "GET /api/sessions/:id/queue"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c, 1);
    c.status("(setup) a gate command that holds until released and then fails", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const m = await idleWorker(c, f.mgr, "feat(judge): merge settled red");
    c.commitIn(m.worktreePath, "settled-red.txt", "x\n", "feat(judge): merge settled red work");
    c.eq("(setup) the worker has never called worker_report", (await reportEvents(c, f.mgr, m)).length, 0);
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: m.id })).isError);
    pending = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: m.id });
    pending.catch(() => null);
    await waitFor(async () => (await c.sessionRow(m.id))?.pendingMerge?.state === "running", { what: "the merge op running on the worker's row", timeoutMs: 25000 });

    await calm(c, f.mgr.sess.id);
    const from = c.promptsOf(f.mgr.sess.id).length;
    await holdManager(c, f.mgr, 50000);
    hold.release();
    await waitFor(async () => { const g = (await c.sessionRow(m.id))?.pendingMerge; return !!g && g.state !== "running"; }, { what: "the merge op settled and still retained on the worker's row", timeoutMs: 20000, intervalMs: 50 });
    await edgeNow(c, m);
    const retained = (await c.sessionRow(m.id))?.pendingMerge;
    c.check("(f setup) the settled merge op was still retained on the worker's row when its turn ended", !!retained && retained.state !== "running", JSON.stringify(retained));
    await assertManagerBusy(c, f.mgr);
    const textF = await drained(c, f.mgr, from);
    const tF = idleSpans(textF, m.id);
    c.eq("(f) one notice for the worker whose merge has just settled, the whole did-NOT-report copy and no merge-parked one", [tF.length, tF.length === 1 && strandedCopy(m).test(tF[0].trimEnd())], [1, true]);
    c.check("(f) none of it names a merge gate", !/merge gate/.test(tF[0] ?? ""), tF[0]);

    await waitFor(async () => !(await c.sessionRow(m.id))?.pendingMerge, { what: "the settled merge op evicted from the worker's row", timeoutMs: 20000 }).catch(() => null);
    c.check("(e setup) the settled merge op is gone from the worker's row once its retention has passed", !(await c.sessionRow(m.id))?.pendingMerge);
    await calm(c, f.mgr.sess.id);
    const from2 = c.promptsOf(f.mgr.sess.id).length;
    await holdManager(c, f.mgr, 45000);
    await driveEdge(c, m, f.mgr);
    const tE = idleSpans(await drained(c, f.mgr, from2), m.id);
    c.eq("(e) one notice for the worker whose merge op is gone, the whole did-NOT-report copy and no merge-parked one", [tE.length, tE.length === 1 && strandedCopy(m).test(tE[0].trimEnd())], [1, true]);
  }),
];
