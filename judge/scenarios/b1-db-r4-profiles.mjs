// B1 DB round 4, profiles (TS test profiles-crud): a deleted profile leaves a harmless dangling reference, a reset restores a bundled one by name, and an agent's profile can be set, kept and cleared.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const EDITABLE = ["role", "description", "allowDelta", "skills", "model", "icon"];
const pick = (p) => Object.fromEntries(EDITABLE.map((k) => [k, p[k] ?? null]));

export default [
  own("db-profile-delete-reset-and-assignment-leave-agents-spawnable", "deleting a profile succeeds and an unknown id is a no-op, an agent that still names the deleted profile spawns as a plain session with its own prompt, resetting an edited bundled profile restores every shipped field on the same row while an unknown id and a user-made profile answer 404, an agent's profile is set, kept by a patch that omits it and cleared by null, and a manager-profile agent spawns as a manager by default but as a plain session when started plain", ["POST /api/profiles", "PUT /api/profiles/:id", "DELETE /api/profiles/:id", "POST /api/profiles/:id/reset", "POST /api/agents/:id", "POST /api/agents/:id/sessions"], async (c) => {
    const p = await c.project();
    const made = await c.api.post("/api/profiles", { name: "Disposable", role: "worker", description: "tmp", allowDelta: [], skills: null, model: null, icon: null });
    c.status("a profile is created", made, 201);
    const a = await c.agent(p.id, "Dangle");
    c.status("the agent gets its own prompt", await c.api.post(`/api/agents/${a.id}`, { startupPrompt: "agent own prompt", profileId: made.json.id }), 200);
    c.eq("the profile is deleted", [(await c.api.del(`/api/profiles/${made.json.id}`)).json?.ok, (await c.api.get(`/api/profiles/${made.json.id}`)).status], [true, 404]);
    c.eq("deleting an unknown id is a no-op", (await c.api.del("/api/profiles/no-such-profile")).json, { ok: true });
    c.eq("the agent still carries the dangling profile id", (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((x) => x.id === a.id).profileId, made.json.id);
    const dangling = await c.api.post(`/api/agents/${a.id}/sessions`, {});
    c.status("the agent still spawns", dangling, 200);
    await waitFor(() => c.bootOf(dangling.json.id), { what: "the dangling agent's engine boot" });
    c.eq("as a session with no role", dangling.json.role ?? null, null);
    await waitFor(() => c.promptsOf(dangling.json.id).length >= 1, { what: "the kickoff prompt" });
    c.check("whose first prompt carries the agent's own prompt", c.promptsOf(dangling.json.id)[0].includes("agent own prompt"), c.promptsOf(dangling.json.id)[0]);

    const dev = (await c.api.get("/api/profiles")).json.find((x) => x.name === "Dev");
    const shipped = pick(dev);
    c.status("a bundled profile is edited away from its shipped fields", await c.api.put(`/api/profiles/${dev.id}`, { role: "manager", description: "HACKED", allowDelta: ["Bash(rm:*)"], skills: ["x"], model: "m", icon: "💀" }), 200);
    const edited = (await c.api.get(`/api/profiles/${dev.id}`)).json;
    c.eq("the edit took", [edited.role, edited.description, edited.icon], ["manager", "HACKED", "💀"]);
    const reset = await c.api.post(`/api/profiles/${dev.id}/reset`);
    c.status("a reset", reset, 200);
    const after = (await c.api.get(`/api/profiles/${dev.id}`)).json;
    c.eq("restores every shipped field on the same row", [pick(after), after.id], [shipped, dev.id]);
    c.eq("a reset of an unknown id answers 404", (await c.api.post("/api/profiles/no-such-profile/reset")).status, 404);
    const custom = await c.api.post("/api/profiles", { name: "My Custom Profile", role: null, description: "mine", allowDelta: [], skills: null, model: null, icon: null });
    c.eq("and so does a reset of a profile that is not a bundled one", (await c.api.post(`/api/profiles/${custom.json.id}/reset`)).status, 404);

    const b = await c.agent(p.id, "Assign");
    const agentOf = async () => (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((x) => x.id === b.id);
    c.eq("an agent starts with no profile", (await agentOf()).profileId, null);
    await c.api.post(`/api/agents/${b.id}`, { profileId: dev.id });
    c.eq("the profile is set", (await agentOf()).profileId, dev.id);
    await c.api.post(`/api/agents/${b.id}`, { name: "Renamed" });
    c.eq("a patch that omits profileId keeps it", [(await agentOf()).profileId, (await agentOf()).name], [dev.id, "Renamed"]);
    await c.api.post(`/api/agents/${b.id}`, { profileId: null });
    c.eq("null clears it", (await agentOf()).profileId, null);

    const mgrProfile = await c.api.post("/api/profiles", { name: "Orchestrator-ForcePlain", role: "manager", description: "rig blurb", allowDelta: [], skills: null, model: null, icon: null });
    c.status("a manager-role profile is created", mgrProfile, 201);
    const m = await c.agent(p.id, "Managed");
    await c.api.post(`/api/agents/${m.id}`, { startupPrompt: "AGENT_OWN", profileId: mgrProfile.json.id });
    const byDefault = await c.api.post(`/api/agents/${m.id}/sessions`, {});
    c.eq("a manager-profile agent started with no role spawns as a manager", [byDefault.status, byDefault.json.role], [200, "manager"]);
    const plain = await c.api.post(`/api/agents/${m.id}/sessions`, { role: "plain" });
    c.eq("started plain it spawns with no role", [plain.status, plain.json.role ?? null], [200, null]);
  }),
];
