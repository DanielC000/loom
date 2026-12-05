// Profile and agent-binding REST the web e2e suite leans on: grant-reach events, harness persistence and codex incompatibility, role set/clear, agent re-binding.
import { S } from "../lib/runner.mjs";

const reach = async (c, profileId) => (await c.api.get("/api/orchestration/events?kinds=profile_grant_reach")).json.filter((e) => e.detail?.profileId === profileId);
const profile = async (c, id) => (await c.api.get(`/api/profiles/${id}`)).json;

export default [
  S("e2e-profile-grant-reach-and-role", "widening a profile's grants or role files one profile_grant_reach event naming the added keys, the bound agents and the role change; a non-widening edit files none; role clears back to null", ["PUT /api/profiles/:id", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const prof = (await c.api.post("/api/profiles", { name: c.uniq("prof") })).json;
    c.eq("a new profile has no grants and no role", [prof.browserTesting, prof.vaultWrite, prof.restrictedTools, prof.role], [false, false, false, null]);
    const bound = await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.id });
    c.status("bind the agent", bound, 200);
    c.eq("the binding is on the agent row", bound.json.profileId, prof.id);
    c.eq("no reach event before any widening", (await reach(c, prof.id)).length, 0);

    const widen = await c.api.put(`/api/profiles/${prof.id}`, { browserTesting: true });
    c.status("widen browserTesting", widen, 200);
    c.eq("the PUT response itself carries the reach", [widen.json.grantReach?.addedKeys, widen.json.grantReach?.agentCount, widen.json.grantReach?.agents?.map((a) => a.id)], [["browserTesting"], 1, [agent.id]]);
    let ev = await reach(c, prof.id);
    c.eq("exactly one event, with source rest, the added key and the agent count", [ev.length, ev[0]?.detail.addedKeys, ev[0]?.detail.agentCount, ev[0]?.detail.source], [1, ["browserTesting"], 1, "rest"]);
    c.eq("the event names the bound agent and its project", ev[0]?.detail.agents?.map((a) => [a.id, a.projectId]), [[agent.id, p.id]]);

    c.status("a description edit", await c.api.put(`/api/profiles/${prof.id}`, { description: "a blurb" }), 200);
    c.eq("a non-widening edit files no event and keeps the grant", [(await reach(c, prof.id)).length, (await profile(c, prof.id)).description, (await profile(c, prof.id)).browserTesting], [1, "a blurb", true]);

    c.status("widen vaultWrite", await c.api.put(`/api/profiles/${prof.id}`, { vaultWrite: true }), 200);
    ev = await reach(c, prof.id);
    c.eq("a second event naming only the newly added key", [ev.length, ev.map((e) => e.detail.addedKeys).sort()], [2, [["browserTesting"], ["vaultWrite"]]]);

    c.status("set a role", await c.api.put(`/api/profiles/${prof.id}`, { role: "worker" }), 200);
    ev = await reach(c, prof.id);
    const roleEv = ev.find((e) => e.detail.addedKeys?.includes("role"));
    c.eq("a role change files an event with the role change", [roleEv?.detail.addedKeys, roleEv?.detail.roleChange], [["role"], { from: null, to: "worker" }]);
    c.eq("the role persisted", (await profile(c, prof.id)).role, "worker");
    c.status("clear the role", await c.api.put(`/api/profiles/${prof.id}`, { role: null }), 200);
    c.eq("it clears back to null", (await profile(c, prof.id)).role, null);
    c.status("a bogus role is refused", await c.api.put(`/api/profiles/${prof.id}`, { role: "emperor" }), 400);
    c.eq("and the role stays cleared", (await profile(c, prof.id)).role, null);

    const other = (await c.api.post("/api/profiles", { name: c.uniq("prof2") })).json;
    c.eq("re-bind the agent to another profile", (await c.api.post(`/api/agents/${agent.id}`, { profileId: other.id })).json.profileId, other.id);
    const before = (await reach(c, prof.id)).length;
    c.status("widen the profile that no agent uses any more", await c.api.put(`/api/profiles/${prof.id}`, { documentConversion: true }), 200);
    const after = await reach(c, prof.id);
    const orphan = after.find((e) => e.detail.addedKeys?.includes("documentConversion"));
    c.eq("a widening that reaches no agent still files one event, with a zero reach", [after.length, orphan?.detail.agentCount, orphan?.detail.agents], [before + 1, 0, []]);
    c.eq("a bound-agent list read shows the new binding", (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === agent.id).profileId, other.id);
  }),

  S("e2e-profile-harness-persistence", "a profile's harness persists, a partial PUT omitting it keeps it with its siblings, codex is refused alongside restrictedTools, and a clear-then-switch lands atomically", ["PUT /api/profiles/:id", "POST /api/profiles"], async (c) => {
    const created = await c.api.post("/api/profiles", { name: c.uniq("prof"), harness: "codex" });
    c.status("create a codex profile", created, 201);
    c.eq("harness stored on create", created.json.harness, "codex");
    const id = created.json.id;
    c.status("a partial PUT omitting harness", await c.api.put(`/api/profiles/${id}`, { description: "partial", model: "some-model" }), 200);
    const kept = await profile(c, id);
    c.eq("harness and the sibling fields survived", [kept.harness, kept.description, kept.model], ["codex", "partial", "some-model"]);
    const rt = await c.api.put(`/api/profiles/${id}`, { restrictedTools: true });
    c.status("restrictedTools on a codex profile", rt, 400);
    c.eq("the refusal names the combination", rt.json?.error.startsWith('invalid profile: restrictedTools is not supported on harness "codex"'), true);
    c.eq("the refused write changed nothing", [(await profile(c, id)).harness, (await profile(c, id)).restrictedTools], ["codex", false]);
    const claude = (await c.api.post("/api/profiles", { name: c.uniq("prof"), restrictedTools: true, browserTesting: true })).json;
    c.eq("a claude-side profile may carry them", [claude.restrictedTools, claude.browserTesting, claude.harness], [true, true, undefined]);
    const rejected = await c.api.put(`/api/profiles/${claude.id}`, { harness: "codex" });
    c.status("switching it to codex while restrictedTools is stored", rejected, 400);
    c.eq("it stays unset", (await profile(c, claude.id)).harness, undefined);
    const sw = await c.api.put(`/api/profiles/${claude.id}`, { harness: "codex", restrictedTools: false, browserTesting: false });
    c.status("clearing the blockers in the same save", sw, 200);
    const done = await profile(c, claude.id);
    c.eq("the harness landed and exactly the cleared fields flipped", [done.harness, done.restrictedTools, done.browserTesting, done.documentConversion], ["codex", false, false, false]);
    c.status("an unknown harness is refused", await c.api.put(`/api/profiles/${claude.id}`, { harness: "gpt" }), 400);
    c.status("an unknown profile is a 404", await c.api.put("/api/profiles/00000000-0000-4000-8000-000000000000", { description: "x" }), 404);
    c.status("delete the profile", await c.api.del(`/api/profiles/${id}`), 200);
    c.status("and it is gone", await c.api.get(`/api/profiles/${id}`), 404);
  }),

  S("e2e-profile-document-conversion-and-agent-connection-grant", "documentConversion reads back on the profile after a PUT and clears again, and a connection grant is stored on the AGENT row while the bound profile gains nothing", ["PUT /api/profiles/:id", "GET /api/profiles/:id", "POST /api/agents/:id", "GET /api/agents"], async (c) => {
    const prof = (await c.api.post("/api/profiles", { name: c.uniq("dc") })).json;
    c.eq("a new profile starts with documentConversion off", (await profile(c, prof.id)).documentConversion, false);
    c.status("turn documentConversion on", await c.api.put(`/api/profiles/${prof.id}`, { documentConversion: true }), 200);
    c.eq("a profile GET reads it back on", (await profile(c, prof.id)).documentConversion, true);
    c.status("turn it off again", await c.api.put(`/api/profiles/${prof.id}`, { documentConversion: false }), 200);
    c.eq("and reads back off", (await profile(c, prof.id)).documentConversion, false);

    const p = await c.project();
    const agent = await c.agent(p.id);
    const bound = await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.id });
    c.status("bind the agent", bound, 200);
    const conn = await c.api.post("/api/connections", { name: c.uniq("cn"), host: "api.example.com", authScheme: "bearer", secret: "s" });
    c.status("create a connection", conn, 201);
    c.onDone(async () => { await c.api.del(`/api/connections/${conn.json.id}`); });
    const listed = async () => (await c.api.get("/api/agents")).json.find((a) => a.id === agent.id);
    c.eq("the agent grants nothing by default", (await listed()).connections ?? [], []);
    c.status("grant the connection on the agent", await c.api.post(`/api/agents/${agent.id}`, { connections: [conn.json.id] }), 200);
    c.eq("the grant reads back on the agent list", (await listed()).connections, [conn.json.id]);
    c.eq("the bound profile gained nothing", (await profile(c, prof.id)).connections ?? [], []);
    c.status("revoke it with an empty list", await c.api.post(`/api/agents/${agent.id}`, { connections: [] }), 200);
    c.eq("the grant is gone", (await listed()).connections ?? [], []);
  }),
];
