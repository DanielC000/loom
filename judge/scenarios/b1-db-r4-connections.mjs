// B1 DB round 4, credential grants across a recycle (TS test connections-recycle-freeze-contract): a session's connections are fixed at its spawn and a recycle carries them forward unchanged.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("db-recycled-session-keeps-the-connections-it-was-spawned-with-and-a-fresh-spawn-reads-the-live-grant", "a manager or worker spawned while its agent holds no connection keeps none after the owner grants one and the session is recycled, a manager started fresh afterwards carries the grant, and a manager's own worker spawn on an agent that now holds a connection is refused as needing the human", ["POST /api/connections", "POST /api/agents/:id", "recycle_me", "worker_recycle", "GET /api/sessions"], async (c) => {
    const conn = (await c.api.post("/api/connections", { name: c.uniq("freeze"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json;
    const connectionsOf = async (id) => { const live = await c.sessionRow(id); if (live) return live.connections ?? []; const a = await c.api.get(`/api/archived-sessions/${id}`); return (a.json?.session ?? a.json)?.connections ?? []; };
    const grant = (agentId) => c.api.post(`/api/agents/${agentId}`, { connections: [conn.id] });

    const mgr = await c.manager();
    c.eq("a manager spawned while its agent holds no connection carries none", await connectionsOf(mgr.sess.id), []);
    c.status("the owner grants the connection to the manager's agent", await grant(mgr.agent.id), 200);
    const rec = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry on" })).data;
    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id), { what: "the manager's successor" });
    c.check("(setup) the manager was recycled", !!next, JSON.stringify(rec).slice(0, 200));
    c.eq("the recycled manager keeps none, though its agent now holds the connection", [next.connections ?? [], (await c.api.get(`/api/projects/${mgr.p.id}/agents`)).json.find((a) => a.id === mgr.agent.id).connections], [[], [conn.id]]);
    await waitFor(() => c.bootOf(next.id), { what: "the successor's engine boot" });
    for (const id of [next.id, mgr.sess.id]) c.status(`(setup) ${id.slice(0, 8)} is stopped, so a fresh manager is allowed`, await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200);
    for (const id of [next.id, mgr.sess.id]) await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `${id} no longer live` });
    const fresh = await c.api.post(`/api/agents/${mgr.agent.id}/sessions`, { role: "manager" });
    c.eq("a manager started fresh afterwards carries the granted connection", [fresh.status, fresh.status === 200 ? await connectionsOf(fresh.json.id) : fresh.text.slice(0, 200)], [200, [conn.id]]);

    const mgr2 = await c.manager();
    const w = await c.worker(mgr2, { title: "feat(judge): worker connections" });
    c.eq("a worker spawned while its agent holds no connection carries none", await connectionsOf(w.id), []);
    c.status("the owner grants the connection to the worker's agent", await grant(w.agent.id), 200);
    await c.idle(w.id);
    const wr = (await mgr2.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on" })).data;
    c.eq("the recycled worker keeps none", [typeof wr.newWorkerSessionId, await connectionsOf(wr.newWorkerSessionId)], ["string", []]);
    const task2 = (await c.api.post(`/api/projects/${mgr2.p.id}/tasks`, { title: "feat(judge): fresh after the grant", body: "b" })).json;
    const spawn = await mgr2.orch.call("worker_spawn", { agentId: w.agent.id, taskId: task2.id, kickoffPrompt: "go" });
    c.check("a manager's fresh spawn on the granted worker agent is refused as needing the human's authorization", /human-set connections/.test(spawn.data?.error ?? ""), JSON.stringify(spawn.data));
  }),
];
