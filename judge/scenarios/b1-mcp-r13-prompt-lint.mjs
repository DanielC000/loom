// B1 MCP round 13: agent_create and agent_update on the Setup and Lead surfaces warn, never block, when a startupPrompt names a tool outside the agent's resolved role surface (TS test agent-prompt-lint).
import { lead, setup } from "../lib/surfaces.mjs";
import { own } from "../lib/runner.mjs";

const warning = (...tools) => `startupPrompt names tool(s) not on this agent's resolved role surface: ${tools.join(", ")}. Double-check the role/profile actually has access, or the agent will burn failed lookups at runtime.`;
const warned = (r) => ("promptWarning" in r ? r.promptWarning : null);

export default [
  own("mcp-agent-create-and-update-warn-about-a-prompt-tool-outside-the-roles-surface-and-never-block", "agent_create and agent_update on the Setup assistant and the Lead answer the saved agent with an exact promptWarning naming each tool the prompt names that the resolved role cannot call (the bare name and the mcp__ form, an off-surface manager tool in a worker prompt, an unconditional connection tool without a connection), and no promptWarning key for an on-surface tool, plain prose, an unknown snake_case word, a companion tool, an empty prompt or a profile-less agent naming only a task tool; a patch that touches only the name or only the profile re-reads the stored prompt against the resolved profile", ["agent_create", "agent_update", "profile_create", "GET /api/projects/:id/agents"], async (c) => {
    const L = await lead(c);
    const S = await setup(c);
    const project = await c.project();
    const prof = async (role) => (await L.call("profile_create", { profile: { name: c.uniq(`lint-${role}`), role, description: `a ${role} profile` } })).id;
    const worker = await prof("worker");
    const manager = await prof("manager");
    c.check("(setup) the worker and the manager profiles exist", !!worker && !!manager && worker !== manager, JSON.stringify([worker, manager]));
    const stored = async (id) => (await c.api.get(`/api/projects/${project.id}/agents`)).json.find((a) => a.id === id);
    const make = async (surface, prompt, profileId) => surface.call("agent_create", { projectId: project.id, name: c.uniq("lint"), startupPrompt: prompt, ...(profileId ? { profileId } : {}) });

    const bare = await make(S, "Maintain ONE rolling vault note (vault_write, keep it under 4KB).", worker);
    c.eq("setup agent_create: the bare name of a tool a worker cannot call is warned about, whole, and the agent is saved with its prompt", [bare.error ?? null, warned(bare), (await stored(bare.id))?.startupPrompt], [null, warning("vault_write"), "Maintain ONE rolling vault note (vault_write, keep it under 4KB)."]);
    const qualified = await make(L, "Use mcp__loom-platform__vault_write to save your findings.", worker);
    c.eq("lead agent_create: the mcp__ form names the same bare tool in the warning", [qualified.error ?? null, warned(qualified)], [null, warning("vault_write")]);
    const managerOnly = await make(S, "Call worker_spawn to start your own sub-workers.", worker);
    c.eq("setup agent_create: a manager-only tool named in a worker prompt is warned about", [managerOnly.error ?? null, warned(managerOnly)], [null, warning("worker_spawn")]);
    const noConnection = await make(S, "Call authenticated_request for the API.", worker);
    c.eq("setup agent_create: authenticated_request is warned about while the agent has no connection", [noConnection.error ?? null, warned(noConnection)], [null, warning("authenticated_request")]);
    const both = await make(S, "Call worker_spawn then vault_write then worker_spawn.", worker);
    c.eq("setup agent_create: each offending tool is named once, sorted by name", [both.error ?? null, warned(both)], [null, warning("vault_write", "worker_spawn")]);

    const clean = {};
    for (const [name, prompt, profileId] of [
      ["on-surface tools", "Call worker_report when done, and run_gate before that.", worker],
      ["plain prose", "Please read the list of tasks and get a summary before you write your report.", worker],
      ["an unknown snake_case word", "Set the retry_count and max_attempts before looping.", worker],
      ["a companion tool on a worker", "Use chat_reply to answer the user.", worker],
      ["a companion tool on a manager", "Use chat_reply to answer the user.", manager],
      ["a manager tool on a manager", "Call worker_spawn to fan out.", manager],
      ["an empty prompt", "", worker],
      ["a task tool with no profile", "Call tasks_list first.", undefined],
    ]) {
      const r = await make(S, prompt, profileId);
      clean[name] = [r.error ?? null, "promptWarning" in r, typeof r.id];
    }
    c.eq("setup agent_create: none of those prompts is warned about, and each agent is saved", clean, Object.fromEntries(Object.keys(clean).map((k) => [k, [null, false, "string"]])));
    const plain = await make(S, "Call worker_spawn and worker_report.", undefined);
    c.eq("setup agent_create: a profile-less agent has no orchestration tools, so both are warned about", [plain.error ?? null, warned(plain)], [null, warning("worker_report", "worker_spawn")]);

    const patched = await S.call("agent_update", { agentId: bare.id, startupPrompt: "Call worker_spawn to fan out sub-workers." });
    c.eq("setup agent_update: the new prompt is the one linted, and it is saved", [patched.error ?? null, warned(patched), (await stored(bare.id))?.startupPrompt], [null, warning("worker_spawn"), "Call worker_spawn to fan out sub-workers."]);
    const renamed = await S.call("agent_update", { agentId: bare.id, name: c.uniq("renamed") });
    c.eq("setup agent_update: a patch that touches only the name warns about the unchanged stored prompt", [renamed.error ?? null, warned(renamed)], [null, warning("worker_spawn")]);
    const fixed = await S.call("agent_update", { agentId: bare.id, startupPrompt: "Call worker_report when done." });
    const renamedClean = await S.call("agent_update", { agentId: bare.id, name: c.uniq("renamed-clean") });
    c.eq("setup agent_update: a corrected prompt carries no warning key, nor does a later name-only patch", [fixed.error ?? null, "promptWarning" in fixed, renamedClean.error ?? null, "promptWarning" in renamedClean], [null, false, null, false]);

    const reprofiled = await L.call("agent_update", { agentId: managerOnly.id, profileId: manager });
    c.eq("lead agent_update: a profile-only patch re-reads the stored worker_spawn prompt against the manager profile, where it is on the surface", [reprofiled.error ?? null, "promptWarning" in reprofiled, (await stored(managerOnly.id))?.profileId], [null, false, manager]);
    const back = await L.call("agent_update", { agentId: managerOnly.id, profileId: worker });
    c.eq("lead agent_update: switching back to the worker profile warns about the same stored prompt", [back.error ?? null, warned(back)], [null, warning("worker_spawn")]);
    const leadFix = await L.call("agent_update", { agentId: qualified.id, startupPrompt: "Report via worker_report." });
    c.eq("lead agent_update: a corrected clean prompt carries no warning key", [leadFix.error ?? null, "promptWarning" in leadFix], [null, false]);

    const restProfile = async (extra) => { const r = await c.api.post("/api/profiles", { name: c.uniq("lint-rest"), ...extra }); if (r.status !== 201) throw new Error(`profile ${r.status} ${r.text}`); return r.json.id; };
    const restAgent = async (profileId) => {
      const made = await c.api.post(`/api/projects/${project.id}/agents`, { name: c.uniq("lint-rest"), startupPrompt: "start" });
      const bound = await c.api.post(`/api/agents/${made.json.id}`, { profileId });
      if (made.status !== 201 || bound.status !== 200 || (await stored(made.json.id))?.profileId !== profileId) throw new Error(`agent ${made.status} ${bound.status} ${bound.text}`);
      return made.json.id;
    };
    const vaultAgent = await restAgent(await restProfile({ role: "worker", vaultWrite: true }));
    const assistantAgent = await restAgent(await restProfile({ role: "assistant", restrictedTools: true }));
    const ownedPrompt = async (agentId, prompt) => { const r = await L.call("agent_update", { agentId, startupPrompt: prompt }); return [r.error ?? null, r.promptWarning ?? false]; };
    c.eq("(control) the same vault_write prompt on a vaultWrite-less worker agent is warned about", [(await L.call("agent_update", { agentId: bare.id, startupPrompt: "Use vault_write to save your note." })).promptWarning ?? null], [warning("vault_write")]);
    c.eq("lead agent_update: vault_write is not warned about on an agent whose profile carries vaultWrite, which only the human route can assign", await ownedPrompt(vaultAgent, "Use vault_write to save your note."), [null, false]);
    c.eq("lead agent_update: chat_reply is not warned about on an assistant-role agent, which only the human route can assign", await ownedPrompt(assistantAgent, "Use chat_reply to answer the user."), [null, false]);
  }, { own: true }),
];
