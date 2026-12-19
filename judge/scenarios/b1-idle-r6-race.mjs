// B1 idle-worker round 6 (TS test idle-worker-nudge-race, cases 1 and 2 in their real shape): the manager is made busy by the turn the worker's own delivered report starts, not by a sleep. The report's summary carries FAKE:HOLD_CONFIRM,
// which the fake engine honours on a plain prompt, so that turn stays unconfirmed (and the manager busy) for the whole scenario; the manager's reply to the worker carries it too, so the worker's re-engaged turn stays open and the
// queue read is not raced by a second idle edge.
import { waitFor } from "../lib/client.mjs";
import { driveEdge, idleWorker, parkedCopy, queueOf, report } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const HOLD = 60000;
const noticesOf = async (c, mgr, w) => (await queueOf(c, mgr.sess.id)).map((q) => q.text).filter((t) => t.startsWith(`[loom:worker-idle] worker ${w.id} `));

/** A progress report delivered live to an idle manager, so the manager's own busy flag is armed by the turn that report starts, then the worker's turn ends. */
async function parkedBehindReportTurn(c, mgr, name) {
  const w = await idleWorker(c, mgr, `feat(judge): ${name}`);
  const sent = (await report(w, { status: "progress", summary: `step 1 done, continuing FAKE:HOLD_CONFIRM ${HOLD}` })).data;
  c.eq(`(${name}) the worker's report is delivered live to the idle manager`, [sent?.reported, sent?.deliveryStatus], [true, "delivered-live"]);
  c.eq(`(${name}) the manager is busy with the report's turn when the delivered-live report returns, read once, with no wait`, (await c.sessionRow(mgr.sess.id)).busy, true);
  await driveEdge(c, w, mgr);
  const held = await noticesOf(c, mgr, w);
  c.eq(`(${name}) the worker's parked-awaiting-your-reply notice is queued whole behind the manager's report turn`, [held.length, held.length === 1 && parkedCopy(w.id, w.task.id, "progress").test(held[0].trimEnd())], [1, true]);
  return w;
}

export default [
  S("idle-notice-queued-behind-the-turn-a-delivered-report-starts-is-dropped-when-the-manager-replies-and-kept-when-it-does-not", "with the manager busy only because the worker's own progress report was delivered live and started its turn, the worker's parked-awaiting-your-reply notice is queued behind that turn; the manager's reply to that worker, sent mid-turn, drops the notice at once, while a second manager that sends no reply keeps its worker's notice untouched and its worker stays idle", ["worker_report", "worker_message", "GET /api/sessions/:id/queue"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    const wa = await parkedBehindReportTurn(c, a, "answered");
    const wb = await parkedBehindReportTurn(c, b, "unanswered");
    const reply = await a.orch.call("worker_message", { workerSessionId: wa.id, message: `keep going, here is the next step FAKE:HOLD_CONFIRM ${HOLD}` });
    c.check("(answered) the manager's reply is accepted mid-turn", !reply.isError, JSON.stringify(reply.data));
    await waitFor(async () => (await c.sessionRow(wa.id)).busy === true, { what: `worker ${wa.id} re-engaged by the reply`, timeoutMs: 20000 });
    c.eq("(answered) the manager is still busy with its report turn and the worker's stale notice is gone from its queue", [(await c.sessionRow(a.sess.id)).busy, (await noticesOf(c, a, wa)).length], [true, 0]);
    const kept = await noticesOf(c, b, wb);
    c.eq("(unanswered) the other manager, with no reply sent, still holds its worker's whole parked-awaiting-your-reply notice", [kept.length, kept.length === 1 && parkedCopy(wb.id, wb.task.id, "progress").test(kept[0].trimEnd())], [1, true]);
    c.eq("(unanswered) and its worker stayed idle throughout", (await c.sessionRow(wb.id)).busy, false);
  }, { own: true }),
];
