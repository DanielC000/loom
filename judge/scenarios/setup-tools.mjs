// The Setup Assistant's loom-setup tools, and the places it shares a writer with the Platform Lead's loom-platform:
// each surface's refusal is asserted separately, because the two-path asymmetry is where the bugs live. Every call is a
// real MCP call with an asserted effect or refusal; REST confirms it from outside.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own, S } from "../lib/runner.mjs";
import { agentNames, isRefusal, lead, setup } from "../lib/surfaces.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const projectRow = async (c, id) => (await c.api.get("/api/projects")).json.find((p) => p.id === id);
const reserved = /reserved/;

export default [
  S("setup-project-create-init-and-reads", "project_create and project_init bind a project through the agent validator and refuse bad paths and human-only config; project_get and list_all_projects read it back", ["project_create", "project_init", "project_get", "list_all_projects"], async (c) => {
    const A = await setup(c);
    const repo = c.makeRepo();
    c.check("a path that is not a git repository is refused", /not an existing git repository/.test((await A.call("project_create", { name: c.uniq("sp"), repoPath: path.join(repo, "missing") })).error ?? ""));
    c.check("neither repoPath nor vaultPath is refused", /provide repoPath/.test((await A.call("project_create", { name: c.uniq("sp") })).error ?? ""));
    c.check("a vault-only path that does not exist is refused", /not an existing directory/.test((await A.call("project_create", { name: c.uniq("sp"), vaultPath: path.join(repo, "missing") })).error ?? ""));
    for (const [what, config] of [["gateCommand", { orchestration: { gateCommand: "echo hi" } }], ["alertWebhook", { alertWebhook: { url: "http://example.invalid" } }]]) {
      c.check(`config with ${what} is refused as an unknown key`, /invalid config/.test((await A.call("project_create", { name: c.uniq("sp"), repoPath: repo, config })).error ?? ""));
    }
    const before = (await c.api.get("/api/projects")).json.length;
    const name = c.uniq("sp-ok");
    const made = await A.call("project_create", { name, repoPath: repo, config: { memory: { topK: 3 } } });
    c.eq("a git project binds its repo with no vault and is not reserved", [made.name, made.repoPath, made.vaultPath, made.vaultOnly, made.reserved], [name, repo, "", false, false]);
    c.eq("its config override is stored", (await projectRow(c, made.id)).config, { memory: { topK: 3 } });
    c.eq("exactly one project was added", (await c.api.get("/api/projects")).json.length, before + 1);

    const notes = c.makeRepo();
    const vaultOnly = await A.call("project_create", { name: c.uniq("sp-v"), vaultPath: notes });
    c.eq("a vault-only project binds both paths to the folder", [vaultOnly.repoPath, vaultOnly.vaultPath, vaultOnly.vaultOnly], [notes, notes, true]);

    const git = await A.call("project_init", { name: c.uniq("si-git") });
    c.check("project_init builds a git project under the sanctioned base", fs.existsSync(path.join(git.repoPath, ".git")) && git.vaultPath === "" && git.vaultOnly === false, JSON.stringify(git));
    const vault = await A.call("project_init", { name: c.uniq("si-vault"), kind: "vault" });
    c.check("and kind vault leaves a plain notes folder", vault.vaultOnly === true && vault.vaultPath === vault.repoPath && !fs.existsSync(path.join(vault.repoPath, ".git")), JSON.stringify(vault));
    c.check("a traversing dirName is refused", isRefusal(await A.call("project_init", { name: "esc", dirName: "../escape" })));
    c.check("a human-only config key is refused", /invalid config/.test((await A.call("project_init", { name: "cfg", config: { alertWebhook: { url: "http://example.invalid" } } })).error ?? ""));
    c.eq("neither refusal left a project behind", (await c.api.get("/api/projects")).json.filter((p) => ["esc", "cfg"].includes(p.name)), []);

    c.eq("project_get returns the full row by id", (await A.call("project_get", { projectId: made.id })).repoPath, repo);
    c.eq("and by an 8-char id prefix", (await A.call("project_get", { projectId: made.id.slice(0, 8) })).id, made.id);
    c.eq("an unknown project", (await A.call("project_get", { projectId: UNKNOWN })).error, "project not found");
    let all = await A.call("list_all_projects", {});
    if (all?.projectsFile) all = fs.readFileSync(all.projectsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); // a shared daemon holding many projects spills the list past the inline budget
    c.check("list_all_projects lists the new project and the reserved home", all.some((p) => p.id === made.id) && all.some((p) => p.reserved === true), JSON.stringify(all.map((p) => [p.name, p.reserved])));
  }),

  S("setup-project-configure-update-archive", "project_configure merges and guards the agent config tier, project_update is atomic, and project_archive refuses the reserved home", ["project_configure", "project_update", "project_archive"], async (c) => {
    const A = await setup(c);
    const home = A.homeProjectId;
    const p = await A.call("project_create", { name: c.uniq("sc"), repoPath: c.makeRepo() });
    const cfg = async () => (await projectRow(c, p.id)).config;

    const first = await A.call("project_configure", { projectId: p.id, config: { memory: { topK: 3 } } });
    c.eq("configure answers ok with the project id", [first.ok, first.projectId], [true, p.id]);
    const second = await A.call("project_configure", { projectId: p.id.slice(0, 8), config: { memory: { maxNotes: 50 } } });
    c.eq("a second patch (by id prefix) deep-merges rather than replaces", [second.config.memory, (await cfg()).memory], [{ topK: 3, maxNotes: 50 }, { topK: 3, maxNotes: 50 }]);
    const gate = await A.call("project_configure", { projectId: p.id, config: { orchestration: { gateCommand: "x" } } });
    c.check("gateCommand is refused and the valid top-level keys are listed", /Unrecognized key/.test(gate.error ?? "") && gate.validTopLevelKeys.includes("memory") && !gate.validTopLevelKeys.includes("sessionEnv"), JSON.stringify(gate));
    c.check("bypassPermissions is refused", /human-only/.test((await A.call("project_configure", { projectId: p.id, config: { permission: { mode: "bypassPermissions" } } })).error ?? ""));
    c.eq("a refused patch changed nothing", (await cfg()).memory, { topK: 3, maxNotes: 50 });
    c.check("the reserved home is refused", reserved.test((await A.call("project_configure", { projectId: home, config: { memory: { topK: 1 } } })).error ?? ""));
    c.eq("an unknown project", (await A.call("project_configure", { projectId: UNKNOWN, config: {} })).error, "project not found");

    c.status("a human sets a deny rule over REST", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { deny: ["Bash(rm:*)"] } } }), 200);
    await A.call("project_configure", { projectId: p.id, config: { permission: { deny: ["Read(secrets/**)"] } } });
    const deny = (await cfg()).permission.deny;
    c.check("a patch can only grow permission.deny: the human's rule is retained beside the new one", deny.includes("Bash(rm:*)") && deny.includes("Read(secrets/**)"), JSON.stringify(deny));
    await A.call("project_configure", { projectId: p.id, config: { permission: { deny: [] } } });
    c.check("and an empty patch cannot narrow it", (await cfg()).permission.deny.includes("Bash(rm:*)"), JSON.stringify((await cfg()).permission));
    c.status("a human sets a permission mode", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { mode: "bypassPermissions" } } }), 200);
    c.check("a human-set mode cannot be changed by the agent tier, even to acceptEdits", isRefusal(await A.call("project_configure", { projectId: p.id, config: { permission: { mode: "acceptEdits" } } })));
    c.eq("and it is still the human's mode", (await cfg()).permission.mode, "bypassPermissions");

    const renamed = await A.call("project_update", { projectId: p.id, name: "setup-renamed", config: { memory: { topK: 4 } } });
    c.eq("project_update renames and merges config in one call", [renamed.name, renamed.config.memory], ["setup-renamed", { topK: 4, maxNotes: 50 }]);
    c.eq("REST agrees", [(await projectRow(c, p.id)).name, (await cfg()).memory.topK], ["setup-renamed", 4]);
    const bad = await A.call("project_update", { projectId: p.id, name: "never-lands", vaultPath: path.join(p.repoPath, "missing") });
    c.check("a bad vaultPath is refused", isRefusal(bad), JSON.stringify(bad));
    c.eq("and the rename in the same call did not land either", (await projectRow(c, p.id)).name, "setup-renamed");
    const relative = await A.call("project_update", { projectId: p.id, vaultPath: "relative/notes" });
    c.check("a relative vaultPath is refused", isRefusal(relative), JSON.stringify(relative));
    c.eq("and the stored vaultPath is unchanged", (await projectRow(c, p.id)).vaultPath, "");
    c.check("repoPath is not an editable field on this surface", (await A.raw("project_update", { projectId: p.id, repoPath: "/x" })).isError === true);
    c.check("a human-only config key is refused", isRefusal(await A.call("project_update", { projectId: p.id, config: { orchestration: { gateCommand: "x" } } })));
    c.check("the reserved home is refused", reserved.test((await A.call("project_update", { projectId: home, name: "hijack" })).error ?? ""));
    c.eq("an unknown project", (await A.call("project_update", { projectId: UNKNOWN, name: "x" })).error, "project not found");

    c.eq("archiving an unknown project", (await A.call("project_archive", { projectId: UNKNOWN })).error, "project not found");
    c.check("archiving the reserved home is refused", reserved.test((await A.call("project_archive", { projectId: home })).error ?? ""));
    const arch = await A.call("project_archive", { projectId: p.id });
    c.eq("archiving a user project", [arch.archived, arch.projectId, typeof arch.workDir.bytes], [true, p.id, "number"]);
    c.eq("it left the active list and is in the archived list", [!!(await projectRow(c, p.id)), (await c.api.get("/api/projects/archived")).json.some((x) => x.id === p.id)], [false, true]);
  }),

  S("setup-agents-profiles-and-reads", "agent_create, agent_update, profile_create, profile_update and profile_assign build rigs inside the least-privilege envelope; the list and get reads page and resolve prefixes", ["agent_create", "agent_update", "profile_create", "profile_update", "profile_assign", "agent_get", "profile_get", "list_all_agents", "list_all_sessions"], async (c) => {
    const A = await setup(c);
    const p = await A.call("project_create", { name: c.uniq("sa"), repoPath: c.makeRepo() });

    const agent = await A.call("agent_create", { projectId: p.id, name: "builder", startupPrompt: "foo bar" });
    c.eq("agent_create makes a plain agent in the project", [agent.projectId, agent.name, agent.startupPrompt, agent.profileId, agent.endpoint], [p.id, "builder", "foo bar", null, false]);
    c.eq("REST lists it", await agentNames(c, p.id), ["builder"]);
    c.check("a twin name is refused", /already named/.test((await A.call("agent_create", { projectId: p.id, name: "Builder" })).error ?? ""));
    c.eq("an unknown project", (await A.call("agent_create", { projectId: UNKNOWN, name: "x" })).error, "project not found");
    c.eq("an unknown profile", (await A.call("agent_create", { projectId: p.id, name: "x", profileId: UNKNOWN })).error, "profile not found");

    const rig = await A.call("profile_create", { profile: { name: c.uniq("rig"), role: "worker", description: "made by setup" } });
    c.eq("profile_create makes a worker rig", [rig.role, rig.description, rig.browserTesting, rig.vaultWrite], ["worker", "made by setup", false, false]);
    c.eq("profile_get returns it by id prefix", (await A.call("profile_get", { profileId: rig.id.slice(0, 8) })).id, rig.id);
    c.eq("an unknown profile", (await A.call("profile_get", { profileId: UNKNOWN })).error, "profile not found");
    const manager = await A.call("profile_create", { profile: { name: c.uniq("mgr-rig"), role: "manager", description: "m" } });
    c.eq("a manager rig is allowed", manager.role, "manager");
    for (const [what, profile] of [["a platform role", { role: "platform" }], ["an auditor role", { role: "auditor" }], ["a setup role", { role: "setup" }], ["browserTesting", { role: "worker", browserTesting: true }], ["vaultWrite", { role: "worker", vaultWrite: true }], ["harness", { role: "worker", harness: "codex" }], ["connections", { role: "worker", connections: [] }]]) {
      const r = await A.call("profile_create", { profile: { name: c.uniq("bad"), description: "d", ...profile } });
      c.check(`profile_create refuses ${what}`, isRefusal(r), JSON.stringify(r));
    }
    c.eq("none of the refusals minted a profile", (await c.api.get("/api/profiles")).json.filter((x) => x.name.startsWith("bad-")).length, 0);

    const edited = await A.call("profile_update", { profileId: rig.id, patch: { description: "edited" } });
    c.eq("profile_update patches a worker rig", [edited.description, (await c.api.get(`/api/profiles/${rig.id}`)).json.description], ["edited", "edited"]);
    c.check("a patch that makes it a platform rig is refused", isRefusal(await A.call("profile_update", { profileId: rig.id, patch: { role: "platform" } })));
    c.check("a patch that sets a human-only capability is refused", isRefusal(await A.call("profile_update", { profileId: rig.id, patch: { browserTesting: true } })));
    c.eq("the rig kept its role", (await c.api.get(`/api/profiles/${rig.id}`)).json.role, "worker");
    c.eq("an unknown profile", (await A.call("profile_update", { profileId: UNKNOWN, patch: {} })).error, "profile not found");

    const assigned = await A.call("profile_assign", { agentId: agent.id.slice(0, 8), profileId: rig.id });
    c.eq("profile_assign binds the rig (agent by id prefix)", [assigned.profileId, (await A.call("agent_get", { agentId: agent.id })).profileId], [rig.id, rig.id]);
    c.eq("an unknown profile", (await A.call("profile_assign", { agentId: agent.id, profileId: UNKNOWN })).error, "profile not found");
    c.check("an unknown agent", isRefusal(await A.call("profile_assign", { agentId: UNKNOWN, profileId: rig.id })));

    const set = await A.call("agent_update", { agentId: agent.id, startupPrompt: "hello world" });
    c.eq("startupPrompt replaces the prompt", set.startupPrompt, "hello world");
    c.eq("appendToStartupPrompt joins with a blank line", (await A.call("agent_update", { agentId: agent.id, appendToStartupPrompt: "second" })).startupPrompt, "hello world\n\nsecond");
    c.eq("replaceInStartupPrompt edits one clause", (await A.call("agent_update", { agentId: agent.id, replaceInStartupPrompt: { old: "hello", new: "goodbye" } })).startupPrompt, "goodbye world\n\nsecond");
    c.check("a clause that is not there is refused", isRefusal(await A.call("agent_update", { agentId: agent.id, replaceInStartupPrompt: { old: "absent", new: "x" } })));
    c.check("two ways to edit the prompt at once are refused", isRefusal(await A.call("agent_update", { agentId: agent.id, startupPrompt: "x", appendToStartupPrompt: "y" })));
    c.eq("the prompt survived the refusals", (await A.call("agent_get", { agentId: agent.id })).startupPrompt, "goodbye world\n\nsecond");
    c.eq("a rename applies", (await A.call("agent_update", { agentId: agent.id, name: "renamed" })).name, "renamed");
    c.eq("profileId null clears the rig", [(await A.call("agent_update", { agentId: agent.id, profileId: null })).profileId, (await A.call("agent_get", { agentId: agent.id })).profileId], [null, null]);
    c.eq("an unknown agent", (await A.call("agent_update", { agentId: UNKNOWN, name: "x" })).error, "agent not found");
    c.eq("agent_get of an unknown agent", (await A.call("agent_get", { agentId: UNKNOWN })).error, "agent not found");

    await A.call("agent_create", { projectId: p.id, name: "second" });
    const bare = await A.call("list_all_agents", { projectId: p.id });
    c.eq("list_all_agents is a bare summary array that drops the prompt", [bare.map((a) => a.name).sort(), bare.some((a) => "startupPrompt" in a)], [["renamed", "second"], false]);
    const page = await A.call("list_all_agents", { projectId: p.id, limit: 1 });
    c.eq("a limit switches to the page envelope", [page.agents.length, page.total, page.returned, page.nextOffset], [1, 2, 1, 1]);
    c.eq("the last page has no next offset", (await A.call("list_all_agents", { projectId: p.id, limit: 1, offset: 1 })).nextOffset, null);
    c.check("full:true returns whole rows", (await A.call("list_all_agents", { projectId: p.id, full: true })).every((a) => "startupPrompt" in a));
    c.eq("an unknown project filter is an error, never []", (await A.call("list_all_agents", { projectId: UNKNOWN })).error, "project not found");

    const s = await A.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "plain" });
    c.eq("session_spawn starts a plain session on that agent", [s.projectId, s.agentId, s.processState], [p.id, agent.id, "live"]);
    const mine = await A.call("list_all_sessions", { projectId: p.id });
    c.eq("list_all_sessions lists it, enriched with project and agent names", mine.map((x) => [x.id, x.projectName, x.agentName]), [[s.id, p.name, "renamed"]]);
    c.eq("a state filter of exited hides the live session", await A.call("list_all_sessions", { projectId: p.id, state: "exited" }), []);
    c.eq("a limit returns the page envelope", (await A.call("list_all_sessions", { projectId: p.id, limit: 1 })).total, 1);
    c.eq("an unknown project filter", (await A.call("list_all_sessions", { projectId: UNKNOWN })).error, "project not found");
    const mgr = await A.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "manager" });
    c.eq("a manager session gets the manager role", mgr.role, "manager");
    for (const role of ["worker", "platform", "setup", "auditor", "operator"]) {
      c.check(`session_spawn refuses role ${role}`, /refuses role/.test((await A.call("session_spawn", { projectId: p.id, agentId: agent.id, role })).error ?? ""));
    }
    c.check("an unknown agent is refused", isRefusal(await A.call("session_spawn", { projectId: p.id, agentId: UNKNOWN, role: "plain" })));
    c.eq("only the two allowed spawns exist", (await A.call("list_all_sessions", { projectId: p.id })).length, 2);
  }),

  own("setup-templates-and-end-me", "template_list and template_apply stand up a template in a user project once and refuse the reserved home; end_me stops the calling session", ["template_list", "template_apply", "end_me"], async (c) => {
    const A = await setup(c);
    const templates = await A.call("template_list", {});
    const solo = templates.find((t) => t.name === "Solo builder");
    c.check("template_list names templates with rosters", templates.length >= 2 && !!solo && solo.agents.length > 0, JSON.stringify(templates.map((t) => t.name)));
    const p = await A.call("project_create", { name: c.uniq("st"), repoPath: c.makeRepo() });
    c.eq("an unknown project", (await A.call("template_apply", { projectId: UNKNOWN, templateName: "Solo builder" })).error, "project not found");
    c.check("an unknown template", /unknown workflow template/.test((await A.call("template_apply", { projectId: p.id, templateName: "nope" })).error ?? ""));
    c.eq("nothing was written", await agentNames(c, p.id), []);
    await A.call("template_apply", { projectId: p.id, templateName: "Solo builder" });
    const expected = solo.agents.map((a) => a.name).sort();
    c.eq("applying it creates exactly the roster", await agentNames(c, p.id), expected);
    c.check("and seeds starter cards", (await c.api.get(`/api/projects/${p.id}/tasks`)).json.length > 0);
    c.check("applying again is refused: every agent exists", /already exist/.test((await A.call("template_apply", { projectId: p.id, templateName: "Solo builder" })).error ?? ""));
    const homeBefore = await agentNames(c, A.homeProjectId);
    c.check("the reserved home is refused", reserved.test((await A.call("template_apply", { projectId: A.homeProjectId, templateName: "Solo builder" })).error ?? ""));
    c.eq("and gained no agent", await agentNames(c, A.homeProjectId), homeBefore);

    c.eq("the setup session is live before end_me", (await c.sessionRow(A.sess.id)).processState, "live");
    c.eq("end_me stops the calling session", await A.call("end_me", {}), { stopped: true });
    await waitFor(async () => !(await c.sessionRow(A.sess.id)), { what: "ended setup session leaves the live list" });
    c.check("and it is gone from the live list", !(await c.sessionRow(A.sess.id)));
  }),

  own("setup-skill-tools", "skill_list and skill_write manage user skills behind the confirm gate and refuse bundled skill names", ["skill_list", "skill_write"], async (c) => {
    const A = await setup(c);
    const list = async () => (await A.call("skill_list", {})).skills;
    const body = (text) => `---\nname: judge-setup-skill\ndescription: a setup judge skill\n---\n${text}\n`;
    c.check("the store lists bundled skills as read-only", (await list()).some((s) => s.bundled === true && s.editable === false && s.name === "worker"));
    c.check("a write without confirm is refused", /requires confirm:true/.test((await A.call("skill_write", { name: "judge-setup-skill", content: body("one") })).error ?? ""));
    c.check("and wrote nothing", !(await list()).some((s) => s.name === "judge-setup-skill"));
    c.check("an invalid name is refused", /invalid skill name/.test((await A.call("skill_write", { name: "Bad Name", content: "x", confirm: true })).error ?? ""));
    c.check("a bundled skill name is refused", /bundled Loom skill/.test((await A.call("skill_write", { name: "worker", content: "x", confirm: true })).error ?? ""));
    const made = await A.call("skill_write", { name: "judge-setup-skill", content: body("one"), confirm: true });
    c.eq("a confirmed write creates a user skill", [made.ok, made.bundled], [true, false]);
    const entry = (await list()).find((s) => s.name === "judge-setup-skill");
    c.eq("it lists as editable with its content", [entry.editable, entry.content], [true, body("one")]);
    await A.call("skill_write", { name: "judge-setup-skill", content: body("two"), confirm: true });
    c.eq("a second confirmed write replaces the content", (await list()).find((s) => s.name === "judge-setup-skill").content, body("two"));
    c.check("the REST skills list has it", (await c.api.get("/api/skills")).json.some((s) => s.name === "judge-setup-skill"));
  }),

  own("surfaces-reserved-home-and-elevated-rig-asymmetry", "the Platform Lead and the Setup Assistant share writers but not guards: each surface's refusal of the reserved home, elevated rigs and forbidden spawns is asserted on its own", ["agent_create (both surfaces)", "project_archive (both surfaces)", "template_apply (both surfaces)", "profile_create (both surfaces)", "profile_update (both surfaces)", "profile_assign (both surfaces)", "session_spawn (both surfaces)", "skill_write (both surfaces)", "agent_update (setup)"], async (c) => {
    const L = await lead(c);
    const A = await setup(c);
    const home = L.homeProjectId;
    const user = await L.call("project_create", { name: c.uniq("as"), repoPath: c.makeRepo() });
    const userAgent = await L.call("agent_create", { projectId: user.id, name: "worker-agent" });

    const homeBefore = await agentNames(c, home);
    c.check("setup: agent_create into the reserved home is refused (name-hijack closed)", reserved.test((await A.call("agent_create", { projectId: home, name: "Imposter" })).error ?? ""));
    c.eq("setup: the home gained no agent", await agentNames(c, home), homeBefore);
    const imposter = await L.call("agent_create", { projectId: home, name: "Imposter" });
    c.eq("platform: the same call is allowed, the Lead administers the home", [imposter.projectId, (await agentNames(c, home)).includes("Imposter")], [home, true]);
    c.eq("platform: and it can delete what it made", (await L.call("agent_delete", { agentId: imposter.id })).deleted, true);

    c.check("setup: project_archive of the home is refused", reserved.test((await A.call("project_archive", { projectId: home })).error ?? ""));
    c.check("platform: project_archive of the home is refused too", reserved.test((await L.call("project_archive", { projectId: home })).error ?? ""));
    c.check("setup: template_apply onto the home is refused", reserved.test((await A.call("template_apply", { projectId: home, templateName: "Solo builder" })).error ?? ""));
    c.check("platform: template_apply onto the home is refused by the manager-profile rule", isRefusal(await L.call("template_apply", { projectId: home, templateName: "Solo builder" })));
    c.eq("neither refusal wrote an agent", await agentNames(c, home), homeBefore);

    const elevatedProfile = { name: c.uniq("elev"), role: "platform", description: "elevated rig" };
    const setupElevated = await A.call("profile_create", { profile: elevatedProfile });
    c.check("setup: profile_create with an elevated role is refused", isRefusal(setupElevated) && /elevated|only manager, worker/.test(setupElevated.error), JSON.stringify(setupElevated));
    const leadElevated = await L.call("profile_create", { profile: elevatedProfile });
    c.eq("platform: the same profile is created", [leadElevated.role, (await c.api.get(`/api/profiles/${leadElevated.id}`)).status], ["platform", 200]);
    const setupEdit = await A.call("profile_update", { profileId: leadElevated.id, patch: { description: "setup edit" } });
    c.check("setup: editing an elevated rig is refused", isRefusal(setupEdit), JSON.stringify(setupEdit));
    const demote = await A.call("profile_update", { profileId: leadElevated.id, patch: { role: null } });
    c.check("setup: clearing an elevated rig's role to null is refused too", isRefusal(demote), JSON.stringify(demote));
    c.eq("and the rig is still a platform rig", (await c.api.get(`/api/profiles/${leadElevated.id}`)).json.role, "platform");
    c.eq("platform: editing it is allowed",(await L.call("profile_update", { profileId: leadElevated.id, patch: { description: "lead edit" } })).description, "lead edit");
    c.eq("and only the Lead's edit landed", (await c.api.get(`/api/profiles/${leadElevated.id}`)).json.description, "lead edit");

    const setupAssign = await A.call("profile_assign", { agentId: userAgent.id, profileId: leadElevated.id });
    c.check("setup: binding an elevated rig is refused as elevated", /elevated/.test(setupAssign.error ?? ""), JSON.stringify(setupAssign));
    const leadAssign = await L.call("profile_assign", { agentId: userAgent.id, profileId: leadElevated.id });
    c.check("platform: binding it outside the reserved home is refused as confined", /reserved/.test(leadAssign.error ?? ""), JSON.stringify(leadAssign));
    c.eq("the agent kept no rig", (await L.call("agent_get", { agentId: userAgent.id })).profileId, null);
    const homeAgentId = (await c.api.get(`/api/projects/${home}/agents`)).json[0].id;
    const lockedAgent = await A.call("agent_update", { agentId: homeAgentId, name: "renamed-by-setup" });
    c.check("setup: even a bare rename of a standing home agent is refused", reserved.test(lockedAgent.error ?? ""), JSON.stringify(lockedAgent));

    for (const role of ["platform", "setup", "worker"]) {
      c.check(`setup: session_spawn refuses ${role}`, /refuses role/.test((await A.call("session_spawn", { projectId: user.id, agentId: userAgent.id, role })).error ?? ""));
      c.check(`platform: session_spawn refuses ${role}`, /refuses role/.test((await L.call("session_spawn", { projectId: user.id, agentId: userAgent.id, role })).error ?? ""));
    }
    c.eq("no refused spawn started a session", (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === userAgent.id).length, 0);
    for (const [who, S2] of [["setup", A], ["platform", L]]) {
      c.check(`${who}: skill_write of a bundled name is refused`, /bundled Loom skill/.test((await S2.call("skill_write", { name: "worker", content: "x", confirm: true })).error ?? ""));
    }
  }),
];
