// B1 DB round 3, which session roles a manual Spawn reuses and which it always mints fresh (TS tests setup-singleton, platform-lead-multi).
import fs from "node:fs";
import path from "node:path";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

const archivedRow = async (c, id) => { const r = await c.api.get(`/api/archived-sessions/${id}`); return r.status === 200 ? r.json : null; };
const stopAndWaitArchived = async (c, id) => {
  await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" });
  await waitFor(() => archivedRow(c, id), { what: `session ${id} archived` });
};
const homeSpawner = async (c) => {
  const agentId = (await c.api.get("/api/setup/home")).json.agents[0].id;
  const attempt = (role) => c.api.post(`/api/agents/${agentId}/sessions`, { role });
  const spawn = async (role) => { const r = await attempt(role); if (r.status !== 200 && r.status !== 201) throw new Error(`${role} spawn ${r.status}: ${r.text}`); await waitFor(() => c.bootOf(r.json.id), { what: `${role} ${r.json.id} engine booted` }); await waitFor(async () => (await c.sessionRow(r.json.id))?.engineSessionId, { what: `${role} ${r.json.id} engine session id captured` }); return r.json; };
  const rowsOfRole = async (role) => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId && s.role === role);
  return { attempt, spawn, rowsOfRole };
};
const mounts = (c, id) => Object.keys(c.bootOf(id).mcpServers);

