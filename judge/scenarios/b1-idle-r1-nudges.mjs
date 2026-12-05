// B1 idle-worker round 1 (TS tests worker-idle-wake-parked, worker-idle-background-park, worker-exited-without-report cases g-i):
// the [loom:worker-idle] nudge a manager gets when its worker's turn ends. The taskless worker here has role worker, not role-less.
// The stranded, parked-ack and taskless copies go to the manager's queue, and the TS daemon throws "M2 invariant violated" when that
// enqueue reaches an IDLE manager (the host-wide finalizingTurn flag is set by the worker's Stop) and the call site swallows it, so
// those copies never reach an idle manager. The judge does not pin that drop (see judge/README.md): those scenarios hold the manager busy
// with FAKE:SLEEP across the worker's idle edge and assert delivery to a BUSY manager only. The wake, background and merge parked copies
// are fyi notices held on the manager and never enqueued, so they are asserted against an IDLE manager and ride its next real turn.
// A turn can carry several notices, so every assertion runs on the notice's own segment, never on a whole turn.
import { waitFor } from "../lib/client.mjs";
import { assertManagerBusy, calm, driveEdge, drained, holdManager, idleEdge, idleLines, idleWorker, nudge, queueOf, report, wake } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";


export default [
  S("idle-nudge-wording-reaches-a-busy-manager-for-a-stranded-parked-and-acked-worker", "a worker whose turn ends with no worker_report draws the did-NOT-report nudge naming the transcript and the merge review, one that reported progress draws the parked-awaiting-your-reply copy, one the manager has answered since its progress report is stalled again and draws the did-NOT-report copy, each exactly once and each delivered to a manager that was busy when the worker went idle", ["worker_report", "worker_message", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();

    const a = await idleWorker(c, mgr, "feat(judge): idle a");
    const sa = await nudge(c, mgr, a);
    await sa.drive();
    const ta = idleLines(await drained(c, mgr, sa.from), a.id);
    c.eq("(a) one nudge for a worker that went idle without reporting", ta.length, 1);
    c.check("(a) it says the worker finished a turn and did NOT call worker_report with its task still in progress", /finished a turn and is idle but did NOT call worker_report \(its task is still in_progress\)/.test(ta[0] ?? ""), ta[0]);
    c.check("(a) it names the task, the transcript pull and the merge review", [`(task ${a.task.id})`, `worker_transcript ${a.id}`, `worker_merge ${a.id}`].every((s) => (ta[0] ?? "").includes(s)), ta[0]);
    c.check("(a) it frames merging an empty branch as a hazard: full credit EITHER WAY, so confirm WHY it is empty, nothing to do versus blocked, before confirming", ["full credit and no visible error EITHER WAY", "confirm WHY it's empty", "(nothing to do vs. blocked/unable)"].every((s) => (ta[0] ?? "").includes(s)), ta[0]);
    c.check("(a) it does not carry the old bare reassurance that an empty branch closes as a 0-commit done with full credit and no visible error", !(ta[0] ?? "").includes("closes as a 0-commit done with full credit and no visible error"), ta[0]);

    const b = await idleWorker(c, mgr, "feat(judge): idle b");
    const rb = await report(b, { status: "progress", summary: "approach X, will proceed unless redirected" });
    c.check("(b setup) the progress report is accepted", !rb.isError && rb.data?.reported === true, JSON.stringify(rb.data));
    await calm(c, mgr.sess.id);
    const sb = await nudge(c, mgr, b);
    await sb.drive();
    const tb = idleLines(await drained(c, mgr, sb.from), b.id);
    c.eq("(b) one nudge for a worker that reported progress and went idle", tb.length, 1);
    c.check("(b) it says the worker IS parked awaiting the manager's reply and is not stalled, and points at worker_message", /is idle after calling worker_report\(progress\) — it IS parked awaiting your reply, not stalled/.test(tb[0] ?? "") && (tb[0] ?? "").includes("worker_message"), tb[0]);
    c.check("(b) it does not claim the worker did NOT call worker_report", !/did NOT call worker_report/.test(tb[0] ?? ""), tb[0]);

    const d = await idleWorker(c, mgr, "feat(judge): idle acked");
    await report(d, { status: "progress", summary: "approach Y, will proceed unless redirected" });
    await calm(c, mgr.sess.id);
    const sd = await nudge(c, mgr, d);
    const answer = await mgr.orch.call("worker_message", { workerSessionId: d.id, message: "sounds good, proceed" });
    c.check("(c setup) the manager's answer is accepted", !answer.isError, JSON.stringify(answer.data));
    await waitFor(async () => c.promptsOf(d.id).some((p) => p.includes("sounds good, proceed")) && (await c.sessionRow(d.id)).busy === false, { what: "the worker's turn on the answer ended", timeoutMs: 30000 });
    await assertManagerBusy(c, mgr);
    const td = idleLines(await drained(c, mgr, sd.from), d.id);
    c.eq("(c) one nudge for a worker the manager answered after its progress report", td.length, 1);
    c.check("(c) it is the did-NOT-report copy, a genuine stall, not the parked-awaiting-your-reply one", /did NOT call worker_report/.test(td[0] ?? "") && !/awaiting your reply/.test(td[0] ?? ""), td[0]);
  }),

  S("idle-nudge-for-a-worker-parked-on-its-own-wake-or-task-says-no-reply-is-owed", "a worker that reported progress and holds a pending wake, or flagged awaiting background, draws a no-reply-owed notice, and the wake wording wins when it has both, each held as an fyi while the manager is idle and delivered inside the manager's next real turn", ["worker_report", "wake_me", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();

    const d = await idleWorker(c, mgr, "feat(judge): wake parked");
    await report(d, { status: "progress", summary: "kicked off a long build, waiting on it" });
    await wake(c, d, "check the build");
    const xd = await idleEdge(c, mgr, d);
    const td = idleLines(xd.text, d.id);
    c.eq("(d) one nudge for a worker that reported progress and holds a pending wake", td.length, 1);
    c.check("(d) the manager was idle at the edge and the notice rode its next real turn inside the fyi block", xd.rode, JSON.stringify(xd.turns));
    c.check("(d) it says the worker reported, is parked on its OWN scheduled wake and no reply is owed, and names when it resumes", /reported worker_report\(progress\) and is parked on its OWN scheduled wake \(self-resumes at \d{4}-\d\d-\d\dT[\d:.]+Z\) — no reply owed/.test(td[0] ?? ""), td[0]);
    c.check("(d) it does not claim the worker awaits the manager's reply", !/awaiting your reply/.test(td[0] ?? ""), td[0]);

    const f = await idleWorker(c, mgr, "feat(judge): background parked");
    const rf0 = await report(f, { status: "progress", summary: "waiting on a background build" });
    const rf = await report(f, { status: "progress", summary: "waiting on a background build", awaiting: "background" });
    c.check("(f setup) the report and the same report re-sent with only awaiting background added are both accepted, not swallowed as an echo", [rf0, rf].every((r) => !r.isError && r.data?.reported === true), JSON.stringify([rf0.data, rf.data]));
    const xf = await idleEdge(c, mgr, f);
    const tf = idleLines(xf.text, f.id);
    c.eq("(f) one nudge for a worker that flagged itself parked on a background task", tf.length, 1);
    c.check("(f) the manager was idle at the edge and the notice rode its next real turn inside the fyi block", xf.rode, JSON.stringify(xf.turns));
    c.check("(f) it attributes the park to the worker's OWN backgrounded task and says no reply is owed", /flagged it's parked on its OWN backgrounded task \(not you\) — no reply owed/.test(tf[0] ?? ""), tf[0]);
    c.check("(f) it attributes the continuation claim to the worker's own self-report and does not assert it as settled fact", /it flagged that it expects to continue on its own/.test(tf[0] ?? "") && !/no reply owed; it will continue on its own/.test(tf[0] ?? "") && /self-reported/.test(tf[0] ?? ""), tf[0]);
    c.check("(f) it does not claim the worker awaits the manager's reply", !/awaiting your reply/.test(tf[0] ?? ""), tf[0]);

    const g = await idleWorker(c, mgr, "feat(judge): wake beats background");
    await report(g, { status: "progress", summary: "waiting on a background build", awaiting: "background" });
    await wake(c, g, "check the build");
    const xg = await idleEdge(c, mgr, g);
    const tg = idleLines(xg.text, g.id);
    c.eq("(g) one nudge for a worker with both a pending wake and the background flag", tg.length, 1);
    c.check("(g) the manager was idle at the edge and the notice rode its next real turn inside the fyi block", xg.rode, JSON.stringify(xg.turns));
    c.check("(g) the scheduled-wake wording wins over the background one", /OWN scheduled wake/.test(tg[0] ?? "") && !/OWN backgrounded task/.test(tg[0] ?? ""), tg[0]);

  }),

  S("idle-nudge-is-withheld-for-a-worker-with-a-pending-wake-and-no-report-until-the-wake-is-cancelled", "a worker holding a pending wake and no report draws no idle nudge when its turn ends, and once the wake is cancelled its next idle edge draws the did-NOT-report nudge, each delivered to a manager that was busy when the worker went idle", ["wake_me", "wake_list", "wake_cancel", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const e = await idleWorker(c, mgr, "feat(judge): wake only");
    const et = await wake(c, e, "check later");
    await calm(c, mgr.sess.id);
    const se = await nudge(c, mgr, e);
    await se.drive();
    const te = await drained(c, mgr, se.from);
    c.eq("(e) a worker holding a pending wake and no report draws no nudge", idleLines(te, e.id).length, 0);
    const wl = (await et.call("wake_list")).data;
    const wakes = wl?.wakes ?? wl ?? [];
    c.check("(e setup) the worker still holds exactly its one pending wake", Array.isArray(wakes) && wakes.length === 1, JSON.stringify(wl));
    for (const w of wakes) c.check("(e setup) the wake is cancelled", !(await et.call("wake_cancel", { wakeId: w.id })).isError);
    await calm(c, mgr.sess.id);
    const se2 = await nudge(c, mgr, e);
    await se2.drive();
    const te2 = idleLines(await drained(c, mgr, se2.from), e.id);
    c.eq("(e) control: once the wake is cancelled the same worker's next idle edge draws one nudge", te2.length, 1);
    c.check("(e) control: it is the did-NOT-report copy", /did NOT call worker_report/.test(te2[0] ?? ""), te2[0]);
  }),

  S("idle-nudge-is-withheld-for-a-worker-whose-own-report-is-still-queued-for-the-manager", "a worker whose progress report sits in a busy manager's queue draws no idle nudge when its turn ends, while a sibling with no report of its own draws one in the same drain", ["worker_report", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const a = await idleWorker(c, mgr, "feat(judge): report queued");
    const b = await idleWorker(c, mgr, "feat(judge): sibling stranded");
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr);
    const ra = await report(a, { status: "progress", summary: "halfway there" });
    c.check("(setup) the report is accepted", !ra.isError && ra.data?.reported === true, JSON.stringify(ra.data));
    c.check("(setup) the report is held in the manager's queue", (await queueOf(c, mgr.sess.id)).some((q) => q.text.includes(`[loom:worker-report] worker ${a.id} `)), JSON.stringify(await queueOf(c, mgr.sess.id)));
    await driveEdge(c, a, mgr);
    await driveEdge(c, b, mgr);
    const text = await drained(c, mgr, from);
    c.eq("(i) the worker with its report still queued draws no idle nudge", idleLines(text, a.id).length, 0);
    c.eq("(i) control: the sibling with no report of its own draws one in the same drain", idleLines(text, b.id).length, 1);
    c.check("(i) control: it is the did-NOT-report copy", /did NOT call worker_report/.test(idleLines(text, b.id)[0] ?? ""), idleLines(text, b.id)[0]);
    c.check("(i) the queued report did reach the manager", text.includes(`[loom:worker-report] worker ${a.id} `), "no report notice");
  }),

  S("idle-nudge-for-a-taskless-worker-says-it-never-called-worker-report", "a worker spawned without a card whose turn ends draws a nudge that says it never called worker_report and that there is no board card to check, delivered to a manager that was busy when it went idle", ["worker_spawn", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const agent = await c.agent(mgr.p.id, c.uniq("w"));
    const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, kickoffPrompt: "judge kickoff" });
    if (spawn.isError || !spawn.data?.workerSessionId) throw new Error(`taskless worker_spawn failed: ${JSON.stringify(spawn.data)}`);
    const w = { id: spawn.data.workerSessionId };
    await c.idle(w.id);
    await calm(c, w.id);
    const s = await nudge(c, mgr, w);
    await s.drive();
    const t = idleLines(await drained(c, mgr, s.from), w.id);
    c.eq("one nudge for the taskless worker", t.length, 1);
    c.check("it says the worker has never called worker_report, that there is no board card to check, and points at its transcript", /never called worker_report/.test(t[0] ?? "") && /taskless — no board card to check/.test(t[0] ?? "") && (t[0] ?? "").includes(`worker_transcript ${w.id}`), t[0]);
  }),
];
