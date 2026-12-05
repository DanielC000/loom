// B1 MCP round 1: refusals on the operator surfaces (TS tests platform-gatecommand-non-clearable, merge-gate-off-config, ungated-landing-check-config, platform-project-update-reserved-rename, reserved-home-manager-agent-guard, reserved-home-manager-agent-reassign-guard).
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const configOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const snapshot = async (c, p) => JSON.stringify(await configOf(c, p));
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const agentsOf = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/agents`)).json;
const profileOf = async (c, id) => (await c.api.get(`/api/profiles/${id}`)).json;

export default [
  own("mcp-lead-cannot-clear-a-stored-gate-command-by-any-spelling", "the Lead's project_configure refuses a blank, whitespace or non-string gateCommand and every unset or replace spelling that would drop a stored one, naming the key and the human Settings route, while changing it and unrelated unsets still work", ["project_configure"], async (c) => {
    const L = await lead(c);
    const p = await c.project();
    c.status("the human stores a gate command and siblings", await patchConfig(c, p, { config: { orchestration: { gateCommand: "pnpm test", maxConcurrentWorkers: 2 }, docLint: false } }), 200);
    const gate = async () => (await configOf(c, p))?.orchestration?.gateCommand;
    const before = await snapshot(c, p);
    const cfg = (args) => L.call("project_configure", { projectId: p.id, ...args });
    const refusal = (label, r) => c.check(`${label} is refused naming gateCommand and the human route`, /gateCommand/.test(errOf(r)) && /human|Settings/i.test(errOf(r)), JSON.stringify(r).slice(0, 300));

    for (const [label, v] of [["a blank string", ""], ["whitespace", "   "], ["a tab and newline", "\t\n"], ["a no-break space", " "]]) refusal(`setting gateCommand to ${label}`, await cfg({ config: { orchestration: { gateCommand: v } } }));
    c.eq("no blank set changed the stored config", await snapshot(c, p), before);
    for (const [label, v] of [["the number 0", 0], ["null", null], ["an object", {}]]) {
      const r = await cfg({ config: { orchestration: { gateCommand: v } } });
      c.check(`${label} fails the validator, not the blank wording`, /invalid config/.test(errOf(r)) && !/empty\/blank/.test(errOf(r)), JSON.stringify(r).slice(0, 300));
    }
    c.eq("no non-string set changed the stored config", await snapshot(c, p), before);

    refusal("unsetting orchestration.gateCommand", await cfg({ config: {}, unset: ["orchestration.gateCommand"] }));
    refusal("unsetting the prefix orchestration", await cfg({ config: {}, unset: ["orchestration"] }));
    for (const shape of ["orchestration.gateCommand.", ".orchestration.gateCommand", "orchestration..gateCommand", "orchestration.", ".orchestration"]) refusal(`unsetting ${JSON.stringify(shape)}`, await cfg({ config: {}, unset: [shape] }));
    refusal("a replace that omits gateCommand", await cfg({ config: { docLint: true }, replace: true }));
    refusal("a replace carrying a blank gateCommand", await cfg({ config: { orchestration: { gateCommand: "  " } }, replace: true }));
    c.eq("no unset or replace changed the stored config", await snapshot(c, p), before);

    const change = await cfg({ config: { orchestration: { gateCommand: "pnpm build && pnpm test" } } });
    c.check("changing it to another command is allowed", !change.error && (await gate()) === "pnpm build && pnpm test", JSON.stringify(change).slice(0, 300));
    const unsetOther = await cfg({ config: {}, unset: ["docLint"] });
    c.check("unsetting an unrelated key works and the gate command survives", !unsetOther.error && (await configOf(c, p)).docLint === undefined && (await gate()) === "pnpm build && pnpm test", JSON.stringify(unsetOther).slice(0, 300));
    const unsetSibling = await cfg({ config: {}, unset: ["orchestration.maxConcurrentWorkers"] });
    c.check("unsetting a sibling nested key works and the gate command survives", !unsetSibling.error && (await configOf(c, p)).orchestration.maxConcurrentWorkers === undefined && (await gate()) === "pnpm build && pnpm test", JSON.stringify(unsetSibling).slice(0, 300));
    const keep = await cfg({ config: { orchestration: { gateCommand: "node check.js" } }, replace: true });
    c.check("a replace that carries a non-empty gate command is allowed", !keep.error && (await gate()) === "node check.js", JSON.stringify(keep).slice(0, 300));

    const q = await c.project();
    c.check("with none stored, unsetting it is a harmless no-op", !(await L.call("project_configure", { projectId: q.id, config: {}, unset: ["orchestration.gateCommand"] })).error);
    c.check("with none stored, a replace without it is allowed", !(await L.call("project_configure", { projectId: q.id, config: { docLint: true }, replace: true })).error);
    refusal("a blank set even when none is stored", await L.call("project_configure", { projectId: q.id, config: { orchestration: { gateCommand: "" } } }));
    c.status("the human route can still drop the stored gate command", await patchConfig(c, p, { config: {}, unset: ["orchestration.gateCommand"] }), 200);
    c.eq("and it is gone", await gate(), undefined);
  }),

  own("mcp-operators-refuse-the-human-only-merge-gate-keys", "the Lead and the Setup Assistant refuse orchestration.mergeGate and keep a stored one through unset and replace, the Setup Assistant also refuses ungatedLandingCheckCommand, and the Lead may set but never clear that command", ["project_configure"], async (c) => {
    const L = await lead(c);
    const S = await setup(c);
    const p = await c.project();
    const before = await snapshot(c, p);
    const has = (r, key) => new RegExp(key).test(errOf(r));
    const leadSet = await L.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGate: "off" } } });
    c.check("the Lead's nested mergeGate set is refused naming the key", has(leadSet, "mergeGate"), JSON.stringify(leadSet).slice(0, 300));
    const setupSet = await S.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGate: "off" } } });
    c.check("the Setup Assistant's is refused naming the key", has(setupSet, "mergeGate"), JSON.stringify(setupSet).slice(0, 300));
    c.eq("neither refused write changed the stored config", await snapshot(c, p), before);
    const normal = await L.call("project_configure", { projectId: p.id, config: { orchestration: { maxConcurrentWorkers: 2 } } });
    c.check("a normal nested orchestration key still lands (the refusal is specific to mergeGate)", !normal.error && (await configOf(c, p)).orchestration.maxConcurrentWorkers === 2, JSON.stringify(normal).slice(0, 300));
    c.check("and so does a top-level key", !(await L.call("project_configure", { projectId: p.id, config: { docLint: true } })).error);

    c.status("the human switches the merge gate off", await patchConfig(c, p, { config: { orchestration: { mergeGate: "off" } } }), 200);
    const kept = await snapshot(c, p);
    c.check("the Lead may not unset it", has(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration.mergeGate"] }), "mergeGate"));
    c.check("nor the orchestration prefix that holds it", has(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration"] }), "mergeGate"));
    c.check("nor a replace that would drop it", has(await L.call("project_configure", { projectId: p.id, config: { docLint: true }, replace: true }), "mergeGate"));
    for (const shape of ["orchestration.mergeGate.", ".orchestration.mergeGate", "orchestration..mergeGate", "orchestration.", ".orchestration"]) c.check(`nor the spelling ${JSON.stringify(shape)}`, has(await L.call("project_configure", { projectId: p.id, config: {}, unset: [shape] }), "mergeGate"));
    c.eq("none of the refused unsets changed the stored config", await snapshot(c, p), kept);
    c.check("an unrelated unset still works and mergeGate survives", !(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["docLint"] })).error && (await configOf(c, p)).orchestration.mergeGate === "off");
    c.check("so does a sibling nested unset", !(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration.maxConcurrentWorkers"] })).error && (await configOf(c, p)).orchestration.mergeGate === "off");
    const q = await c.project();
    c.check("a replace is allowed when no human-only key is stored", !(await L.call("project_configure", { projectId: q.id, config: { docLint: true }, replace: true })).error);

    const r = await c.project();
    const setCheck = await S.call("project_configure", { projectId: r.id, config: { orchestration: { ungatedLandingCheckCommand: "pnpm guards" } } });
    c.check("the Setup Assistant refuses ungatedLandingCheckCommand naming the key", has(setCheck, "ungatedLandingCheckCommand"), JSON.stringify(setCheck).slice(0, 300));
    const leadCheck = await L.call("project_configure", { projectId: r.id, config: { orchestration: { ungatedLandingCheckCommand: "pnpm guards" } } });
    c.check("the Lead may set it", !leadCheck.error && (await configOf(c, r)).orchestration.ungatedLandingCheckCommand === "pnpm guards", JSON.stringify(leadCheck).slice(0, 300));
    const clear = await L.call("project_configure", { projectId: r.id, config: {}, unset: ["orchestration.ungatedLandingCheckCommand"] });
    c.check("but may not clear it", has(clear, "ungatedLandingCheckCommand") && (await configOf(c, r)).orchestration.ungatedLandingCheckCommand === "pnpm guards", JSON.stringify(clear).slice(0, 300));
    const change = await L.call("project_configure", { projectId: r.id, config: { orchestration: { ungatedLandingCheckCommand: "pnpm guards-2" } } });
    c.check("it may change it to another command", !change.error && (await configOf(c, r)).orchestration.ungatedLandingCheckCommand === "pnpm guards-2", JSON.stringify(change).slice(0, 300));
    const bad = await patchConfig(c, r, { config: { orchestration: { ungatedLandingCheckCommand: "  &&  " } } });
    c.check("the human route refuses a command that is only && and whitespace", bad.status >= 400, `${bad.status} ${String(bad.text).slice(0, 200)}`);
    c.status("and refuses its timeout below the lower bound", await patchConfig(c, r, { config: { orchestration: { ungatedLandingCheckTimeoutMs: 999 } } }), 400);
    c.status("and above the upper bound", await patchConfig(c, r, { config: { orchestration: { ungatedLandingCheckTimeoutMs: 1_800_001 } } }), 400);
    c.status("while accepting the bounds themselves", await patchConfig(c, r, { config: { orchestration: { ungatedLandingCheckTimeoutMs: 1_800_000 } } }), 200);
  }),

  own("mcp-lead-reserved-home-refuses-a-manager-profile-on-every-route", "the Lead cannot put a manager-role agent in the reserved home by create, clone, agent_update, profile_assign, a profile role flip or a template, while worker-role and profile-less agents and ordinary projects still work, and a reserved project keeps its name", ["agent_create", "agent_clone", "agent_update", "profile_assign", "profile_update", "template_apply", "project_update"], async (c) => {
    const L = await lead(c);
    const home = L.homeProjectId;
    const ordinary = await c.project();
    const prof = async (role) => (await L.call("profile_create", { profile: { name: c.uniq(`r-${role}`), role, description: `a ${role} profile` } })).id ?? (await Promise.reject(new Error("profile_create gave no id")));
    const managerProfile = await prof("manager");
    const workerProfile = await prof("worker");
    const barred = (r) => typeof r?.error === "string" && /manager|reserved/i.test(r.error);
    const agentsIn = async (pid) => (await agentsOf(c, pid)).length;
    const profileIdOf = async (pid, agentId) => (await agentsOf(c, pid)).find((a) => a.id === agentId)?.profileId ?? null;

    const nHome = await agentsIn(home);
    const createMgr = await L.call("agent_create", { projectId: home, name: c.uniq("mgr"), profileId: managerProfile });
    c.check("agent_create of a manager-role agent in the reserved home is refused", barred(createMgr), JSON.stringify(createMgr).slice(0, 300));
    c.eq("and created no agent row", await agentsIn(home), nHome);
    const createWorker = await L.call("agent_create", { projectId: home, name: c.uniq("wrk"), profileId: workerProfile });
    c.check("a worker-role agent in the same home is created (not a blanket refusal)", !barred(createWorker) && !!createWorker.id, JSON.stringify(createWorker).slice(0, 300));
    const createPlain = await L.call("agent_create", { projectId: home, name: c.uniq("plain") });
    c.check("so is a profile-less agent", !barred(createPlain) && !!createPlain.id, JSON.stringify(createPlain).slice(0, 300));
    const createOrd = await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("ord-mgr"), profileId: managerProfile });
    c.check("and a manager-role agent in an ordinary project", !barred(createOrd) && !!createOrd.id, JSON.stringify(createOrd).slice(0, 300));

    const mgrSource = createOrd.id;
    const wrkSource = (await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("ord-wrk"), profileId: workerProfile })).id;
    const nBeforeClone = await agentsIn(home);
    const cloneMgr = await L.call("agent_clone", { sourceAgentId: mgrSource, targetProjectId: home });
    c.check("cloning a manager-role agent into the reserved home is refused", barred(cloneMgr), JSON.stringify(cloneMgr).slice(0, 300));
    c.eq("and created no agent row", await agentsIn(home), nBeforeClone);
    const cloneWrk = await L.call("agent_clone", { sourceAgentId: wrkSource, targetProjectId: home });
    c.check("cloning a worker-role agent into it works", !barred(cloneWrk), JSON.stringify(cloneWrk).slice(0, 300));

    const homeAgent = createPlain.id;
    const upd = await L.call("agent_update", { agentId: homeAgent, profileId: managerProfile });
    c.check("agent_update giving a reserved-home agent a manager-role profile is refused", barred(upd), JSON.stringify(upd).slice(0, 300));
    c.eq("and wrote nothing", await profileIdOf(home, homeAgent), null);
    const updW = await L.call("agent_update", { agentId: homeAgent, profileId: workerProfile });
    c.check("a worker-role profile on it is accepted", !barred(updW) && (await profileIdOf(home, homeAgent)) === workerProfile, JSON.stringify(updW).slice(0, 300));
    const ordAgent = (await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("ord-plain") })).id;
    const updO = await L.call("agent_update", { agentId: ordAgent, profileId: managerProfile });
    c.check("a manager-role profile on an ordinary project's agent is accepted", !barred(updO) && (await profileIdOf(ordinary.id, ordAgent)) === managerProfile, JSON.stringify(updO).slice(0, 300));

    const paAgent = (await L.call("agent_create", { projectId: home, name: c.uniq("pa") })).id;
    const paM = await L.call("profile_assign", { agentId: paAgent, profileId: managerProfile });
    c.check("profile_assign of a manager-role profile onto a reserved-home agent is refused", barred(paM), JSON.stringify(paM).slice(0, 300));
    c.eq("and wrote nothing", await profileIdOf(home, paAgent), null);
    c.check("a worker-role profile assigns", !barred(await L.call("profile_assign", { agentId: paAgent, profileId: workerProfile })) && (await profileIdOf(home, paAgent)) === workerProfile);
    const paO = (await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("pa-ord") })).id;
    c.check("and a manager-role one assigns in an ordinary project", !barred(await L.call("profile_assign", { agentId: paO, profileId: managerProfile })) && (await profileIdOf(ordinary.id, paO)) === managerProfile);

    const flipReserved = await prof("worker");
    await L.call("agent_create", { projectId: home, name: c.uniq("flip"), profileId: flipReserved });
    const flip = await L.call("profile_update", { profileId: flipReserved, patch: { role: "manager" } });
    c.check("flipping a profile bound to a reserved-home agent to manager is refused", barred(flip), JSON.stringify(flip).slice(0, 300));
    c.eq("and the profile's role is unchanged", (await profileOf(c, flipReserved)).role, "worker");
    const rename = await L.call("profile_update", { profileId: flipReserved, patch: { description: "still fine" } });
    c.check("an unrelated patch to that profile still lands", !barred(rename) && (await profileOf(c, flipReserved)).description === "still fine", JSON.stringify(rename).slice(0, 300));
    const flipOrd = await prof("worker");
    await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("flip-ord"), profileId: flipOrd });
    c.check("the same flip is allowed when it is bound only to an ordinary project's agent", !barred(await L.call("profile_update", { profileId: flipOrd, patch: { role: "manager" } })) && (await profileOf(c, flipOrd)).role === "manager");
    const flipFree = await prof("worker");
    c.check("and for a profile bound to no agent", !barred(await L.call("profile_update", { profileId: flipFree, patch: { role: "manager" } })) && (await profileOf(c, flipFree)).role === "manager");
    const alreadyMgr = await prof("manager");
    await L.call("agent_create", { projectId: ordinary.id, name: c.uniq("mgr-bound"), profileId: alreadyMgr });
    c.check("an unrelated patch to an already-manager profile is allowed", !barred(await L.call("profile_update", { profileId: alreadyMgr, patch: { description: "edited" } })));

    const nBeforeTpl = await agentsIn(home);
    const tpl = await L.call("template_apply", { projectId: home, templateName: "Solo builder" });
    c.check("a template whose roster has a manager is refused on the reserved home", barred(tpl), JSON.stringify(tpl).slice(0, 300));
    c.eq("and created no agent", await agentsIn(home), nBeforeTpl);
    const tplOrd = await L.call("template_apply", { projectId: ordinary.id, templateName: "Solo builder" });
    c.check("the same template applies to an ordinary project", !barred(tplOrd), JSON.stringify(tplOrd).slice(0, 300));

    const homeName = (await c.api.get("/api/setup/home")).json.project.name;
    const ren = await L.call("project_update", { projectId: home, name: "Renamed Home" });
    c.check("renaming the reserved project is refused", barred(ren), JSON.stringify(ren).slice(0, 300));
    c.eq("and its name is unchanged", (await c.api.get("/api/setup/home")).json.project.name, homeName);
    const same = await L.call("project_update", { projectId: home, name: homeName });
    c.check("a same-name patch on it is a no-op, not a refusal", !barred(same) && same.name === homeName, JSON.stringify(same).slice(0, 300));
    const oRen = await L.call("project_update", { projectId: ordinary.id, name: "Investments" });
    c.check("an ordinary project still renames", !barred(oRen) && oRen.name === "Investments", JSON.stringify(oRen).slice(0, 300));
  }),
];
