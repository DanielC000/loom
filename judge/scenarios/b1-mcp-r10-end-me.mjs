// B1 MCP round 10: when end_me refuses and when it stops the manager (TS test end-me).
import { eventsOf } from "../lib/never-started.mjs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("mcp-end-me-refuses-while-an-inbound-message-is-queued-or-a-worker-is-live-and-records-each-outcome", "end_me on a manager with a message queued behind its turn answers stopped false with reason queued-inbound and the pending count and a message to drain and call again, and on a manager with a live worker answers live-workers with the count, each filed as an end_me_refused event naming its reason and leaving the session live, and once the queue has drained or the worker has exited the same call answers stopped true, files end_me_complete and the session exits", ["end_me", "POST /api/sessions/:id/input", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project(c.uniq("endme"));
    const events = async (kind, id) => (await eventsOf(c, kind)).filter((e) => e.managerSessionId === id || e.workerSessionId === id);

    const q = await c.manager(p);
    await c.idle(q.sess.id);
    c.status("(setup) the manager is given a long turn", await c.api.post(`/api/sessions/${q.sess.id}/input`, { text: "FAKE:SLEEP 12000" }), 200);
    await waitFor(async () => (await c.sessionRow(q.sess.id))?.busy === true, { what: "the manager busy", timeoutMs: 10000 });
    c.status("(setup) a message from the human composer queues behind that turn", await c.api.post(`/api/sessions/${q.sess.id}/input`, { text: "QUEUED INBOUND FOR END ME" }), 200);
    c.eq("(setup) the queue holds that one entry", (await c.api.get(`/api/sessions/${q.sess.id}/queue`)).json.pending.length, 1);
    const refused = (await q.orch.call("end_me", {})).data;
    c.eq("(1) end_me with a message queued is refused as queued-inbound with one pending", [refused.stopped, refused.reason, refused.pending], [false, "queued-inbound", 1]);
    c.check("(1) and tells the agent to drain it and call again", typeof refused.message === "string" && /re-call end_me/i.test(refused.message), JSON.stringify(refused));
    const refusals = await events("end_me_refused", q.sess.id);
    c.eq("(2) one end_me_refused event names the reason and the pending count", refusals.map((e) => [e.detail?.reason, e.detail?.pending]), [["queued-inbound", 1]]);
    c.eq("(2) and no end_me_complete was filed", (await events("end_me_complete", q.sess.id)).length, 0);
    c.eq("(3) the manager is still live after the refusal", (await c.sessionRow(q.sess.id))?.processState, "live");
    await waitFor(() => c.promptsOf(q.sess.id).some((t) => t.includes("QUEUED INBOUND FOR END ME")), { what: "the queued message reaching the manager", timeoutMs: 40000 });
    await c.idle(q.sess.id);
    const stopped = (await q.orch.call("end_me", {})).data;
    c.eq("(4) once the queue has drained end_me stops the session", [stopped.stopped, stopped.reason], [true, undefined]);
    c.eq("(4) and files end_me_complete", (await events("end_me_complete", q.sess.id)).length, 1);
    await waitFor(async () => (await c.sessionRow(q.sess.id))?.processState !== "live", { what: "the manager no longer live", timeoutMs: 30000 });

    const wk = await c.manager();
    const w = await c.worker(wk, { title: "feat(judge): end me with a live worker" });
    await c.idle(w.id);
    await c.idle(wk.sess.id);
    const blocked = (await wk.orch.call("end_me", {})).data;
    c.eq("(5) end_me with a live worker is refused as live-workers with a count of one", [blocked.stopped, blocked.reason, blocked.count], [false, "live-workers", 1]);
    c.eq("(5) one end_me_refused event names that reason and count", (await events("end_me_refused", wk.sess.id)).map((e) => [e.detail?.reason, e.detail?.count]), [["live-workers", 1]]);
    c.eq("(5) and the manager is still live", (await c.sessionRow(wk.sess.id))?.processState, "live");
    c.status("(setup) the worker is stopped from outside", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the worker no longer live" });
    const passed = (await wk.orch.call("end_me", {})).data;
    c.eq("(6) once the worker has exited end_me stops the session", [passed.stopped, passed.reason], [true, undefined]);
    await waitFor(async () => (await c.sessionRow(wk.sess.id))?.processState !== "live", { what: "the second manager no longer live", timeoutMs: 30000 });
  }),
];
