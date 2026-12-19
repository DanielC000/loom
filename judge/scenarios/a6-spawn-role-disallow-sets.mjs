// A.6 invariant 1, the per-role --disallowedTools sets the existing recipe scenario leaves out: setup, auditor, workspace-auditor, assistant, platform and run,
// native task-tracking and role-specific entries. Each role is spawned for real and the set is read from the engine's own argv; the sets are compared as sets (the flag's position is pinned elsewhere).
import { S } from "../lib/runner.mjs";

const HUMAN = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"];
const TASKS = ["TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate"];
const SCHEDULING = ["CronCreate", "CronDelete", "CronList", "RemoteTrigger", "ScheduleWakeup"];
const WORKER_ONLY = ["Artifact", "Workflow"];
const WORKER = [...HUMAN, ...SCHEDULING, ...WORKER_ONLY];
const EXPECTED = {
  worker: WORKER,
  manager: [...TASKS, ...SCHEDULING],
  platform: [...TASKS],
  auditor: [...HUMAN, ...TASKS, ...SCHEDULING],
  setup: [...HUMAN, ...SCHEDULING],
  "workspace-auditor": [...HUMAN, ...SCHEDULING],
};

const toolsOf = (boot) => {
  const i = boot.argv.indexOf("--disallowedTools");
  if (i < 0) return [];
  const out = [];
  for (let j = i + 1; j < boot.argv.length && !boot.argv[j].startsWith("-"); j++) out.push(...boot.argv[j].split(/[\s,]+/).filter(Boolean));
  return out.sort();
};

export default [
  S("session-spawn-disallowed-tools-of-every-role", "every role spawns with exactly its own --disallowedTools set: human-prompt tools for the Loom-driven roles, native task tracking for manager, platform and auditor, self-scheduling for all but platform, the prompt-size pair for a worker only", ["spawn recipe invariant (per-role disallowedTools)"], async (c) => {
    const p = await c.project();
    const got = {};
    const lead = (await c.api.get("/api/setup/home")).json.agents.find((a) => a.name === "Platform");
    c.check("(setup) the seeded Platform agent exists to host the platform-role session", !!lead, "no Platform agent on the workspace home");
    for (const role of Object.keys(EXPECTED).filter((r) => !["manager", "worker"].includes(r))) {
      const s = await c.session(role === "platform" ? lead.id : (await c.agent(p.id)).id, role);
      got[role] = toolsOf(s.boot());
    }
    const profile = await c.api.post("/api/profiles", { name: c.uniq("asst"), role: "assistant", restrictedTools: true });
    c.status("(setup) the assistant profile is created", profile, 201);
    const asst = await c.agent(p.id);
    c.status("(setup) an assistant-role profile is bound to an ordinary agent", await c.api.post(`/api/agents/${asst.id}`, { profileId: profile.json.id }), 200);
    const as = await c.session(asst.id, "assistant");
    c.eq("(setup) the profile's role is what the session spawns as", as.row.role, "assistant");
    got.assistant = toolsOf(as.boot());
    const mgr = await c.manager();
    got.manager = toolsOf(mgr.sess.boot());
    got.worker = toolsOf(c.bootOf((await c.worker(mgr)).id));
    c.check("an assistant session drops the human-prompt and self-scheduling tools, and leaves native task tracking and the worker-only pair allowed", [...HUMAN, ...SCHEDULING].every((x) => got.assistant.includes(x)) && ![...TASKS, ...WORKER_ONLY].some((x) => got.assistant.includes(x)), JSON.stringify(got.assistant));
    for (const [role, want] of Object.entries(EXPECTED)) c.eq(`a ${role} session's --disallowedTools set`, got[role], [...want].sort());
  }),
];
