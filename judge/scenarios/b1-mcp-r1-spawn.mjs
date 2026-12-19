// B1 MCP round 1: worker_spawn's refusals and id resolution (TS tests worker-spawn-agent-gate, worker-spawn-task-gate, worker-spawn-held-guard, worker-spawn-deferred-guard, worker-spawn-agent-name, worker-spawn-task-prefix).
import { own } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  own("mcp-worker-spawn-refuses-bad-agents-and-tasks-without-side-effects", "worker_spawn refuses an omitted, unknown, manager-role or platform-role agent, an unknown, foreign-project or done-lane task, and a held card (alone or also deferred), creating no session each time, while a deferred card spawns and agent names, slugs and task id prefixes resolve", ["worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const other = await c.project();
    c.status("the human raises this project's worker cap", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { config: { orchestration: { maxConcurrentWorkers: 8 } } }), 200);
    const mkProfile = async (role) => (await c.api.post("/api/profiles", { name: c.uniq(`sp-${role}`), role })).json;
    const mkAgent = async (name, profileId) => {
      const a = (await c.api.post(`/api/projects/${mgr.p.id}/agents`, { name })).json;
      if (!profileId) return a;
      return (await c.api.post(`/api/agents/${a.id}`, { profileId })).json;
    };
    const mkTask = async (title, patch) => {
      const t = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title })).json;
      if (patch) c.status(`patch ${title}`, await c.api.post(`/api/tasks/${t.id}`, patch), 200);
      return t;
    };
    const mgrProfile = await mkProfile("manager");
    const platProfile = await mkProfile("platform");
    c.check("both rigs exist", !!mgrProfile.id && !!platProfile.id, JSON.stringify([mgrProfile, platProfile]).slice(0, 300));
    const agentMgr = await mkAgent("Orchestrator-like", mgrProfile.id);
    const agentPlat = await mkAgent("Plat-like", platProfile.id);
    const dev = await mkAgent("Dev");
    const qa = await mkAgent("QA Tester");
    c.check("every agent was created, the rigged ones with their profile", !!agentMgr.id && agentMgr.profileId === mgrProfile.id && !!agentPlat.id && agentPlat.profileId === platProfile.id && [dev, qa].every((a) => !!a.id), JSON.stringify([agentMgr, agentPlat, dev, qa].map((a) => [a.id, a.profileId, a.error])) + JSON.stringify([mgrProfile.id, platProfile.id]));

    const spawn = (args) => mgr.orch.call("worker_spawn", { kickoffPrompt: "judge kickoff", ...args });
    const sessionCount = async () => (await c.api.get("/api/sessions")).json.length;
    const refused = async (label, args, ...needles) => {
      const nSessions = await sessionCount();
      const r = await spawn(args);
      c.check(`${label} is refused naming ${needles.map((n) => JSON.stringify(n)).join(" and ")}`, r.isError === true || !!errOf(r.data), JSON.stringify(r.data).slice(0, 300));
      const text = errOf(r.data) || (typeof r.data === "string" ? r.data : "");
      for (const n of needles) c.check(`${label}: the refusal says ${JSON.stringify(n)}`, text.includes(n), text.slice(0, 400));
      c.eq(`${label}: no session was created`, await sessionCount(), nSessions);
      return text;
    };
    const ok = async (label, args) => {
      const r = await spawn(args);
      c.check(`${label} spawns a worker`, !r.isError && !!r.data?.workerSessionId, JSON.stringify(r.data).slice(0, 300));
      return r.data;
    };

    const t1 = await mkTask("feat(judge): spawn target one");
    c.check("an omitted agentId is refused by the tool schema, naming agentId", await mgr.orch.call("worker_spawn", { taskId: t1.id, kickoffPrompt: "judge kickoff" }).then((r) => r.isError === true && /agentId/.test(typeof r.data === "string" ? r.data : JSON.stringify(r.data)), () => false));
    await refused("an unknown agentId", { agentId: "nope", taskId: t1.id }, "does not resolve");
    await refused("a manager-role agent", { agentId: agentMgr.id, taskId: t1.id }, "Orchestrator-like");
    await refused("a platform-role agent", { agentId: agentPlat.id, taskId: t1.id }, "platform-role");
    await refused("a misspelt agent name", { agentId: "Dve", taskId: t1.id }, "does not resolve to an existing agent", "did you mean", "'Dev'");
    const foreignAgent = (await c.api.post(`/api/projects/${other.id}/agents`, { name: "Foreigner" })).json;
    c.check("the foreign agent exists", !!foreignAgent.id);
    await refused("an agent name of another project", { agentId: "Foreigner", taskId: t1.id }, "does not resolve to an existing agent", "did you mean");

    const foreignTask = (await c.api.post(`/api/projects/${other.id}/tasks`, { title: "feat(judge): foreign card" })).json;
    const doneTask = await mkTask("feat(judge): finished card", { columnKey: "done" });
    await refused("an unknown task id", { agentId: dev.id, taskId: "00000000-0000-4000-8000-000000000000" }, "does not resolve");
    await refused("a too-short truncated task id with a trailing space", { agentId: dev.id, taskId: `${t1.id.slice(0, 5)} ` }, "does not resolve");
    await refused("a task of another project", { agentId: dev.id, taskId: foreignTask.id }, "does not resolve");
    await refused("a done-lane task", { agentId: dev.id, taskId: doneTask.id }, "terminal");
    c.eq("the done card stayed in its lane", (await c.api.get(`/api/tasks/${doneTask.id}`)).json.columnKey, "done");

    const held = await mkTask("feat(judge): held card", { held: true });
    const heldAndDeferred = await mkTask("feat(judge): held and deferred card", { held: true, deferred: true });
    const deferredOnly = await mkTask("feat(judge): deferred card", { deferred: true });
    const heldLane = (await c.api.get(`/api/tasks/${held.id}`)).json.columnKey;
    await refused("a held card", { agentId: dev.id, taskId: held.id }, "HELD");
    await refused("a card that is both held and deferred", { agentId: dev.id, taskId: heldAndDeferred.id }, "HELD");
    c.eq("a refused spawn never moved the held card", (await c.api.get(`/api/tasks/${held.id}`)).json.columnKey, heldLane);
    c.eq("and the held flag is still set", (await c.api.get(`/api/tasks/${held.id}`)).json.held, true);
    const dRes = await ok("a deferred card that is not held", { agentId: dev.id, taskId: deferredOnly.id });
    c.eq("its worker is bound to it", (await c.sessionRow(dRes.workerSessionId))?.taskId, deferredOnly.id);

    const byName = await ok("an agent named by its exact name", { agentId: "QA Tester", taskId: (await mkTask("feat(judge): by name")).id });
    const rowName = await c.sessionRow(byName.workerSessionId);
    c.eq("it binds the named agent and role worker", [rowName?.agentId, rowName?.role], [qa.id, "worker"]);
    const bySlug = await ok("an agent named by its slug", { agentId: "qa-tester", taskId: (await mkTask("feat(judge): by slug")).id });
    c.eq("the slug binds the same agent", (await c.sessionRow(bySlug.workerSessionId))?.agentId, qa.id);
    const prefixTask = await mkTask("feat(judge): by prefix");
    const byPrefix = await ok("an 8-character task id prefix", { agentId: dev.id, taskId: prefixTask.id.slice(0, 8) });
    c.eq("it binds the right task and moves it to in_progress", [(await c.sessionRow(byPrefix.workerSessionId))?.taskId, (await c.api.get(`/api/tasks/${prefixTask.id}`)).json.columnKey], [prefixTask.id, "in_progress"]);
    const fullTask = await mkTask("feat(judge): by full id");
    const byFull = await ok("a full task id", { agentId: dev.id, taskId: fullTask.id });
    c.eq("it binds the task too", (await c.sessionRow(byFull.workerSessionId))?.taskId, fullTask.id);
    const trimTask = await mkTask("feat(judge): by padded id");
    const byTrim = await ok("a task id with surrounding spaces", { agentId: dev.id, taskId: ` ${trimTask.id} ` });
    c.eq("it is trimmed and binds the real task", (await c.sessionRow(byTrim.workerSessionId))?.taskId, trimTask.id);
  }),
];
