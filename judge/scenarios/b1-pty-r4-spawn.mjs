// B1 pty round 4: what a spawn is started with when the agent's profile or the project's own settings narrow it (TS tests restricted-tools-spawn, assistant-transcript-read-deny).
// Both are read from the fake engine's boot record: its argv and the parsed `--settings` file.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const variadicAfter = (argv, flag) => { const i = argv.indexOf(flag); if (i < 0) return null; const out = []; for (let k = i + 1; k < argv.length && !argv[k].startsWith("-"); k++) out.push(argv[k]); return out; };
const RESTRICTED = ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Task", "Agent", "WebFetch", "WebSearch"];
const HUMAN_PROMPT = ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"];
const BLANKET = "Read(~/.claude/projects/**)";
const CUSTOM = "Bash(rm -rf /:*)";
const sorted = (xs) => [...xs].sort();

const profiledAgent = async (c, project, role, extra) => {
  const prof = await c.api.post("/api/profiles", { name: c.uniq(`r4-${role}`), role, ...extra });
  c.status(`(setup) a ${role} profile is created`, prof, 201);
  const agent = await c.agent(project.id);
  c.status("(setup) the profile is bound to a new agent", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.json.id }), 200);
  return { ...agent, profileId: prof.json.id };
};
const stopHard = async (c, id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `${id} stopped` }); };

