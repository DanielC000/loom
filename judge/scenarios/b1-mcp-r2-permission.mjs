// B1 MCP round 2: the project permission mode as a human-only default (TS test agent-permission-mode-default-plan-guard).
import { S } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const configOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const modeOf = async (c, p) => (await configOf(c, p))?.permission?.mode;
const humanOnlyMessage = (mode) => `permission.mode "${mode}" is human-only; agents may set only "acceptEdits"`;
const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const variadicAfter = (argv, flag) => { const i = argv.indexOf(flag); if (i < 0) return null; const out = []; for (let k = i + 1; k < argv.length && !argv[k].startsWith("--"); k++) out.push(argv[k]); return out; };

export default [
  S("mcp-agent-config-writes-refuse-a-human-only-permission-mode", "a manager's project_update, the Setup Assistant's project_configure and project_update and the Lead's project_configure refuse permission.mode default, plan and bypassPermissions with the human-only wording and store nothing, while acceptEdits is still accepted and the human route accepts default and plan", ["project_update", "project_configure"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    const L = await lead(c);
    const S1 = await setup(c);
    const before = JSON.stringify(await configOf(c, p));
    const routes = {
      "manager project_update": async (config) => (await mgr.orch.call("project_update", { projectId: p.id, config })).data,
      "Setup project_configure": (config) => S1.call("project_configure", { projectId: p.id, config }),
      "Setup project_update": (config) => S1.call("project_update", { projectId: p.id, config }),
      "Lead project_configure": (config) => L.call("project_configure", { projectId: p.id, config }),
    };
    for (const mode of ["default", "plan", "bypassPermissions"]) {
      for (const [name, route] of Object.entries(routes)) {
        const r = await route({ permission: { mode } });
        c.check(`${name} refuses permission.mode ${mode} naming the human-only rule`, errOf(r).includes(humanOnlyMessage(mode)) && !/Invalid (input|enum|option)/i.test(errOf(r)), JSON.stringify(r).slice(0, 300));
      }
    }
    c.eq("none of the refused writes stored anything", JSON.stringify(await configOf(c, p)), before);
    const ordinary = await L.call("project_configure", { projectId: p.id, config: { orchestration: { gateCommand: "echo ok" } } });
    c.check("control: the Lead's project_configure accepts an ordinary human-grade key (gateCommand), so its full validator is in play", !errOf(ordinary) && ordinary.ok === true, JSON.stringify(ordinary).slice(0, 300));
    c.status("the human removes it again", await patchConfig(c, p, { config: {}, unset: ["orchestration.gateCommand"] }), 200);
    for (const [name, route] of Object.entries(routes)) {
      const r = await route({ permission: { mode: "acceptEdits" } });
      c.check(`control: ${name} still accepts acceptEdits`, !errOf(r), JSON.stringify(r).slice(0, 300));
      c.eq(`and it is stored after ${name}`, await modeOf(c, p), "acceptEdits");
      c.status(`the human clears it again after ${name}`, await patchConfig(c, p, { config: {}, unset: ["permission.mode"] }), 200);
    }
    for (const mode of ["default", "plan"]) {
      c.status(`the human route accepts permission.mode ${mode}`, await patchConfig(c, p, { config: { permission: { mode } } }), 200);
      c.eq(`and reads it back as ${mode}`, await modeOf(c, p), mode);
    }
  }),

  S("mcp-agent-config-writes-keep-a-human-set-permission-mode", "once a human has set permission.mode to default or plan, an unrelated patch keeps it through every agent route, writing acceptEdits over it is refused naming the stored mode, and the Lead may not unset the key, its prefix or replace it away, while a sibling unset works; with acceptEdits or nothing stored those are allowed", ["project_update", "project_configure"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    const L = await lead(c);
    const S1 = await setup(c);
    const routes = {
      "manager project_update": async (config) => (await mgr.orch.call("project_update", { projectId: p.id, config })).data,
      "Setup project_configure": (config) => S1.call("project_configure", { projectId: p.id, config }),
      "Setup project_update": (config) => S1.call("project_update", { projectId: p.id, config }),
      "Lead project_configure": (config) => L.call("project_configure", { projectId: p.id, config }),
    };
    const humanSet = (mode) => `permission.mode is "${mode}" (human-set); agents may not change or remove it — use the REST config PATCH / Settings UI`;
    for (const seed of ["plan", "default"]) {
      c.status(`the human sets permission.mode ${seed} with a sibling allow list`, await patchConfig(c, p, { config: { permission: { mode: seed, allow: ["Bash(ls:*)"] } }, replace: true }), 200);
      for (const [name, route] of Object.entries(routes)) {
        const r = await route({ memory: { topK: 7 } });
        c.check(`${name}: an unrelated patch lands (seed ${seed})`, !errOf(r) && (await configOf(c, p)).memory?.topK === 7, JSON.stringify(r).slice(0, 300));
        c.eq(`${name}: and permission.mode ${seed} survives it`, await modeOf(c, p), seed);
        const over = await route({ permission: { mode: "acceptEdits" } });
        c.check(`${name}: writing acceptEdits over ${seed} is refused naming the stored mode`, errOf(over).includes(humanSet(seed)), JSON.stringify(over).slice(0, 300));
        c.eq(`${name}: and the stored mode is unchanged`, await modeOf(c, p), seed);
      }
      const cfg = (args) => L.call("project_configure", { projectId: p.id, ...args });
      const unsetMode = await cfg({ config: {}, unset: ["permission.mode"] });
      c.check(`the Lead's unset of permission.mode over ${seed} is refused`, errOf(unsetMode).includes(humanSet(seed)), JSON.stringify(unsetMode).slice(0, 300));
      const unsetPrefix = await cfg({ config: {}, unset: ["permission"] });
      c.check(`so is the unset of the permission prefix over ${seed}`, errOf(unsetPrefix).includes(humanSet(seed)), JSON.stringify(unsetPrefix).slice(0, 300));
      const replaceDrop = await cfg({ config: { docLint: true }, replace: true });
      c.check(`so is a replace that omits permission.mode over ${seed}`, errOf(replaceDrop).includes(humanSet(seed)), JSON.stringify(replaceDrop).slice(0, 300));
      c.eq(`none of the three changed ${seed}`, await modeOf(c, p), seed);
      const sibling = await cfg({ config: {}, unset: ["permission.allow"] });
      c.check(`control: a sibling unset works over ${seed}`, !errOf(sibling) && (await configOf(c, p)).permission.allow === undefined, JSON.stringify(sibling).slice(0, 300));
      c.eq(`and ${seed} survives the sibling unset`, await modeOf(c, p), seed);
    }

    const q = await c.manager();
    const quiet = async (label, seedConfig) => {
      c.status(`the human stores ${label}`, await patchConfig(c, q.p, { config: seedConfig, replace: true }), 200);
      const noop = await q.orch.call("project_update", { projectId: q.p.id, config: { permission: { mode: "acceptEdits" } } });
      c.check(`control (${label}): a manager's acceptEdits write is allowed`, !errOf(noop.data), JSON.stringify(noop.data).slice(0, 300));
      c.eq(`and acceptEdits is stored (${label})`, await modeOf(c, q.p), "acceptEdits");
      const un = await L.call("project_configure", { projectId: q.p.id, config: {}, unset: ["permission.mode"] });
      c.check(`control (${label}): the Lead may unset an acceptEdits mode`, !errOf(un) && (await modeOf(c, q.p)) === undefined, JSON.stringify(un).slice(0, 300));
      c.status(`the human restores ${label}`, await patchConfig(c, q.p, { config: seedConfig, replace: true }), 200);
      const rep = await L.call("project_configure", { projectId: q.p.id, config: { docLint: true }, replace: true });
      c.check(`control (${label}): a replace omitting permission.mode is allowed`, !errOf(rep) && (await modeOf(c, q.p)) === undefined, JSON.stringify(rep).slice(0, 300));
    };
    await quiet("acceptEdits", { permission: { mode: "acceptEdits" } });
    c.status("the human removes every override", await patchConfig(c, q.p, { config: {}, replace: true }), 200);
    const fresh = await S1.call("project_configure", { projectId: q.p.id, config: { permission: { mode: "acceptEdits" } } });
    c.check("control: writing acceptEdits when nothing is stored is allowed on the Setup Assistant", !errOf(fresh) && (await modeOf(c, q.p)) === "acceptEdits", JSON.stringify(fresh).slice(0, 300));
  }),

  S("mcp-session-boot-reflects-the-project-permission-mode-and-role-pins", "a plain session in a project whose human-set mode is plan or default (with no startup mode cycles) boots in that mode, a spawned worker is pinned out of it, and the Setup Assistant (which cannot leave plan mode) carries ExitPlanMode in its disallowed tools while the Lead does not", ["POST /api/agents/:id/sessions"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const setMode = async (mode) => c.status(`the human sets permission.mode ${mode} and no startup mode cycles`, await patchConfig(c, p, { config: { permission: { mode, startupModeCycles: 0 } } }), 200);
    const argvOf = async (role) => { const s = await c.startSession(agent.id, role); return s.boot().argv; };

    await setMode("plan");
    const plan = await argvOf("plain");
    c.eq("a plain session in a plan project boots in plan mode", flagValue(plan, "--permission-mode"), "plan");
    await setMode("default");
    const def = await argvOf("plain");
    c.eq("a plain session in a default project boots in the CLI's manual mode", flagValue(def, "--permission-mode"), "manual");
    await setMode("acceptEdits");
    const accept = await argvOf("plain");
    c.eq("control: a plain session in an acceptEdits project boots unattended", flagValue(accept, "--permission-mode"), "acceptEdits");

    await setMode("plan");
    const mgr = await c.manager(p);
    const w = await c.worker(mgr, { title: "feat(judge): boot mode" });
    c.eq("a worker spawned by a manager in the same plan project is pinned to the unattended auto mode instead", flagValue(c.bootOf(w.id).argv, "--permission-mode"), "auto");

    const L = await lead(c);
    const S1 = await setup(c);
    const leadTools = variadicAfter(L.sess.boot().argv, "--disallowedTools");
    const setupTools = variadicAfter(S1.sess.boot().argv, "--disallowedTools");
    c.check("the Setup Assistant's session disallows ExitPlanMode", Array.isArray(setupTools) && setupTools.includes("ExitPlanMode"), JSON.stringify(setupTools));
    c.check("the Lead's session names no disallowed ExitPlanMode (it is not trapped)", leadTools === null || !leadTools.includes("ExitPlanMode"), JSON.stringify(leadTools));
    const mgrTools = variadicAfter(mgr.sess.boot().argv, "--disallowedTools");
    c.check("a manager's session names no disallowed ExitPlanMode either", mgrTools === null || !mgrTools.includes("ExitPlanMode"), JSON.stringify(mgrTools));
    for (const role of ["auditor", "workspace-auditor"]) {
      const tools = variadicAfter(await argvOf(role), "--disallowedTools");
      c.check(`the ${role} session disallows ExitPlanMode`, Array.isArray(tools) && tools.includes("ExitPlanMode"), JSON.stringify(tools));
    }
  }),
];
