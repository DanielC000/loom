// B1 DB round 8, a held message redriven across a daemon restart (TS test redrive-idle-immediate-ondeliver-gap): it is handed over once, its stored copy is resolved at the turn boundary, and the next boot does not hand it over again. The scenario id keeps the "at-once" wording of its recorded runs.
import { waitFor } from "../lib/client.mjs";
import { eventsOf } from "../lib/never-started.mjs";
import { afterQueued } from "../lib/notes.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-a-a-held-message-redriven-into-an-idle-resumed-manager-is-resolved-at-once-and-not-redriven-by-the-next-boot", "a worker's report held behind a busy manager is handed to the manager once when the daemon crashes and restarts, the resumed manager takes it up at its turn boundary and its stored copy is marked delivered once, and a second crash and restart hands nothing over again and marks nothing again", ["worker_report", "POST /api/sessions/:id/input", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): a report held across two boots" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 25000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const rep = await wmcp.call("worker_report", { status: "done", summary: "HELD ACROSS TWO BOOTS", noChanges: true });
    c.eq("(setup) the report to the busy manager is answered queued", rep.data?.deliveryStatus, "queued");
    const queued = (await eventsOf(c, "session_message_queued")).find((e) => typeof e.detail?.text === "string" && e.detail.text.includes("HELD ACROSS TWO BOOTS"));
    c.check("(setup) the held report is a stored queued message", !!queued);
    const count = () => c.promptsOf(mgr.sess.id).join("\n").split("HELD ACROSS TWO BOOTS").length - 1;
    const deliveredMarks = async () => (await eventsOf(c, "session_message_delivered")).filter((e) => e.detail?.msgId === queued?.detail?.msgId).length;

    const first = c.bootCount(mgr.sess.id);
    await c.daemon.crashAndRestart();
    await c.bootAfter(mgr.sess.id, first, { timeoutMs: 60000 });
    await waitFor(() => count() >= 1, { what: "the report reaching the resumed manager", timeoutMs: 40000 }).catch(() => null);
    await waitFor(async () => (await deliveredMarks()) >= 1, { what: "the stored report marked delivered", timeoutMs: 20000 }).catch(() => null);
    c.eq("after the first restart the manager has the report once and its stored copy is marked delivered once", [count(), await deliveredMarks()], [1, 1]);

    const second = c.bootCount(mgr.sess.id);
    await c.daemon.crashAndRestart();
    await c.bootAfter(mgr.sess.id, second, { timeoutMs: 60000 });
    await afterQueued(c, mgr.sess.id);
    c.eq("after the second restart nothing was handed over again and nothing was marked again", [count(), await deliveredMarks()], [1, 1]);
  }),
];