export default [
  S("pty-restricted-tools-profile-removes-the-dangerous-native-tools-from-the-engine-and-the-flag-survives-resume-and-recycle", "a worker and an assistant started from a profile with restrictedTools on are spawned with the nine dangerous native tools (shell, file writes, sub-agent delegation, web fetch and search) added to their disallowed tools beside the role's own, once each and ahead of the MCP config flags, while a worker of a profile without the flag and a plain session of the same project keep exactly the role's own list (or none), and a resumed and a recycled restricted worker are restricted again; no agent route sets the flag through the project config", ["POST /api/profiles", "worker_spawn", "worker_recycle", "project_update"], async (c) => {
    const p = await c.project(c.uniq("restricted"));
    const mgr = await c.manager(p);
    const lockedAgent = await profiledAgent(c, p, "worker", { restrictedTools: true });
    const openAgent = await profiledAgent(c, p, "worker", { restrictedTools: false });
    const locked = await c.worker(mgr, { title: "feat(judge): locked worker", agent: lockedAgent });
    const open = await c.worker(mgr, { title: "feat(judge): open worker", agent: openAgent });
    const lockedTools = variadicAfter(c.bootOf(locked.id).argv, "--disallowedTools");
    const openTools = variadicAfter(c.bootOf(open.id).argv, "--disallowedTools");
    c.check("(setup) both workers were given a disallowed tools list", Array.isArray(lockedTools) && Array.isArray(openTools), JSON.stringify([lockedTools, openTools]));
    c.eq("every one of the nine restricted native tools is disallowed for the restricted worker", RESTRICTED.filter((t) => !(lockedTools ?? []).includes(t)), []);
    c.eq("the role's own human-prompt tools are still disallowed beside them (a union, not a replacement)", HUMAN_PROMPT.filter((t) => !(lockedTools ?? []).includes(t)), []);
    c.eq("no tool appears twice in the restricted worker's list", (lockedTools ?? []).length, new Set(lockedTools).size);
    c.eq("the worker of the unflagged profile has none of the nine restricted tools disallowed", RESTRICTED.filter((t) => (openTools ?? []).includes(t)), []);
    c.eq("the restricted worker's list is exactly the unflagged worker's list plus the nine", sorted(lockedTools ?? []), sorted([...(openTools ?? []), ...RESTRICTED]));
    c.eq("the role's own tools come first and the restricted ones after them", (lockedTools ?? []).slice(0, (openTools ?? []).length), openTools);
    const argv = c.bootOf(locked.id).argv;
    c.check("the disallowed tools flag comes before the strict MCP config flag, which ends its variadic list", argv.indexOf("--disallowedTools") >= 0 && argv.indexOf("--disallowedTools") < argv.indexOf("--strict-mcp-config"), JSON.stringify(argv.filter((a) => a.startsWith("--"))));

    const listed = (await c.api.get("/api/profiles")).json;
    c.eq("the profiles read back with the flag as stored: on for the restricted one, off for the other", [listed.find((x) => x.id === lockedAgent.profileId)?.restrictedTools, listed.find((x) => x.id === openAgent.profileId)?.restrictedTools], [true, false]);
    c.eq("an assistant profile that leaves the flag out is refused, and one that states it off is accepted", [(await c.api.post("/api/profiles", { name: c.uniq("r4-omit"), role: "assistant" })).status, (await c.api.post("/api/profiles", { name: c.uniq("r4-off"), role: "assistant", restrictedTools: false })).status], [400, 201]);
    const assistantAgent = await profiledAgent(c, p, "assistant", { restrictedTools: true });
    const assistant = await c.startSession(assistantAgent.id, "assistant");
    const assistantTools = variadicAfter(assistant.boot().argv, "--disallowedTools");
    c.check("the restricted assistant's disallowed tools come before the strict MCP config flag as well, and its row says assistant", assistant.boot().argv.indexOf("--disallowedTools") >= 0 && assistant.boot().argv.indexOf("--disallowedTools") < assistant.boot().argv.indexOf("--strict-mcp-config") && (await c.sessionRow(assistant.id)).role === "assistant", JSON.stringify(assistant.boot().argv.filter((a) => a.startsWith("--"))));
    c.eq("a restricted assistant session also has the nine disallowed", RESTRICTED.filter((t) => !(assistantTools ?? []).includes(t)), []);
    const openAssistant = await c.startSession((await profiledAgent(c, p, "assistant", { restrictedTools: false })).id, "assistant");
    const openAssistantTools = variadicAfter(openAssistant.boot().argv, "--disallowedTools");
    c.check("(setup) the unflagged assistant was given a disallowed tools list", Array.isArray(openAssistantTools), JSON.stringify(openAssistantTools));
    c.eq("the restricted assistant's list is exactly the unflagged assistant's list plus the nine, with the role's own tools first", [sorted(assistantTools ?? []), (assistantTools ?? []).slice(0, (openAssistantTools ?? []).length)], [sorted([...(openAssistantTools ?? []), ...RESTRICTED]), openAssistantTools]);
    const plainAgent = await c.agent(p.id);
    const plain = await c.startSession(plainAgent.id, "plain");
    c.eq("a plain session of an agent with no profile has no disallowed tools flag at all", variadicAfter(plain.boot().argv, "--disallowedTools"), null);

    c.eq("the rows carry the flag: on for the restricted worker and assistant, off for the unflagged worker and the plain session", [(await c.sessionRow(locked.id)).restrictedTools, (await c.sessionRow(assistant.id)).restrictedTools, (await c.sessionRow(open.id)).restrictedTools, (await c.sessionRow(plain.id)).restrictedTools], [true, true, false, false]);
    await waitFor(async () => (await c.sessionRow(assistant.id))?.engineSessionId, { what: "the restricted assistant's engine session id" });
    await stopHard(c, assistant.id);
    const fork = await c.api.post(`/api/sessions/${assistant.id}/fork`, {});
    c.status("the stopped restricted assistant is forked", fork, 200);
    const forkBoot = await waitFor(() => c.bootOf(fork.json.id), { what: "the fork booted" });
    c.eq("the fork is an engine fork that is restricted too, and its row says so", [forkBoot.argv.includes("--fork-session"), RESTRICTED.filter((t) => !(variadicAfter(forkBoot.argv, "--disallowedTools") ?? []).includes(t)), (await c.sessionRow(fork.json.id)).restrictedTools], [true, [], true]);
    await waitFor(async () => (await c.sessionRow(locked.id))?.engineSessionId, { what: "the restricted worker's engine session id" });
    const before = c.bootCount(locked.id);
    await stopHard(c, locked.id);
    c.status("the stopped restricted worker is resumed", await c.api.post(`/api/sessions/${locked.id}/resume`, {}), 200);
    const resumed = await c.bootAfter(locked.id, before);
    c.eq("the resumed worker is a resume of the same engine session and has the same disallowed list", [resumed.resumeId != null, sorted(variadicAfter(resumed.argv, "--disallowedTools") ?? [])], [true, sorted(lockedTools ?? [])]);
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: open.id, handoffSummary: "carry on" })).data;
    const recycledLocked = (await mgr.orch.call("worker_recycle", { workerSessionId: locked.id, handoffSummary: "carry on" })).data;
    c.check("(setup) both workers were recycled into a successor", typeof recycled?.newWorkerSessionId === "string" && typeof recycledLocked?.newWorkerSessionId === "string", JSON.stringify([recycled, recycledLocked]).slice(0, 300));
    const successor = await waitFor(() => c.bootOf(recycledLocked.newWorkerSessionId), { what: "the restricted successor booted" });
    c.eq("the successor's row carries the flag too", (await c.sessionRow(recycledLocked.newWorkerSessionId)).restrictedTools, true);
    c.eq("the successor of the restricted worker is restricted too", RESTRICTED.filter((t) => !(variadicAfter(successor.argv, "--disallowedTools") ?? []).includes(t)), []);
    const openSuccessor = await waitFor(() => c.bootOf(recycled.newWorkerSessionId), { what: "the unflagged successor booted" });
    c.eq("the successor of the unflagged worker stays unrestricted", RESTRICTED.filter((t) => (variadicAfter(openSuccessor.argv, "--disallowedTools") ?? []).includes(t)), []);

    const agentWrite = (await mgr.orch.call("project_update", { projectId: p.id, config: { restrictedTools: true } })).data;
    c.eq("a manager cannot turn the flag on through the project config: the write is refused naming the unrecognised key", agentWrite, { error: 'invalid config: (root): Unrecognized key: "restrictedTools"' });
    c.check("(control) the same call with a real config key is accepted", (await mgr.orch.call("project_update", { projectId: p.id, config: { docLint: false } })).data?.id === p.id);
  }),

  S("pty-transcript-deny-is-added-to-the-assistant-auditor-and-workspace-auditor-whatever-the-projects-own-deny-says-and-never-twice", "an assistant, an auditor and a workspace auditor started in a project whose own deny list holds one custom entry carry both that entry and the blanket read deny of the engine transcript root, in a project that already holds the blanket rule they carry it exactly once, and a worker of the custom project carries its own entry and no blanket rule", ["POST /api/agents/:id/sessions", "PATCH /api/projects/:id/config"], async (c) => {
    const custom = await c.project(c.uniq("deny-custom"));
    c.status("(setup) the first project's own deny list holds one custom entry", await c.api.patch(`/api/projects/${custom.id}/config`, { config: { permission: { deny: [CUSTOM] } } }), 200);
    const bare = await c.project(c.uniq("deny-default"));
    const already = await c.project(c.uniq("deny-already"));
    c.status("(setup) the second project's own deny list already holds the blanket rule", await c.api.patch(`/api/projects/${already.id}/config`, { config: { permission: { deny: [BLANKET] } } }), 200);
    const countIn = (boot, rule) => boot.settings.permissions.deny.filter((d) => d === rule).length;
    const boots = {};
    for (const [label, proj] of [["default", bare], ["custom", custom], ["already", already]]) {
      const agent = await c.agent(proj.id);
      boots[`${label} auditor`] = (await c.startSession(agent.id, "auditor")).boot();
      boots[`${label} workspace-auditor`] = (await c.startSession(agent.id, "workspace-auditor")).boot();
      const asst = await profiledAgent(c, proj, "assistant", { restrictedTools: false });
      boots[`${label} assistant`] = (await c.startSession(asst.id, "assistant")).boot();
    }
    for (const [label, boot] of Object.entries(boots)) {
      c.eq(`${label}: the blanket transcript read deny is present exactly once`, countIn(boot, BLANKET), 1);
      if (label.startsWith("custom")) c.eq(`${label}: the project's own custom entry survives beside it, once`, countIn(boot, CUSTOM), 1);
    }
    const mgr = await c.manager(custom);
    const worker = await c.worker(mgr, { title: "feat(judge): deny worker" });
    const wb = c.bootOf(worker.id);
    c.eq("a worker of the custom project keeps the custom entry once and carries no blanket rule over the whole transcript root", [countIn(wb, CUSTOM), countIn(wb, BLANKET)], [1, 0]);
    const plain = (await c.startSession((await c.agent(custom.id)).id, "plain")).boot();
    c.eq("a plain session of the custom project keeps the custom entry once and carries no blanket rule", [countIn(plain, CUSTOM), countIn(plain, BLANKET)], [1, 0]);
    const plainDefault = (await c.startSession((await c.agent(bare.id)).id, "plain")).boot();
    const mgrDefault = await c.manager(bare);
    const workerDefault = c.bootOf((await c.worker(mgrDefault, { title: "feat(judge): default deny worker" })).id);
    c.eq("a plain session and a worker of the default project carry no blanket rule over the whole transcript root", [countIn(plainDefault, BLANKET), countIn(workerDefault, BLANKET)], [0, 0]);
    const plainAlready =(await c.startSession((await c.agent(already.id)).id, "plain")).boot();
    c.eq("a plain session of the project that already holds the blanket rule carries it once, as configured, not doubled", countIn(plainAlready, BLANKET), 1);
  }),
];
