// B1 DB round 9, the reserved Platform setup home (TS test setup-home): its seed, its operator and auditor agents, its checklist, and how the boot finds it again by an id marker after a rename, a lost marker, a bad marker or an archive.
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const SETUP_KEY = "setup.homeProjectId";
const PLATFORM_KEY = "platform.homeProjectId";
const TITLES = ["Add your agents", "Choose your skills", "Create your first project", "Pick what you want to build", "Spawn a manager and go"];

const withDb = (c, fn) => { const db = openRead(c.daemon.loomHome); try { return fn(db); } finally { db.close(); } };
const meta = (c, key) => withDb(c, (db) => db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null);
const reserved = (c) => withDb(c, (db) => db.prepare("SELECT id, name, archived_at FROM projects WHERE reserved = 1 ORDER BY name, id").all().map((r) => [r.id, r.name, r.archived_at]));
const reservedIds = (c) => reserved(c).map((r) => r[0]);
const setupHomes = (c) => reserved(c).filter((r) => r[1] !== "Loom Platform").map((r) => [r[0], r[1]]);
const home = async (c) => (await c.api.get("/api/setup/home")).json;
const agentsOf = async (c, pid) => (await c.api.get(`/api/projects/${pid}/agents`)).json;
const tasksOf = async (c, pid) => (await c.api.get(`/api/projects/${pid}/tasks`)).json;
const profiles = async (c) => (await c.api.get("/api/profiles")).json;
const sql = (text, ...args) => (db) => db.prepare(text).run(...args);
const names = (list) => list.map((a) => a.name).sort();
export { SETUP_KEY, PLATFORM_KEY, withDb, meta, reserved, reservedIds, home, agentsOf, names, sql };