export default [
  own("db-manual-spawn-reuses-a-live-setup-session-and-a-non-dev-install-refuses-a-second-live-lead", "spawning the Setup Assistant on an agent that already has a live one returns that session and starts no engine, and after it is stopped a new spawn mints a new row and never resumes the stopped one, and when a live session sits beside a more recently active exited one (a rewritten database) a spawn returns the live one; on an install without the dev flag a second Platform Lead spawn while one is live is refused with an error and starts no engine, and once the first is stopped a new Lead spawn succeeds and does not resume it", ["POST /api/agents/:id/sessions"], async (c) => {
    const { attempt, spawn, rowsOfRole } = await homeSpawner(c);
    c.eq("the home agent starts with no setup session", (await rowsOfRole("setup")).length, 0);
    const s1 = await spawn("setup");
    c.eq("a spawned Setup Assistant is a live setup session and its engine was given the loom-setup mount and no resume id", [s1.role, s1.processState, mounts(c, s1.id).includes("loom-setup"), c.bootOf(s1.id).resumeId ?? null], ["setup", "live", true, null]);
    const boots1 = c.bootCount(s1.id);
    const again = await spawn("setup");
    c.eq("a second spawn while it is live returns the same session, adds no row and boots no engine", [again.id, (await rowsOfRole("setup")).length, c.bootCount(s1.id)], [s1.id, 1, boots1]);
    await stopAndWaitArchived(c, s1.id);
    c.eq("the stopped one is archived and exited", (await archivedRow(c, s1.id))?.processState, "exited");
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET archived_at = NULL, last_activity = '2099-01-01T00:00:00.000Z' WHERE id = ?").run(s1.id); });
    c.eq("(setup) the stopped session is back in the live list as exited and its last activity is still the planted 2099 value after the boot", [(await c.sessionRow(s1.id))?.processState, (await rowsOfRole("setup")).map((s) => s.id), (await c.sessionRow(s1.id))?.lastActivity?.startsWith("2099")], ["exited", [s1.id], true]);
    const s2 = await spawn("setup");
    c.check("a spawn after the stop mints a different session", s2.id !== s1.id, `${s2.id} vs ${s1.id}`);
    c.eq("the stopped one is not resumed and stays exited, and the new one is live on a fresh engine with no resume id", [(await c.sessionRow(s1.id))?.processState, (await c.sessionRow(s2.id))?.processState, c.bootCount(s1.id), c.bootOf(s2.id).resumeId ?? null], ["exited", "live", boots1, null]);
    const bootsS2 = c.bootCount(s2.id);
    const rowsBefore = (await rowsOfRole("setup")).length;
    const live = await spawn("setup");
    c.eq("with a live session and a more recently active exited one a spawn returns the live one, adds no row and boots no engine", [live.id, (await rowsOfRole("setup")).length, c.bootCount(s2.id), (await c.sessionRow(s1.id))?.processState], [s2.id, rowsBefore, bootsS2, "exited"]);
    c.eq("those two rows are the exited one and the live one", [rowsBefore, (await rowsOfRole("setup")).map((s) => s.id).sort()], [2, [s1.id, s2.id].sort()]);

    const l1 = await spawn("platform");
    c.eq("the first Lead is live on the platform surface", [l1.processState, mounts(c, l1.id).includes("loom-platform")], ["live", true]);
    const before = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const second = await attempt("platform");
    c.eq("a second Lead spawn while the first is live is refused as a 500 naming the live Lead", [second.status, (second.json?.message ?? "").includes("a live Platform Lead session already exists")], [500, true]);
    c.eq("the refusal starts no engine and leaves one live Lead", [c.fakeEvents().filter((e) => e.ev === "boot").length, (await rowsOfRole("platform")).map((s) => s.id)], [before, [l1.id]]);
    const leadBoots = c.bootCount(l1.id);
    await stopAndWaitArchived(c, l1.id);
    const l2 = await spawn("platform");
    c.eq("after the first Lead is stopped a new Lead spawn succeeds as a new session and the stopped one is not resumed", [l2.id !== l1.id, (await c.sessionRow(l2.id))?.processState, c.bootCount(l1.id)], [true, "live", leadBoots]);
  }),

  S("db-manual-spawn-mints-a-fresh-lead-or-auditor-each-time-on-a-dev-install", "with the dev flag a second Platform Lead spawn while the first is live mints another live Lead, a spawn after one is stopped is a new session and does not resume the stopped one; the owner's resume of a stopped Lead succeeds while two others are live; the Auditor is create-only too, two spawns on one agent mint two sessions", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/resume"], async (c) => {
    const { spawn, rowsOfRole } = await homeSpawner(c);
    c.eq("the home agent starts with no Lead session", (await rowsOfRole("platform")).length, 0);
    const l1 = await spawn("platform");
    c.eq("the first Lead spawn creates exactly one Lead row", (await rowsOfRole("platform")).length, 1);
    const l2 = await spawn("platform");
    c.check("a second Lead spawn mints a different session", l2.id !== l1.id, `${l2.id} vs ${l1.id}`);
    c.eq("both Leads are live and on the platform surface", [(await c.sessionRow(l1.id))?.processState, (await c.sessionRow(l2.id))?.processState, [l1, l2].map((l) => mounts(c, l.id).includes("loom-platform"))], ["live", "live", [true, true]]);
    const leadBoots = c.bootCount(l1.id);
    await stopAndWaitArchived(c, l1.id);
    const l3 = await spawn("platform");
    c.eq("a Lead spawn after a stop is another new session, the stopped Lead stays archived and exited and is not resumed, the live one is untouched", [[l1.id, l2.id].includes(l3.id), (await archivedRow(c, l1.id))?.processState, (await c.sessionRow(l2.id))?.processState, c.bootCount(l1.id)], [false, "exited", "live", leadBoots]);
    c.eq("the live list holds the two live Leads", (await rowsOfRole("platform")).map((s) => s.id).sort(), [l2.id, l3.id].sort());
    const bootsL1 = c.bootCount(l1.id);
    const resumed = await c.api.post(`/api/sessions/${l1.id}/resume`);
    c.eq("the owner's resume of the stopped Lead succeeds while two other Leads are live", [resumed.status, resumed.json?.id ?? resumed.json?.error], [200, l1.id]);
    const resumedBoot = await c.bootAfter(l1.id, bootsL1);
    c.eq("the resumed Lead boots on a resumed engine and the three Leads are live", [resumedBoot.resumeId != null, (await rowsOfRole("platform")).filter((s) => s.processState === "live").map((s) => s.id).sort()], [true, [l1.id, l2.id, l3.id].sort()]);
    const a1 = await spawn("auditor");
    const a2 = await spawn("auditor");
    c.eq("two Auditor spawns on one agent mint two rows", [a1.id !== a2.id, (await rowsOfRole("auditor")).length], [true, 2]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  S("db-manager-session-is-refused-in-a-reserved-project-or-one-in-the-home-path-and-other-roles-are-not", "a manager session is refused, with no row and no engine, in a reserved project whose repo is the workspace home, in a reserved project whose repo has drifted to an ordinary repo, in an ordinary project whose repo is exactly the workspace home, and in an ordinary project whose repo is an ancestor of the workspace home, whether the manager role is asked for or comes from the agent's profile; the Setup Assistant, the Lead, the Auditor, the Workspace Auditor and an assistant-profile agent start in the same reserved project, and a manager starts in an ordinary project", ["POST /api/agents/:id/sessions"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const homeProject = home.project?.id ?? home.agents[0].projectId;
    const homeAgent = home.agents[0].id;
    const mk = async (name, role) => { const r = await c.api.post("/api/profiles", { name: c.uniq(name), role, ...(role === "assistant" ? { restrictedTools: true } : {}) }); if (r.status !== 201) throw new Error(`profile ${r.status} ${r.text}`); return r.json.id; };
    const mgrProfile = await mk("barred-mgr", "manager");
    const asstProfile = await mk("barred-asst", "assistant");
    const ordinary = await c.project();
    const ordAgent = await c.agent(ordinary.id);
    const ordProfiled = await c.agent(ordinary.id);
    c.status("(setup) the manager profile is bound to an ordinary project's agent", await c.api.post(`/api/agents/${ordProfiled.id}`, { profileId: mgrProfile }), 200);
    const ancestorProject = await c.project();
    const ancestorAgent = await c.agent(ancestorProject.id);
    const homeMgr = await c.agent(homeProject);
    const homeProfiled = await c.agent(homeProject);
    const homeAsst = await c.agent(homeProject);
    const rowsOf = async (agentId) => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId);
    let restarted = false;
    const boots = () => (restarted ? 0 : c.fakeEvents().filter((e) => e.ev === "boot").length);
    const barred = async (label, agentId, body, extra = []) => {
      const before = boots();
      const r = await c.api.post(`/api/agents/${agentId}/sessions`, body);
      const message = r.json?.message ?? "";
      c.eq(`${label}: refused as a 500 naming the manager bar${extra.map((x) => ` and "${x}"`).join("")}, with no session row and no engine`, [r.status, message.includes("a manager session can never start in this project"), extra.map((x) => message.includes(x)), (await rowsOf(agentId)).length, boots()], [500, true, extra.map(() => true), 0, before]);
      return message;
    };
    const norm = (p) => fs.realpathSync(p).replaceAll("\\", "/").toLowerCase();
    const started = async (label, agentId, body, role, cwd = null) => {
      const r = await c.api.post(`/api/agents/${agentId}/sessions`, body);
      c.eq(`${label}: starts as ${role}${cwd ? " in the given working directory" : ""}`, [r.status === 200 || r.status === 201, r.json?.role, cwd ? norm(r.json?.cwd ?? ".") === norm(cwd) : true], [true, role, true]);
    };
    const exactProject = await c.project();
    const exactAgent = await c.agent(exactProject.id);

    await barred("(workspace home) an explicit manager spawn", homeMgr.id, { role: "manager" });
    await started("(control) an explicit manager spawn in an ordinary project", ordAgent.id, { role: "manager" }, "manager");
    await started("(control) a spawn with no role whose profile is a manager", ordProfiled.id, {}, "manager");
    await started("(workspace home) the Setup Assistant", homeAgent, { role: "setup" }, "setup", c.daemon.loomHome);
    await started("(workspace home) the Platform Lead", homeAgent, { role: "platform" }, "platform", c.daemon.loomHome);
    await started("(workspace home) the Auditor", homeAgent, { role: "auditor" }, "auditor");
    await started("(workspace home) the Workspace Auditor", homeAgent, { role: "workspace-auditor" }, "workspace-auditor");

    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE agents SET profile_id = ? WHERE id = ?").run(mgrProfile, homeProfiled.id);
      db.prepare("UPDATE agents SET profile_id = ? WHERE id = ?").run(asstProfile, homeAsst.id);
      db.prepare("UPDATE projects SET repo_path = ?, vault_path = ? WHERE id = ?").run(c.daemon.loomHome, c.daemon.loomHome, exactProject.id);
    });
    restarted = true;
    c.eq("(setup) the ordinary project's repo is exactly the workspace home and it is not reserved", (() => { const db = openRead(c.daemon.loomHome); try { const r = db.prepare("SELECT reserved, repo_path FROM projects WHERE id = ?").get(exactProject.id); return [r.reserved, r.repo_path === c.daemon.loomHome]; } finally { db.close(); } })(), [0, true]);
    await barred("(ordinary project, repo exactly the workspace home) an explicit manager spawn", exactAgent.id, { role: "manager" });
    await barred("(workspace home) a spawn with no role whose profile is a manager", homeProfiled.id, {});
    const driftRepo = c.makeRepo();
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE projects SET repo_path = ?, vault_path = ? WHERE id = ?").run(driftRepo, driftRepo, homeProject);
      db.prepare("UPDATE projects SET repo_path = ?, vault_path = ? WHERE id = ?").run(path.dirname(c.daemon.loomHome), path.dirname(c.daemon.loomHome), ancestorProject.id);
    });
    restarted = true;
    c.eq("(setup) the home project is still reserved and its repo has drifted to an ordinary repo, the other project is not reserved", (() => { const db = openRead(c.daemon.loomHome); try { return [homeProject, ancestorProject.id].map((id) => { const r = db.prepare("SELECT reserved, repo_path FROM projects WHERE id = ?").get(id); return [r.reserved, r.repo_path === driftRepo, r.repo_path === path.dirname(c.daemon.loomHome)]; }); } finally { db.close(); } })(), [[1, true, false], [0, false, true]]);
    const text = await barred("(reserved, drifted repo) an explicit manager spawn", homeMgr.id, { role: "manager" }, ["reserved/system project"]);
    c.check("(reserved, drifted repo) the refusal does not claim the repo is the operational home directory", !text.includes("operational home directory"), text);
    await barred("(reserved, drifted repo) a spawn with no role whose profile is a manager", homeProfiled.id, {});
    await barred("(ordinary project, repo an ancestor of the workspace home) an explicit manager spawn", ancestorAgent.id, { role: "manager" });
    await started("(reserved, drifted repo) the Setup Assistant", homeAgent, { role: "setup" }, "setup");
    await started("(reserved, drifted repo) the Platform Lead", homeAgent, { role: "platform" }, "platform");
    await started("(reserved, drifted repo) the Auditor", homeAgent, { role: "auditor" }, "auditor");
    await started("(reserved, drifted repo) the Workspace Auditor", homeAgent, { role: "workspace-auditor" }, "workspace-auditor");
    await started("(reserved, drifted repo) an agent whose profile is an assistant", homeAsst.id, {}, "assistant");
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
