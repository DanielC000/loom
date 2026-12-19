// B1 DB round 2, what the daemon seeds into a fresh home and keeps across boots: the Companion rig, the Setup Assistant and Workspace Auditor profiles, and the profile role vocabulary
// (TS tests companion-seed, setup-profile). Read over REST on the judge's own daemon; the TS tests call the seed functions directly, which the judge cannot.
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const profiles = async (c) => (await c.api.get("/api/profiles")).json;
const byName = (list, name) => list.filter((p) => p.name === name);
const agentsOf = async (c) => (await c.api.get("/api/agents")).json;

export default [
  S("db-fresh-home-seeds-the-companion-profile-and-agent-once", "a fresh home carries one Companion profile (assistant role, restricted tools, a description and an icon) and one Companion agent in the Platform home bound to it with a light persona prompt and listed after the operator, with no session or companion config created; a further boot seeds neither again and keeps a customised profile and agent prompt", ["GET /api/profiles", "GET /api/agents", "GET /api/setup/home", "GET /api/companion/config"], async (c) => {
    const list = await profiles(c);
    const [companion] = byName(list, "Companion");
    c.eq("exactly one Companion profile, with the assistant role and restricted tools", [byName(list, "Companion").length, companion?.role, companion?.restrictedTools], [1, "assistant", true]);
    c.eq("it carries a description of some length and an icon", [typeof companion?.description === "string" && companion.description.length > 20, !!companion?.icon], [true, true]);
    const home = (await c.api.get("/api/setup/home")).json;
    const homeId = home.project?.id ?? home.agents[0].projectId;
    const inHome = (await agentsOf(c)).filter((a) => a.projectId === homeId);
    const agent = inHome.find((a) => a.name === "Companion");
    c.eq("one Companion agent sits in the Platform home, bound to the Companion profile", [inHome.filter((a) => a.name === "Companion").length, agent?.profileId === companion?.id], [1, true]);
    c.eq("its persona prompt is light and leaves the untrusted-input and reply wording to the server-owned brief", [typeof agent?.startupPrompt === "string" && agent.startupPrompt.length > 40, agent?.startupPrompt?.includes("UNTRUSTED"), agent?.startupPrompt?.includes("chat_reply")], [true, false, false]);
    c.eq("the operator stays first in the home", [...inHome].sort((a, b) => a.position - b.position)[0]?.name, "Platform");
    const noSpawn = async () => { const db = openRead(c.daemon.loomHome); try { return [db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, db.prepare("SELECT COUNT(*) AS n FROM companion_config").get().n]; } finally { db.close(); } };
    c.eq("seeding started no session and wrote no companion config", await noSpawn(), [0, 0]);

    c.status("a user customises the Companion profile", await c.api.put(`/api/profiles/${companion.id}`, { description: "MY EDITED DESCRIPTION", restrictedTools: false }), 200);
    c.status("and its agent's prompt", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "USER EDITED PERSONA" }), 200);
    await downgradeAndBoot(c, () => {});
    const again = await profiles(c);
    const agentAgain = (await agentsOf(c)).filter((a) => a.projectId === homeId && a.name.startsWith("Companion"));
    c.eq("a further boot seeds no second Companion profile or agent", [byName(again, "Companion").length, agentAgain.length], [1, 1]);
    c.eq("and keeps the customised profile and agent prompt", [byName(again, "Companion")[0]?.description, byName(again, "Companion")[0]?.restrictedTools, agentAgain[0]?.startupPrompt], ["MY EDITED DESCRIPTION", false, "USER EDITED PERSONA"]);
    c.eq("the second boot still created no session or companion config", await noSpawn(), [0, 0]);
  }),

  S("db-profile-roles-and-the-seeded-setup-and-workspace-auditor-rigs", "the profile roles a human can save include setup and exclude auditor and unknown ones; a fresh home seeds the Setup Assistant (setup role, not browser capable) and the Workspace Auditor (workspace-auditor role, no skills, an icon) plus the Platform lead without the dev-only Platform audit, and resetting a tampered Setup Assistant restores its bundled description and icon", ["POST /api/profiles", "GET /api/profiles", "POST /api/profiles/:id/reset"], async (c) => {
    const roleStatus = async (role) => (await c.api.post("/api/profiles", { name: c.uniq(`role-${role}`), role })).status;
    c.eq("setup, manager, worker and platform are accepted", await Promise.all(["setup", "manager", "worker", "platform"].map(roleStatus)), [201, 201, 201, 201]);
    c.eq("auditor and an invented role are refused", [await roleStatus("auditor"), await roleStatus("boss")], [400, 400]);
    const list = await profiles(c);
    const [setup] = byName(list, "Setup Assistant");
    c.eq("the Setup Assistant is seeded with the setup role and a description and is not browser capable", [byName(list, "Setup Assistant").length, setup?.role, typeof setup?.description === "string" && setup.description.length > 0, setup?.browserTesting === true], [1, "setup", true, false]);
    const [auditor] = byName(list, "Workspace Auditor");
    c.eq("the Workspace Auditor is seeded with its role, no skills, an icon and a description", [byName(list, "Workspace Auditor").length, auditor?.role, auditor?.skills ?? null, typeof auditor?.icon, typeof auditor?.description === "string" && auditor.description.length > 0], [1, "workspace-auditor", null, "string", true]);
    c.eq("the Platform lead profile is seeded and the dev-only Platform audit is not", [byName(list, "Platform-lead").length, byName(list, "Platform-audit").length], [1, 0]);
    const original = { description: setup.description, icon: setup.icon, role: setup.role };
    c.status("tampering with the Setup Assistant", await c.api.put(`/api/profiles/${setup.id}`, { description: "tampered", icon: "x" }), 200);
    c.eq("(setup) the tamper took", (await c.api.get(`/api/profiles/${setup.id}`)).json.description, "tampered");
    c.status("resetting it to the bundled profile", await c.api.post(`/api/profiles/${setup.id}/reset`), 200);
    const after = (await c.api.get(`/api/profiles/${setup.id}`)).json;
    c.eq("the reset restored the role, description and icon", { description: after.description, icon: after.icon, role: after.role }, original);
    await downgradeAndBoot(c, () => {});
    const again = await profiles(c);
    c.eq("a further boot seeds none of them again", ["Setup Assistant", "Workspace Auditor", "Platform-lead"].map((n) => byName(again, n).length), [1, 1, 1]);
    c.eq("and the profile ids are unchanged", ["Setup Assistant", "Workspace Auditor"].map((n) => byName(again, n).map((p) => p.id)), ["Setup Assistant", "Workspace Auditor"].map((n) => byName(list, n).map((p) => p.id)));
  }),

  S("db-seeded-image-gen-capability-has-its-pinned-recipe-and-single-tool-grant", "the image-gen capability seeded into a fresh home is a pinned npm package that needs a connection and a scratch dir, grants only the generate_image tool (not the server wildcard or generate_video), carries a description that names the spend-guard gap and the owner-set cap, and is not seeded twice by a further boot", ["boot DB schema", "GET /api/capabilities"], async (c) => {
    const row = () => { const db = openRead(c.daemon.loomHome); try { const rows = db.prepare("SELECT * FROM capability_defs WHERE slug = 'image-gen'").all().map((r) => ({ ...r })); return { rows, total: db.prepare("SELECT COUNT(*) AS n FROM capability_defs").get().n }; } finally { db.close(); } };
    const first = row();
    const [r] = first.rows;
    c.eq("exactly one image-gen row exists", first.rows.length, 1);
    c.eq("it is a stdio server on the pinned-npm kind that needs a connection and a scratch dir", [r?.transport, r?.kind, r?.requires_connection, r?.wants_scratch_dir, /gemini|imagen/i.test(r?.name ?? "")], ["stdio", "npm-pinned", 1, 1, true]);
    c.eq("the secret rides under GEMINI_API_KEY", r?.secret_env_var, "GEMINI_API_KEY");
    const grant = JSON.parse(r?.tool_allowlist_json ?? "null");
    c.eq("it grants exactly the one image tool, not the server wildcard and not video", [grant, grant?.includes("mcp__image-gen"), grant?.includes("mcp__image-gen__generate_video")], [["mcp__image-gen__generate_image"], false, false]);
    const prov = JSON.parse(r?.provision_json ?? "null");
    c.eq("the recipe names the package at an exact pinned version, its own bin entry and its output directory variable", [prov?.kind, prov?.package, /^\d+\.\d+\.\d+/.test(prov?.version ?? ""), typeof prov?.binRelativeToPackageJson === "string" && prov.binRelativeToPackageJson.length > 0, typeof prov?.outputDirEnvVar === "string" && prov.outputDirEnvVar.length > 0], ["npm-pinned", "mcp-imagenate", true, true, true]);
    c.eq("its description names the spend guard gap, says the authenticated_request guard does not cover this path and points to an owner-set spend cap", [/spend/i.test(r?.description ?? "") && /guard/i.test(r?.description ?? ""), (r?.description ?? "").includes("authenticated_request"), /owner-set spend cap/i.test(r?.description ?? "")], [true, true, true]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot seeds nothing twice", [row().rows.length, row().total], [1, first.total]);
  }),

  S("db-sessions-table-without-orchestration-columns-opens-with-null-lineage", "a sessions table that predates the orchestration columns opens in place: the old row keeps its engine id and state, and its role, parent, task, worktree, branch, recycled-from and context counters read null with the generation at 0", ["GET /api/sessions"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const id = c.uniq("legacy-session");
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE sessions");
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, engine_session_id TEXT, title TEXT, cwd TEXT NOT NULL, process_state TEXT NOT NULL DEFAULT 'none', resumability TEXT NOT NULL DEFAULT 'unknown', busy INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_activity TEXT NOT NULL, last_error TEXT)");
      db.prepare("INSERT INTO sessions (id, project_id, agent_id, engine_session_id, title, cwd, process_state, resumability, busy, created_at, last_activity, last_error) VALUES (?, ?, ?, 'eng-legacy', NULL, ?, 'exited', 'resumable', 0, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)").run(id, p.id, agent.id, c.knownPaths.home);
    });
    const row = (await c.api.get("/api/sessions")).json.find((s) => s.id === id);
    c.check("the old session is listed", !!row, JSON.stringify((await c.api.get("/api/sessions")).json.map((s) => s.id)).slice(0, 200));
    c.eq("it keeps its engine id, state and busy flag", [row?.engineSessionId, row?.processState, row?.busy], ["eng-legacy", "exited", false]);
    c.eq("its role, parent, task, worktree, branch and recycled-from read null and its generation 0", [row?.role, row?.parentSessionId, row?.taskId, row?.worktreePath, row?.branch, row?.recycledFrom, row?.gen], [null, null, null, null, null, null, 0]);
    c.eq("its context counters read null", [row?.ctxInputTokens, row?.ctxTurns, row?.ctxUpdatedAt], [null, null, null]);
    await downgradeAndBoot(c, () => {});
    const again = (await c.api.get("/api/sessions")).json.find((s) => s.id === id);
    c.eq("a further boot keeps the row as it was", [again?.engineSessionId, again?.gen, again?.role ?? null], ["eng-legacy", 0, null]);
  }),
];
