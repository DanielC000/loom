// B1 DB round 5, re-pinning a live session's grants (TS test repin-session-grants): the row is rewritten in place, no engine is restarted, and the owner's route names what changed.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const SURFACE = ["connections", "capabilities", "restrictedTools", "noCommit", "skills", "vaultWrite", "browserTesting", "documentConversion"];
const keys = (o) => Object.keys(o ?? {}).sort();

export default [
  S("db-repin-session-grants-rewrites-the-live-row-only-and-names-what-changed", "re-pinning a live manager's grants writes every changed grant onto its row at once without restarting its engine and answers a diff of exactly the changed fields, a second call with nothing changed answers an empty diff, narrowing the agent and profile again empties the row, a worker's re-pin is filed under its parent manager, and a recycled-away or archived session refuses with a 409 that names its successor", ["POST /api/sessions/:id/repin-grants", "PUT /api/profiles/:id", "POST /api/agents/:id", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const prof = (await c.api.post("/api/profiles", { name: c.uniq("RepinRig"), role: "manager", description: "repin", allowDelta: [], skills: null, model: null, icon: null, browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, vaultWrite: false })).json;
    const p = await c.project();
    const agent = await c.agent(p.id, "Repinned");
    c.status("the agent is bound to the profile", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.id }), 200);
    const conn = (await c.api.post("/api/connections", { name: c.uniq("repin"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json;
    const slug = c.uniq("jcap").toLowerCase();
    c.status("an owner capability exists to grant", await c.api.post("/api/capabilities", { slug, name: "Judge cap", description: "d", transport: "stdio", kind: "bundled", provision: { command: "node", args: ["x.js"] }, toolAllowlist: ["t"], passEnv: [] }), 201);
    const sess = await c.session(agent.id, "manager");
    const id = sess.id;
    const surface = async () => { const r = await c.sessionRow(id); return Object.fromEntries(SURFACE.map((k) => [k, r?.[k] ?? null])); };
    const eventsOf = async (kind, sid) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json.filter((e) => e.workerSessionId === sid);
    c.eq("a session spawned while every grant is off carries none", await surface(), { connections: [], capabilities: [], restrictedTools: false, noCommit: false, skills: null, vaultWrite: false, browserTesting: false, documentConversion: false });

    await c.idle(id);
    const boots = c.bootCount(id);
    const prompts = c.promptsOf(id).length;
    c.status("the owner widens the profile", await c.api.put(`/api/profiles/${prof.id}`, { skills: ["orchestrate"], browserTesting: true, documentConversion: true, restrictedTools: true, noCommit: true, vaultWrite: true }), 200);
    c.status("and the agent's connections and capabilities", await c.api.post(`/api/agents/${agent.id}`, { connections: [conn.id], capabilities: [{ slug }] }), 200);
    c.eq("nothing reaches the live row by itself", await surface(), { connections: [], capabilities: [], restrictedTools: false, noCommit: false, skills: null, vaultWrite: false, browserTesting: false, documentConversion: false });

    const r1 = await c.api.post(`/api/sessions/${id}/repin-grants`);
    c.status("the re-pin", r1, 200);
    const wide = { connections: [conn.id], capabilities: [{ slug }], restrictedTools: true, noCommit: true, skills: ["orchestrate"], vaultWrite: true, browserTesting: true, documentConversion: true };
    c.eq("every grant lands on the stored row at once", await surface(), wide);
    c.eq("and the route answers the same row and its id", [r1.json.sessionId, Object.fromEntries(SURFACE.map((k) => [k, r1.json.session?.[k] ?? null]))], [id, wide]);
    c.eq("the diff names exactly the eight changed fields", keys(r1.json.diff), [...SURFACE].sort());
    c.eq("a list diff carries the old and the new value", [r1.json.diff.connections, r1.json.diff.vaultWrite], [{ old: [], new: [conn.id] }, { old: false, new: true }]);
    await c.idle(id);
    c.eq("no engine was restarted by it and nothing was written into the session", [c.bootCount(id), (await c.sessionRow(id)).processState, c.promptsOf(id).length], [boots, "live", prompts]);
    c.eq("the harness is left alone", (await c.sessionRow(id)).harness ?? null, null);
    const ev1 = await eventsOf("grants_repinned", id);
    c.eq("one grants_repinned event is filed and carries the returned diff", [ev1.length, ev1[0]?.detail?.diff], [1, r1.json.diff]);
    c.eq("a manager's event names the manager itself on both sides", [ev1[0]?.managerSessionId, ev1[0]?.workerSessionId], [id, id]);

    const r2 = await c.api.post(`/api/sessions/${id}/repin-grants`);
    c.eq("a second call with nothing changed answers an empty diff", [r2.status, r2.json.diff], [200, {}]);
    const ev2 = await eventsOf("grants_repinned", id);
    c.eq("and still files its own event, with an empty diff", [ev2.length, ev2.filter((e) => keys(e.detail?.diff).length === 0).length, ev2.filter((e) => keys(e.detail?.diff).length === 8).length], [2, 1, 1]);

    c.status("the owner narrows the profile again", await c.api.put(`/api/profiles/${prof.id}`, { skills: null, browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, vaultWrite: false }), 200);
    c.status("and the agent", await c.api.post(`/api/agents/${agent.id}`, { connections: [], capabilities: [] }), 200);
    const r3 = await c.api.post(`/api/sessions/${id}/repin-grants`);
    c.eq("a re-pin empties every grant on the row", [r3.status, await surface()], [200, { connections: [], capabilities: [], restrictedTools: false, noCommit: false, skills: null, vaultWrite: false, browserTesting: false, documentConversion: false }]);
    c.eq("and the diff names the same eight fields, connections from the old list to empty", [keys(r3.json.diff), r3.json.diff.connections], [[...SURFACE].sort(), { old: [conn.id], new: [] }]);

    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): worker repin" });
    c.status("the owner grants the worker's agent a connection", await c.api.post(`/api/agents/${w.agent.id}`, { connections: [conn.id] }), 200);
    const rw = await c.api.post(`/api/sessions/${w.id}/repin-grants`);
    c.eq("a worker is re-pinnable", [rw.status, (await c.sessionRow(w.id)).connections, keys(rw.json.diff)], [200, [conn.id], ["connections"]]);
    const evw = await eventsOf("grants_repinned", w.id);
    c.eq("its event is filed under its parent manager, not under itself", [evw.length, evw[0]?.managerSessionId, evw[0]?.workerSessionId], [1, mgr.sess.id, w.id]);

    const unknown = await c.api.post("/api/sessions/no-such-session/repin-grants");
    c.eq("an unknown session answers 404", [unknown.status, unknown.json?.error], [404, "session not found"]);

    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    c.check("(setup) the worker is stopped", !stopped.isError, JSON.stringify(stopped.data));
    const own = c.mcp(sess, "loom-orchestration");
    await own.init();
    c.status("the owner grants the re-pinned manager's agent a connection after its last re-pin", await c.api.post(`/api/agents/${agent.id}`, { connections: [conn.id] }), 200);
    const rec = (await own.call("recycle_me", { continuationPrompt: "successor: carry on" })).data;
    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === id), { what: "the manager's successor" });
    c.check("(setup) the manager was recycled", !!next, JSON.stringify(rec).slice(0, 200));
    c.eq("the recycle carries the re-pinned row forward, not the agent's newer grant", [next.connections ?? [], (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === agent.id).connections], [[], [conn.id]]);
    const stale = await c.api.post(`/api/sessions/${id}/repin-grants`);
    c.eq("a session its recycle superseded refuses and names the successor", [stale.status, stale.json?.error?.includes(next.id)], [409, true]);
    c.eq("and files no further event for it", (await eventsOf("grants_repinned", id)).length, 3);

    const archivedRow = await waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${w.id}`); return r.status === 200 ? r : null; }, { what: "the stopped worker archived" });
    c.check("(setup) the stopped worker is archived", archivedRow.status === 200, archivedRow.text.slice(0, 200));
    const gone = await c.api.post(`/api/sessions/${w.id}/repin-grants`);
    c.eq("an archived session refuses", [gone.status, /archiv/i.test(gone.json?.error ?? "")], [409, true]);
    c.eq("and files no further event for it", (await eventsOf("grants_repinned", w.id)).length, 1);
  }),
];
