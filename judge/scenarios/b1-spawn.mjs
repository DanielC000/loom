// B1 strengthening: the per-role --disallowedTools composition (TS tests disallow-prompt-tools, disallow-harness-scheduling-tools).
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

const PROMPT = ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"];
const TRACKING = ["TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate"];
const SCHEDULING = ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"];
const RESTRICTED = ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Task", "Agent", "WebFetch", "WebSearch"];
const WORKER_ONLY = ["Artifact", "Workflow"];

const EXPECTED = {
  plain: null,
  manager: [...TRACKING, ...SCHEDULING],
  worker: [...PROMPT, ...SCHEDULING, ...WORKER_ONLY],
  setup: [...PROMPT, ...SCHEDULING],
  auditor: [...PROMPT, ...TRACKING, ...SCHEDULING],
  "workspace-auditor": [...PROMPT, ...SCHEDULING],
  assistant: [...PROMPT, ...SCHEDULING, ...RESTRICTED],
};

const disallowed = (boot) => {
  const i = boot.argv.indexOf("--disallowedTools");
  if (i < 0) return null;
  const out = [];
  for (let j = i + 1; j < boot.argv.length && !boot.argv[j].startsWith("-"); j++) out.push(...boot.argv[j].split(/[\s,]+/).filter(Boolean));
  return out;
};

export default [
  S("session-spawn-disallowed-tools-per-role", "every role spawns with exactly its own --disallowedTools list in a fixed order placed before --strict-mcp-config, and a resumed session keeps it", ["spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const seen = {};
    for (const role of Object.keys(EXPECTED).filter((x) => x !== "worker" && x !== "assistant")) {
      const r = await c.api.post(`/api/agents/${a.id}/sessions`, { role });
      if (r.status !== 200 && r.status !== 201) { seen[role] = `HTTP ${r.status}`; continue; }
      const boot = await waitFor(() => c.bootOf(r.json.id), { what: `${role} engine booted` });
      seen[role] = { id: r.json.id, list: disallowed(boot), argv: boot.argv };
    }
    const mgr = await c.manager(p);
    const w0 = await c.worker(mgr);
    await c.idle(w0.id);
    seen.worker = { id: w0.id, argv: c.bootOf(w0.id).argv, list: disallowed(c.bootOf(w0.id)) };
    const comp = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    const compBoot = await waitFor(() => c.bootOf(comp.json.sessionId), { what: "assistant engine booted" });
    seen.assistant = { id: comp.json.sessionId, argv: compBoot.argv, list: disallowed(compBoot) };
    for (const [role, want] of Object.entries(EXPECTED)) {
      const got = seen[role];
      if (typeof got === "string") { c.check(`a ${role} session starts`, false, got); continue; }
      c.eq(`${role}: exact disallowed list and order`, got.list, want);
      if (want) {
        const at = got.argv.indexOf("--disallowedTools");
        c.check(`${role}: --disallowedTools sits before --strict-mcp-config`, at >= 0 && at < got.argv.indexOf("--strict-mcp-config"), got.argv.filter((x) => x.startsWith("-")).join(" "));
      }
    }

    const w = seen.worker;
    if (typeof w !== "string" && w) {
      const before = c.bootCount(w.id);
      await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" });
      await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "worker stopped" });
      c.status("the worker resumes", await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
      const relaunched = await c.bootAfter(w.id, before, { timeoutMs: 40000 });
      c.eq("a resumed worker keeps its disallowed list", disallowed(relaunched), EXPECTED.worker);
    }
  }),
  own("session-spawn-disallowed-tools-platform-lead", "the Platform Lead spawns with the task-tracking tools disallowed and nothing else, before --strict-mcp-config", ["spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = await c.session(home.agents[0].id, "platform");
    const boot = c.bootOf(lead.id);
    c.eq("exact list", disallowed(boot), TRACKING);
    c.check("placed before --strict-mcp-config", boot.argv.indexOf("--disallowedTools") < boot.argv.indexOf("--strict-mcp-config"), boot.argv.filter((x) => x.startsWith("-")).join(" "));
  }),
];
