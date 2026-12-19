// B1 MCP round 11: the shape of a delivery answer for an idle, a busy and a gone recipient (TS test enqueue-delivery-reason), read through worker_message and the human input route.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const SHAPE = (r) => [r.delivered, r.reason, r.position, r.queued, r.landsAt, typeof r.busyForMs];

export default [
  S("mcp-a-message-to-an-idle-busy-and-unknown-recipient-answers-delivered-held-with-its-landing-and-session-dead-and-never-mixes-their-fields", "worker_message to an idle worker answers delivered with no reason, position, queued flag or landing time, to a worker mid-turn answers undelivered, held, position one, queued and landing at the next turn boundary with a busy time, and the human input route to an id that is no session answers undelivered, session-dead and not queued with no position or landing time", ["worker_message", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): delivery reasons" });
    await c.idle(w.id);

    const idle = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "IDLE_MSG" })).data;
    c.eq("(idle) the answer is delivered with no reason, no position, no queued flag and no landing time", [idle.delivered, idle.reason, idle.position, idle.queued, idle.landsAt], [true, undefined, undefined, undefined, undefined]);
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("IDLE_MSG")), { what: "the idle message reaching the worker", timeoutMs: 30000 });
    await c.idle(w.id);

    c.status("(setup) the worker is given a long turn", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 6000" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id)).busy === true, { what: "the worker busy", timeoutMs: 10000 });
    const held = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "QUEUED_MSG" })).data;
    c.eq("(busy) the answer is undelivered, held at position one, queued, landing at the next turn boundary, with a busy time", SHAPE(held), [false, "held", 1, true, "next-turn-boundary", "number"]);
    c.check("(busy) the busy time is not negative", held.busyForMs >= 0, String(held.busyForMs));

    const ghost = await c.api.post("/api/sessions/no-such-session/input", { text: "hello" });
    c.eq("(gone) an id that is no session answers undelivered, session-dead, not queued, with no position and no landing time", [ghost.status, ghost.json.delivered, ghost.json.reason, ghost.json.queued, ghost.json.position, ghost.json.landsAt], [200, false, "session-dead", false, undefined, undefined]);
  }),
];