export default [
  own("db-setup-home-seeds-one-reserved-platform-home-with-its-lead-operator-and-checklist-and-a-reboot-adds-nothing", "a fresh install without the dev flag has exactly one reserved project, the Platform home bound to the data directory, holding an operator agent named Platform bound to the platform-lead profile with the lead prompt, pinned as the lead by id, with the five-card getting-started checklist on the backlog column, and a reboot adds no project, no agent and no card", ["GET /api/setup/home", "GET /api/profiles", "GET /api/projects/:id/tasks"], async (c) => {
    const served = await c.api.get("/api/setup/home");
    if (!c.status("the setup home is served", served, 200)) return;
    const a = served.json;
    const op = a.agents.find((x) => x.name === "Platform");
    const prof = (await profiles(c)).find((p) => p.id === op?.profileId);
    const cards = await tasksOf(c, a.project.id);
    c.eq("exactly one reserved project exists and it is the Platform home", reserved(c).map((r) => [r[1], r[2]]), [["Platform", null]]);
    c.eq("the home is reserved and both its repo and vault paths are the data directory", [a.project.reserved, a.project.repoPath, a.project.vaultPath], [true, c.daemon.loomHome, c.daemon.loomHome]);
    c.eq("the home holds one operator agent named Platform, bound to the platform-lead profile with role platform", [a.agents.filter((x) => x.name === "Platform").length, prof?.name, prof?.role], [1, "Platform-lead", "platform"]);
    c.check("its prompt loads the platform-lead doctrine and is not a stub", op.startupPrompt.includes("/platform-lead") && op.startupPrompt.length > 200, op.startupPrompt.slice(0, 120));
    c.eq("it is pinned as the lead by id and the home reports it as the platform-role lead", [meta(c, "setup.platformLeadAgentId"), a.resolvedLead], [op.id, { agentId: op.id, role: "platform" }]);
    c.eq("the home is pinned by its project id", meta(c, SETUP_KEY), a.project.id);
    c.eq("the checklist is the five getting-started cards", cards.map((t) => t.title).sort(), TITLES);
    const landing = (await c.api.post(`/api/projects/${a.project.id}/tasks`, { title: "probe where a new card lands" })).json;
    c.eq("every checklist card sits on the column a new card lands on, and that column is backlog", [...new Set(cards.map((t) => t.columnKey))], [landing.columnKey]);
    c.eq("a new card lands on backlog", landing.columnKey, "backlog");
    c.status("(setup) the probe card is deleted again", await c.api.del(`/api/tasks/${landing.id}`), 200);
    const before = { ids: reservedIds(c), agents: (await agentsOf(c, a.project.id)).map((x) => x.id).sort(), cards: (await tasksOf(c, a.project.id)).map((t) => t.id).sort() };
    await downgradeAndBoot(c, () => {});
    const after = { ids: reservedIds(c), agents: (await agentsOf(c, a.project.id)).map((x) => x.id).sort(), cards: (await tasksOf(c, a.project.id)).map((t) => t.id).sort() };
    c.eq("a reboot adds no project, no agent and no card", after, before);
  }),

  own("db-setup-home-on-a-dev-install-seeds-the-setup-assistant-operator-and-the-auditor-beside-the-platform-home-and-a-reboot-adds-nothing", "with the dev flag on, the Platform setup home and the Loom Platform home both exist, the setup home's operator is bound to the setup-role Setup Assistant profile and is no platform lead, its Workspace Auditor runs the workspace-auditor profile with its doctrine prompt and comes after the operator, the Loom Platform home holds exactly its two platform agents, and a reboot adds no project and no agent", ["GET /api/setup/home", "GET /api/platform/home", "GET /api/profiles"], async (c) => {
    const a = await home(c);
    const plat = (await c.api.get("/api/platform/home")).json;
    const byId = new Map((await profiles(c)).map((p) => [p.id, p]));
    const op = a.agents.find((x) => x.name === "Platform");
    const aud = a.agents.find((x) => x.name === "Workspace Auditor");
    c.eq("both reserved homes exist under their own names", reserved(c).map((r) => r[1]), ["Loom Platform", "Platform"]);
    c.eq("the Loom Platform home holds exactly the Platform Auditor and the Platform Lead", names(plat.agents), ["Platform Auditor", "Platform Lead"]);
    c.eq("the operator is bound to the setup-role Setup Assistant profile", [byId.get(op?.profileId)?.name, byId.get(op?.profileId)?.role], ["Setup Assistant", "setup"]);
    c.eq("a dev install pins no lead and the home reports none", [meta(c, "setup.platformLeadAgentId"), a.resolvedLead], [null, { agentId: null, role: null }]);
    c.eq("the Workspace Auditor runs the workspace-auditor profile", [byId.get(aud?.profileId)?.name, byId.get(aud?.profileId)?.role], ["Workspace Auditor", "workspace-auditor"]);
    c.check("the auditor's prompt loads its doctrine skill and is not a stub", aud.startupPrompt.includes("/workspace-audit") && aud.startupPrompt.length > 200, aud.startupPrompt.slice(0, 120));
    c.eq("the operator comes before the auditor in the home's agent order", [a.agents.findIndex((x) => x.name === "Platform") < a.agents.findIndex((x) => x.name === "Workspace Auditor")], [true]);
    const before = { ids: reservedIds(c), setup: (await agentsOf(c, a.project.id)).map((x) => x.id).sort(), plat: plat.agents.map((x) => x.id).sort() };
    await downgradeAndBoot(c, () => {});
    const again = { ids: reservedIds(c), setup: (await agentsOf(c, a.project.id)).map((x) => x.id).sort(), plat: (await c.api.get("/api/platform/home")).json.agents.map((x) => x.id).sort() };
    c.eq("a reboot adds no project and no agent to either home", again, before);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-operator-rename-and-legacy-home-name-migrations-touch-only-their-own-row", "on a dev install a stored operator agent still named Setup Assistant on the setup-role profile is renamed Platform at the next boot while an agent named My Helper in the same home and a Setup Assistant agent of an ordinary project stay as they were, and a setup home stored under the old name Getting Started with no id marker is renamed Platform in place on a non-dev install without a second home, while with the marker present a deliberate rename back to Getting Started is left alone on every boot", ["GET /api/setup/home", "POST /api/projects/:id/agents", "PATCH /api/projects/:id"], async (c) => {
    const h = await home(c);
    const op = h.agents.find((x) => x.name === "Platform");
    const setupProfile = op.profileId;
    const p = await c.project();
    const ordinary = (await c.api.post(`/api/projects/${p.id}/agents`, { name: "Setup Assistant" })).json;
    const mine = (await c.api.post(`/api/projects/${h.project.id}/agents`, { name: "My Helper" })).json;
    c.check("(setup) both extra agents exist", !!ordinary.id && !!mine.id, JSON.stringify([ordinary, mine]));
    await downgradeAndBoot(c, sql("UPDATE agents SET name = 'Setup Assistant' WHERE id = ?", op.id));
    const after = (await agentsOf(c, h.project.id));
    c.eq("the legacy operator name is back to Platform and the agent is the same row, bound to the same profile", [after.find((x) => x.id === op.id)?.name, after.find((x) => x.id === op.id)?.profileId], ["Platform", setupProfile]);
    c.eq("the agent named My Helper in the same home is untouched", after.find((x) => x.id === mine.id)?.name, "My Helper");
    c.eq("a Setup Assistant agent in an ordinary project is untouched", (await agentsOf(c, p.id)).find((x) => x.id === ordinary.id)?.name, "Setup Assistant");
    await downgradeAndBoot(c, () => {});
    c.eq("the next boot renames nothing again", names(await agentsOf(c, h.project.id)), names(after));

    c.daemon.extraEnv = {};
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE projects SET name = 'Getting Started' WHERE id = ?").run(h.project.id); db.prepare("DELETE FROM app_meta WHERE key = ?").run(SETUP_KEY); });
    c.eq("the pre-marker home stored as Getting Started is renamed Platform in place: the same one reserved row, marker back on it", [setupHomes(c), meta(c, SETUP_KEY)], [[[h.project.id, "Platform"]], h.project.id]);
    c.eq("and it still holds its operator agent", (await agentsOf(c, h.project.id)).some((x) => x.id === op.id), true);

    c.status("(setup) the owner renames the home back to the old literal", await c.api.patch(`/api/projects/${h.project.id}`, { name: "Getting Started" }), 200);
    for (const boot of ["first", "second"]) {
      await downgradeAndBoot(c, () => {});
      c.eq(`the ${boot} boot after a deliberate rename keeps the name and mints no second home`, setupHomes(c), [[h.project.id, "Getting Started"]]);
    }
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-id-marker-survives-a-rename-and-is-restored-when-lost-stale-or-pointing-at-an-ordinary-project", "after the owner renames the setup home a boot mints no second home and puts a deleted Workspace Auditor back into the renamed one, a home stored without its id marker gets the marker back on the next boot and a later rename still mints nothing, and a marker pointing at a project that does not exist or at an ordinary project is replaced by the home's own id with no second home", ["GET /api/setup/home", "PATCH /api/projects/:id", "DELETE /api/agents/:id"], async (c) => {
    const h = await home(c);
    const id = h.project.id;
    const aud = h.agents.find((x) => x.name === "Workspace Auditor");
    c.status("(setup) the owner renames the home", await c.api.patch(`/api/projects/${id}`, { name: "My Renamed Platform" }), 200);
    c.status("(setup) the owner deletes the Workspace Auditor", await c.api.del(`/api/agents/${aud.id}`), 200);
    await downgradeAndBoot(c, () => {});
    const h1 = await home(c);
    c.eq("a boot after the rename keeps the one renamed home and seeds the auditor into it", [reservedIds(c), h1.project.name, h1.agents.filter((x) => x.name === "Workspace Auditor").length], [[id], "My Renamed Platform", 1]);

    c.status("(setup) the owner renames it back", await c.api.patch(`/api/projects/${id}`, { name: "Platform" }), 200);
    await downgradeAndBoot(c, sql("DELETE FROM app_meta WHERE key = ?", SETUP_KEY));
    c.eq("a boot with no marker puts the marker back on the home and mints no second one", [meta(c, SETUP_KEY), reservedIds(c)], [id, [id]]);
    c.status("(setup) the owner renames it again", await c.api.patch(`/api/projects/${id}`, { name: "Something Else Entirely" }), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("a rename after the marker came back still mints no second home", [reservedIds(c), (await home(c)).project.name], [[id], "Something Else Entirely"]);

    c.status("(setup) the owner renames it back", await c.api.patch(`/api/projects/${id}`, { name: "Platform" }), 200);
    await downgradeAndBoot(c, sql("UPDATE app_meta SET value = 'no-such-project' WHERE key = ?", SETUP_KEY));
    c.eq("a marker naming a project that does not exist is replaced by the home's id", [meta(c, SETUP_KEY), reservedIds(c)], [id, [id]]);
    const ordinary = await c.project();
    await downgradeAndBoot(c, sql("UPDATE app_meta SET value = ? WHERE key = ?", ordinary.id, SETUP_KEY));
    c.eq("a marker naming an ordinary project is replaced by the home's id", [meta(c, SETUP_KEY), reservedIds(c)], [id, [id]]);
  }),

  own("db-setup-home-archived-home-without-a-marker-counts-as-seeded-and-no-live-twin-is-minted", "a setup home stored archived and without its id marker is found by name on the next boot: the marker is stamped onto it and no second, live home is minted", ["GET /api/projects"], async (c) => {
    const id = (await home(c)).project.id;
    const stamp = "2020-01-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(stamp, id); db.prepare("DELETE FROM app_meta WHERE key = ?").run(SETUP_KEY); });
    c.eq("the archived home is still the only reserved row and the marker is stamped onto it", [reserved(c), meta(c, SETUP_KEY)], [[[id, "Platform", stamp]], id]);
  }),

  own("db-setup-home-a-marker-naming-the-other-reserved-home-is-repaired-and-the-auditor-never-lands-on-it", "on a dev install a setup marker pointing at the Loom Platform home, with or without the platform marker, is put back on the real setup home at the next boot, no third home is minted, a deleted Workspace Auditor is seeded back into the setup home and never into the Loom Platform home", ["GET /api/setup/home", "GET /api/platform/home", "DELETE /api/agents/:id"], async (c) => {
    const h = await home(c);
    const setupId = h.project.id;
    const plat = (await c.api.get("/api/platform/home")).json;
    const platId = plat.project.id;
    const platAgents = names(plat.agents);
    for (const [label, edit] of [
      ["the platform marker still set", (db) => db.prepare("UPDATE app_meta SET value = ? WHERE key = ?").run(platId, SETUP_KEY)],
      ["the platform marker lost", (db) => { db.prepare("UPDATE app_meta SET value = ? WHERE key = ?").run(platId, SETUP_KEY); db.prepare("DELETE FROM app_meta WHERE key = ?").run(PLATFORM_KEY); }],
    ]) {
      const aud = (await home(c)).agents.find((x) => x.name === "Workspace Auditor");
      c.status(`(${label}) the owner deletes the Workspace Auditor`, await c.api.del(`/api/agents/${aud.id}`), 200);
      await downgradeAndBoot(c, edit);
      const now = await home(c);
      c.eq(`(${label}) the setup marker is back on the setup home and there are still two reserved homes`, [meta(c, SETUP_KEY), reservedIds(c).length, now.project.id], [setupId, 2, setupId]);
      c.eq(`(${label}) the auditor is back in the setup home exactly once and the Loom Platform home gained no agent`, [now.agents.filter((x) => x.name === "Workspace Auditor").length, names((await c.api.get("/api/platform/home")).json.agents)], [1, platAgents]);
    }
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
