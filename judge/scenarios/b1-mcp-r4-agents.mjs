// B1 MCP round 4: agent lookups by id prefix and the manager agent tools (TS tests agent-get-append, agent-id-prefix).
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const ID_A = "feedface-0000-4000-8000-00000000000a";
const ID_B = "feedface-0000-4000-8000-00000000000b";

// Two agents of one project whose ids share an 8-character prefix: the judge cannot choose an id over REST, so it renames two stored agents while its daemon is down.
async function twinAgents(c, projectId) {
  const a = await c.agent(projectId, "Alpha");
  const b = await c.agent(projectId, "Bravo");
  await downgradeAndBoot(c, (db) => {
    db.exec("PRAGMA foreign_keys = OFF");
    c.check("(setup) the plant renamed exactly two stored agents", db.prepare("UPDATE agents SET id = ? WHERE id = ?").run(ID_A, a.id).changes + db.prepare("UPDATE agents SET id = ? WHERE id = ?").run(ID_B, b.id).changes === 2);
  });
  return { a: ID_A, b: ID_B };
}

export default [
  own("mcp-manager-agent-tools-resolve-an-id-prefix-like-the-reads-and-never-reach-another-project", "a manager's agent_get, agent_update and agent_assign_profile take the 8-character id prefix, name both candidates for an ambiguous prefix and change neither, answer agent not found for an unknown prefix, never resolve another project's agent by prefix and refuse its full id as outside the project; the Lead's agent_get, agent_update and profile_assign resolve the same way", ["agent_get", "agent_update", "agent_assign_profile", "profile_assign"], async (c) => {
    const p = await c.project(c.uniq("ap"));
    const q = await c.project(c.uniq("ap-other"));
    const solo = await c.agent(p.id, "Solo");
    c.status("(setup) the solo agent gets a prompt", await c.api.post(`/api/agents/${solo.id}`, { startupPrompt: "SOLO" }), 200);
    const foreign = await c.agent(q.id, "Foreign");
    const twins = await twinAgents(c, p.id);
    const prof = (await c.api.post("/api/profiles", { name: c.uniq("ap-prof") })).json;
    const mgr = await c.manager(p);
    const soloPrefix = solo.id.slice(0, 8);
    const call = async (tool, args) => (await mgr.orch.call(tool, args)).data;
    const nameOf = async (id) => (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === id)?.name;
    const profileOf = async (id) => (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === id)?.profileId ?? null;

    const gPrefix = await call("agent_get", { agentId: soloPrefix });
    c.check("(1) agent_get resolves an unambiguous 8-character prefix to the full record", gPrefix.id === solo.id && gPrefix.name === "Solo", JSON.stringify(gPrefix).slice(0, 300));
    const gExact = await call("agent_get", { agentId: solo.id });
    c.eq("(1) agent_get by exact id returns the full record including its startupPrompt", [gExact.id, gExact.startupPrompt], [solo.id, "SOLO"]);
    c.eq("(5) the prefix read carries the startupPrompt too", gPrefix.startupPrompt, "SOLO");
    const gAmb = await call("agent_get", { agentId: "feedface" });
    c.check("(2) agent_get on an ambiguous prefix says ambiguous and names both candidates", /ambiguous/.test(errOf(gAmb)) && errOf(gAmb).includes(twins.a) && errOf(gAmb).includes(twins.b), JSON.stringify(gAmb));
    c.eq("(2) an unknown prefix answers agent not found", (await call("agent_get", { agentId: "99999999" })).error, "agent not found");
    c.eq("(2) another project's agent is not found even by its exact full id", (await call("agent_get", { agentId: foreign.id })).error, "agent not found");

    const uPrefix = await call("agent_update", { agentId: soloPrefix, name: "Renamed via prefix" });
    c.check("(7) agent_update resolves the prefix", uPrefix.id === solo.id && uPrefix.name === "Renamed via prefix" && !errOf(uPrefix), JSON.stringify(uPrefix).slice(0, 300));
    const uExact = await call("agent_update", { agentId: solo.id, name: "Renamed via full id" });
    c.check("(7) agent_update by full id still works", uExact.id === solo.id && uExact.name === "Renamed via full id" && !errOf(uExact), JSON.stringify(uExact).slice(0, 300));
    const uAmb = await call("agent_update", { agentId: "feedface", name: "should not apply" });
    c.check("(7) agent_update on an ambiguous prefix names both candidates", /ambiguous/.test(errOf(uAmb)) && errOf(uAmb).includes(twins.a) && errOf(uAmb).includes(twins.b), JSON.stringify(uAmb));
    c.eq("(7) and neither candidate was renamed", [await nameOf(twins.a), await nameOf(twins.b)], ["Alpha", "Bravo"]);
    const uForeignExact = await call("agent_update", { agentId: foreign.id, name: "x" });
    c.check("(7) agent_update on another project's full id is refused as outside the project", errOf(uForeignExact).includes("outside your project"), JSON.stringify(uForeignExact));
    c.eq("(7) agent_update on another project's id prefix is agent not found, never a cross-project hit", (await call("agent_update", { agentId: foreign.id.slice(0, 8), name: "x" })).error, "agent not found");
    c.eq("(7) and the foreign agent keeps its name", (await c.api.get(`/api/projects/${q.id}/agents`)).json.find((a) => a.id === foreign.id).name, "Foreign");

    const apPrefix = await call("agent_assign_profile", { agentId: soloPrefix, profileId: prof.id });
    c.check("(7) agent_assign_profile resolves the prefix and assigns", apPrefix.id === solo.id && apPrefix.profileId === prof.id && !errOf(apPrefix), JSON.stringify(apPrefix).slice(0, 300));
    const apExact = await call("agent_assign_profile", { agentId: solo.id, profileId: null });
    c.check("(7) agent_assign_profile by full id clears the assignment", apExact.id === solo.id && apExact.profileId === null && !errOf(apExact), JSON.stringify(apExact).slice(0, 300));
    const apAmb = await call("agent_assign_profile", { agentId: "feedface", profileId: prof.id });
    c.check("(7) agent_assign_profile on an ambiguous prefix names both candidates", /ambiguous/.test(errOf(apAmb)) && errOf(apAmb).includes(twins.a) && errOf(apAmb).includes(twins.b), JSON.stringify(apAmb));
    c.eq("(7) and neither candidate got the profile", [await profileOf(twins.a), await profileOf(twins.b)], [null, null]);

    const L = await lead(c);
    const lPrefix = (await L.call("agent_get", { agentId: soloPrefix }));
    c.check("(5) the Lead's agent_get resolves the prefix to the full record", lPrefix.id === solo.id && lPrefix.startupPrompt === "SOLO", JSON.stringify(lPrefix).slice(0, 300));
    c.eq("(5) the Lead's agent_get by exact id", (await L.call("agent_get", { agentId: solo.id })).id, solo.id);
    const lAmb = await L.call("agent_get", { agentId: "feedface" });
    c.check("(5) the Lead's agent_get on an ambiguous prefix names both candidates", /ambiguous/.test(errOf(lAmb)) && errOf(lAmb).includes(twins.a) && errOf(lAmb).includes(twins.b), JSON.stringify(lAmb));
    c.eq("(5) the Lead's agent_get on an unknown prefix", (await L.call("agent_get", { agentId: "99999999" })).error, "agent not found");
    const luPrefix = await L.call("agent_update", { agentId: soloPrefix, name: "Lead renamed via prefix" });
    c.check("(6) the Lead's agent_update resolves the prefix", luPrefix.id === solo.id && luPrefix.name === "Lead renamed via prefix" && !errOf(luPrefix), JSON.stringify(luPrefix).slice(0, 300));
    const luExact = await L.call("agent_update", { agentId: solo.id, name: "Lead renamed via full id" });
    c.check("(6) the Lead's agent_update by full id still works", luExact.id === solo.id && luExact.name === "Lead renamed via full id", JSON.stringify(luExact).slice(0, 300));
    const luAmb = await L.call("agent_update", { agentId: "feedface", name: "should not apply" });
    c.check("(6) the Lead's agent_update on an ambiguous prefix names both candidates", /ambiguous/.test(errOf(luAmb)) && errOf(luAmb).includes(twins.a) && errOf(luAmb).includes(twins.b), JSON.stringify(luAmb));
    c.eq("(6) and neither candidate was renamed", [await nameOf(twins.a), await nameOf(twins.b)], ["Alpha", "Bravo"]);
    c.eq("(6) the Lead's agent_update on an unknown prefix", (await L.call("agent_update", { agentId: "99999999", name: "x" })).error, "agent not found");
    const paPrefix = await L.call("profile_assign", { agentId: soloPrefix, profileId: prof.id });
    c.check("(7) the Lead's profile_assign resolves the prefix", paPrefix.id === solo.id && paPrefix.profileId === prof.id && !errOf(paPrefix), JSON.stringify(paPrefix).slice(0, 300));
    const paExact = await L.call("profile_assign", { agentId: solo.id, profileId: prof.id });
    c.check("(7) the Lead's profile_assign by full id still works", paExact.id === solo.id && paExact.profileId === prof.id && !errOf(paExact), JSON.stringify(paExact).slice(0, 300));
    const paAmb = await L.call("profile_assign", { agentId: "feedface", profileId: prof.id });
    c.check("(7) the Lead's profile_assign on an ambiguous prefix names both candidates", /ambiguous/.test(errOf(paAmb)) && errOf(paAmb).includes(twins.a) && errOf(paAmb).includes(twins.b), JSON.stringify(paAmb));
    c.eq("(7) and neither candidate got the profile", [await profileOf(twins.a), await profileOf(twins.b)], [null, null]);
  }),

  own("mcp-worker-spawn-resolves-an-agent-by-id-prefix-exact-id-or-name-and-refuses-an-ambiguous-prefix", "worker_spawn takes an agent by an unambiguous 8-character id prefix, by exact id and by name, refuses an ambiguous prefix naming both candidates and spawns nothing, and answers an id-shaped miss with an id-based did-you-mean for a close typo and none for a far miss, never naming an agent", ["worker_spawn"], async (c) => {
    const p = await c.project(c.uniq("ws"));
    const solo = await c.agent(p.id, "Solo");
    const twins = await twinAgents(c, p.id);
    const mgr = await c.manager(p);
    const mk = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "judge body" })).json;
    const spawn = async (agentId, title) => { const t = await mk(title); return (await mgr.orch.call("worker_spawn", { agentId, taskId: t.id, kickoffPrompt: "judge kickoff" })).data; };
    const agentOf = async (id) => (await c.sessionRow(id))?.agentId;
    const stop = async (id) => mgr.orch.call("worker_stop", { workerSessionId: id });
    const live = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.role === "worker" && s.projectId === p.id).length;

    const wPrefix = await spawn(solo.id.slice(0, 8), "feat(judge): spawn by prefix");
    c.check("(1) a unique 8-character prefix spawns that agent as a worker", !!wPrefix.workerSessionId && (await agentOf(wPrefix.workerSessionId)) === solo.id && (await c.sessionRow(wPrefix.workerSessionId))?.role === "worker", JSON.stringify(wPrefix).slice(0, 300));
    await stop(wPrefix.workerSessionId);
    const wExact = await spawn(solo.id, "feat(judge): spawn by id");
    c.check("(4) an exact id still spawns", !!wExact.workerSessionId && (await agentOf(wExact.workerSessionId)) === solo.id, JSON.stringify(wExact).slice(0, 300));
    await stop(wExact.workerSessionId);
    const wName = await spawn("Alpha", "feat(judge): spawn by name");
    c.check("(4) a name still spawns", !!wName.workerSessionId && (await agentOf(wName.workerSessionId)) === twins.a, JSON.stringify(wName).slice(0, 300));
    await stop(wName.workerSessionId);

    await waitFor(async () => (await live()) === 0, { what: "the stopped workers leave the session list", timeoutMs: 30000 });
    const before = await live();
    const amb = await spawn("feedface", "feat(judge): spawn ambiguous");
    c.check("(2) an ambiguous prefix is refused as ambiguous", /ambiguous id-prefix/.test(errOf(amb)), JSON.stringify(amb));
    c.check("(2) the refusal names both candidate ids", errOf(amb).includes(twins.a) && errOf(amb).includes(twins.b), errOf(amb));
    c.eq("(2) and no worker was started", await live(), before);
    const typo = await spawn(`${solo.id.slice(0, 7)}${solo.id[7] === "0" ? "1" : "0"}`, "feat(judge): spawn typo");
    c.check("(3) a close id-shaped typo is refused as not resolving, with an id-based did-you-mean naming the real prefix", /does not resolve to an existing agent/.test(errOf(typo)) && /did you mean/.test(errOf(typo)) && errOf(typo).includes(solo.id.slice(0, 8)), JSON.stringify(typo));
    c.check("(3) the hint never names an agent", !/Solo|Alpha|Bravo/.test(errOf(typo)), errOf(typo));
    const far = await spawn("99999999", "feat(judge): spawn far");
    c.check("(3) a far id-shaped miss is refused as not resolving", /does not resolve to an existing agent/.test(errOf(far)), JSON.stringify(far));
    c.check("(3) with no did-you-mean and no agent name", !errOf(far).includes("did you mean") && !/Solo|Alpha|Bravo/.test(errOf(far)), errOf(far));
  }),

  S("mcp-manager-agent-update-appends-replaces-one-clause-or-rewrites-and-agent-reads-carry-resolved-flags", "a manager's agent_update appends to a prompt with a blank line (bare onto an empty one) or replaces it whole, refuses two prompt modes in one call and an empty, absent or repeated replace target without writing, applies a single replace byte for byte, and agent_get and agent_list carry browserTesting, documentConversion, restrictedTools and the harness resolved from the bound profile (false and null for no profile)", ["agent_update", "agent_get", "agent_list"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args) => (await mgr.orch.call(tool, args)).data;
    const solo = await c.agent(mgr.p.id, "Solo");
    const empty = await c.agent(mgr.p.id, "Empty");
    const brief = await c.agent(mgr.p.id, "Brief");
    const base = await call("agent_update", { agentId: solo.id, startupPrompt: "BASE PROMPT" });
    c.eq("(setup) the prompt is set", base.startupPrompt, "BASE PROMPT");
    const appended = await call("agent_update", { agentId: solo.id, appendToStartupPrompt: "MORE CONTEXT" });
    c.eq("(3) append joins onto the prompt with a blank line", appended.startupPrompt, "BASE PROMPT\n\nMORE CONTEXT");
    c.eq("(3) and changes nothing else", appended.name, "Solo");
    c.eq("(3) a second append joins onto the already appended prompt", (await call("agent_update", { agentId: solo.id, appendToStartupPrompt: "AND MORE" })).startupPrompt, "BASE PROMPT\n\nMORE CONTEXT\n\nAND MORE");
    const toEmpty = await call("agent_update", { agentId: empty.id, appendToStartupPrompt: "FIRST CONTENT" });
    c.eq("(3) appending to an empty prompt appends bare, with no leading blank line", toEmpty.startupPrompt, "FIRST CONTENT");
    c.eq("(4) a plain startupPrompt still replaces the whole prompt", (await call("agent_update", { agentId: solo.id, startupPrompt: "REPLACED WHOLESALE" })).startupPrompt, "REPLACED WHOLESALE");
    const storedOf = async (id) => (await c.api.get(`/api/projects/${mgr.p.id}/agents`)).json.find((a) => a.id === id).startupPrompt;
    const both = await call("agent_update", { agentId: solo.id, startupPrompt: "X", appendToStartupPrompt: "Y" });
    c.check("(5) startupPrompt and appendToStartupPrompt together are refused as at most one", /at most ONE/.test(errOf(both)), JSON.stringify(both));
    c.eq("(5) and nothing was written", await storedOf(solo.id), "REPLACED WHOLESALE");

    const before = "ALPHA LINE\nBETA CLAUSE TO EDIT\nGAMMA LINE\nDELTA LINE";
    await call("agent_update", { agentId: brief.id, startupPrompt: before });
    const noWrite = async (label, args, pattern) => {
      const r = await call("agent_update", { agentId: brief.id, ...args });
      c.check(`(8-red) ${label}: refused`, pattern.every((p) => errOf(r).includes(p)), JSON.stringify(r));
      c.eq(`(8-red) ${label}: nothing was written`, await storedOf(brief.id), before);
    };
    await noWrite("a target that occurs 0 times", { replaceInStartupPrompt: { old: "NOT PRESENT ANYWHERE", new: "X" } }, ["not found", "0 occurrences"]);
    await noWrite("a target that occurs 3 times", { replaceInStartupPrompt: { old: "LINE", new: "X" } }, ["not unique", "more than once"]);
    await noWrite("an empty target", { replaceInStartupPrompt: { old: "", new: "X" } }, ["must not be empty"]);
    await noWrite("a replace combined with startupPrompt", { startupPrompt: "WHOLESALE", replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "X" } }, ["at most ONE"]);
    await noWrite("a replace combined with appendToStartupPrompt", { appendToStartupPrompt: "MORE", replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "X" } }, ["at most ONE"]);
    const applied = await call("agent_update", { agentId: brief.id, replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "BETA CLAUSE HAS BEEN EDITED" } });
    const after = "ALPHA LINE\nBETA CLAUSE HAS BEEN EDITED\nGAMMA LINE\nDELTA LINE";
    c.eq("(8-green) a single-occurrence replace returns the prompt with only that clause swapped, byte for byte", [errOf(applied), applied.startupPrompt], ["", after]);
    c.eq("(8-green) and the stored prompt is the same", await storedOf(brief.id), after);

    const mkProfile = async (body) => { const r = await c.api.post("/api/profiles", { name: c.uniq("flags"), ...body }); if (r.status !== 201) throw new Error(`profile ${r.status} ${r.text}`); return r.json; };
    const browserProfile = await mkProfile({ browserTesting: true });
    const codexProfile = await mkProfile({ harness: "codex" });
    const plainProfile = await mkProfile({});
    const browserAgent = await c.agent(mgr.p.id, "Browser");
    const codexAgent = await c.agent(mgr.p.id, "Codex");
    const plainAgent = await c.agent(mgr.p.id, "Plain");
    for (const [a, p] of [[browserAgent, browserProfile], [codexAgent, codexProfile], [plainAgent, plainProfile]]) c.status(`(setup) the ${a.name} agent binds its profile over REST`, await c.api.post(`/api/agents/${a.id}`, { profileId: p.id }), 200);
    const flagsOf = (r) => [r?.browserTesting, r?.documentConversion, r?.restrictedTools];
    const gBrowser = await call("agent_get", { agentId: browserAgent.id });
    c.eq("(6) agent_get on a browser-profile agent resolves browserTesting true and the other flags false", flagsOf(gBrowser), [true, false, false]);
    const gProfileless = await call("agent_get", { agentId: solo.id });
    c.eq("(6) agent_get on an agent with no profile backstops all three flags to false", flagsOf(gProfileless), [false, false, false]);
    const list = await call("agent_list", {});
    c.eq("(6) agent_list on the browser-profile agent resolves the same flags", flagsOf(list.find((a) => a.id === browserAgent.id)), [true, false, false]);
    c.eq("(6) agent_list on an agent with no profile backstops all three flags to false", flagsOf(list.find((a) => a.id === solo.id)), [false, false, false]);
    c.eq("(6b) agent_get on a profile bound to codex resolves codex", gBrowser && (await call("agent_get", { agentId: codexAgent.id })).harness, "codex");
    c.eq("(6b) agent_get on an agent with no profile resolves harness null, never claude", gProfileless.harness, null);
    c.eq("(6b) agent_get on an agent whose profile never sets a harness resolves null too", (await call("agent_get", { agentId: plainAgent.id })).harness, null);
    c.eq("(6b) agent_get on the browser profile agent resolves null", gBrowser.harness, null);
    c.eq("(6b) agent_list on the codex-bound agent resolves codex", list.find((a) => a.id === codexAgent.id)?.harness, "codex");
    c.eq("(6b) agent_list on an agent with no profile resolves null", list.find((a) => a.id === solo.id)?.harness, null);
    c.eq("(6b) agent_list on an agent whose profile never sets a harness resolves null", list.find((a) => a.id === plainAgent.id)?.harness, null);
  }),

  own("mcp-agent-get-spills-an-oversized-prompt-to-the-callers-scratch-dir-on-the-manager-lead-and-setup-surfaces", "agent_get on the manager, Lead and Setup Assistant surfaces keeps every other field inline and replaces an over-budget startupPrompt with a file pointer, a character count and a note, the file being the exact prompt under the caller's own scratch directory and the same path on a repeat pull, while a short prompt stays inline with no pointer fields", ["agent_get"], async (c) => {
    const line = "y".repeat(200);
    const big = (tag) => Array.from({ length: 275 }, (_, i) => `${line}-${tag}${i}`).join("\n");
    const mgr = await c.manager();
    const L = await lead(c);
    const A = await setup(c);
    const mk = async (projectId, name, prompt) => {
      const a = await c.agent(projectId, name);
      const r = await c.api.post(`/api/agents/${a.id}`, { startupPrompt: prompt });
      if (r.status !== 200) throw new Error(`agent prompt ${r.status} ${r.text}`);
      return a;
    };
    const scratch = (sess) => path.join(c.daemon.loomHome, "tmp", "scratch", sess.id);
    const surfaces = [
      ["1", "manager", async (a) => (await mgr.orch.call("agent_get", { agentId: a })).data, mgr.sess, mgr.p.id],
      ["2", "Lead", (a) => L.call("agent_get", { agentId: a }), L.sess, L.homeProjectId],
      ["3", "Setup Assistant", (a) => A.call("agent_get", { agentId: a }), A.sess, A.homeProjectId],
    ];
    for (const [n, who, get, sess, projectId] of surfaces) {
      const text = big(who.replace(/\W/g, ""));
      const bigAgent = await mk(projectId, `Big ${n}`, text);
      const smallAgent = await mk(projectId, `Small ${n}`, "just a short brief");
      const g = await get(bigAgent.id);
      c.check(`(${n}A) ${who}: the oversized read keeps id and name inline`, g.id === bigAgent.id && g.name === `Big ${n}` && g.position === (await c.api.get(`/api/projects/${projectId}/agents`)).json.find((a) => a.id === bigAgent.id)?.position,JSON.stringify(Object.keys(g)));
      c.check(`(${n}A) ${who}: startupPrompt is replaced by a file pointer, a character count and a note`, g.startupPrompt === undefined && typeof g.startupPromptFile === "string" && typeof g.startupPromptChars === "number" && typeof g.note === "string", JSON.stringify(Object.keys(g)));
      c.check(`(${n}A) ${who}: the character count is past the inline budget of 48000`, g.startupPromptChars > 48000, String(g.startupPromptChars));
      c.check(`(${n}A) ${who}: the file lies under the caller's own scratch directory`, typeof g.startupPromptFile === "string" && path.resolve(g.startupPromptFile).startsWith(path.resolve(scratch(sess)) + path.sep), `${g.startupPromptFile} vs ${scratch(sess)}`);
      const spilled = fs.readFileSync(g.startupPromptFile, "utf8");
      c.check(`(${n}A) ${who}: the file is the exact prompt`, spilled === text, `${spilled.length} vs ${text.length}`);
      c.eq(`(${n}A) ${who}: the count is the file's own length`, g.startupPromptChars, spilled.length);
      const s = await get(smallAgent.id);
      c.check(`(${n}B) ${who}: a short prompt stays inline with no pointer fields`, s.startupPrompt === "just a short brief" && s.startupPromptFile === undefined && s.startupPromptChars === undefined && s.note === undefined, JSON.stringify(s).slice(0, 300));
      c.eq(`(${n}C) ${who}: a repeat pull answers the same file path`, (await get(bigAgent.id)).startupPromptFile, g.startupPromptFile);
      if (n === "3") c.check("(3A) Setup Assistant: no other agent field is widened by the spill", g.endpoint === false && g.ioSchema === null && g.profileId === null && g.projectId === projectId, JSON.stringify(g).slice(0, 300));
    }
  }),

  S("mcp-lead-and-setup-full-agent-and-session-lists-carry-exactly-the-documented-key-sets", "the Lead's and the Setup Assistant's list_all_agents and list_all_sessions with full:true answer rows with exactly the documented keys (a worker session row also names its project and agent), while the default rows stay summaries", ["list_all_agents", "list_all_sessions"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): full row worker" });
    await c.idle(w.id);
    const L = await lead(c);
    const A = await setup(c);
    const rowsOf = (d) => (Array.isArray(d) ? d : d.items ?? d.sessions ?? d.agents ?? d.rows ?? []);
    const AGENT_KEYS = ["capabilities", "connections", "endpoint", "id", "ioSchema", "name", "position", "profileId", "projectId", "startupPrompt"];
    const SESSION_KEYS = ["agentId", "agentName", "archivedAt", "branch", "browserTesting", "busy", "capabilities", "companionLeadMode", "connections", "contextExhaustedAt", "createdAt", "cwd", "documentConversion", "engineSessionId", "gen", "harness", "id", "lastActivity", "lastError", "model", "noCommit", "parentSessionId", "processState", "projectId", "projectName", "recycledFrom", "repoKey", "restrictedTools", "resumability", "reviewBaseSha", "role", "scheduledSpawn", "skills", "taskId", "title", "turnSeq", "vaultWrite", "worktreePath", "ctxInputTokens", "ctxTurns", "ctxUpdatedAt", "rateLimitedUntil", "rateLimitDeadline"].sort();
    for (const [who, op] of [["Lead", L], ["Setup Assistant", A]]) {
      const agents = rowsOf(await op.call("list_all_agents", { full: true })).find((a) => a.id === w.agent.id);
      c.eq(`${who}: a full agent row has exactly the documented keys`, Object.keys(agents ?? {}).sort(), AGENT_KEYS);
      const sessions = rowsOf(await op.call("list_all_sessions", { full: true })).find((s) => s.id === w.id);
      const expected = [...SESSION_KEYS, "rateLimitBailedAt", ...(who === "Lead" ? ["lastEngineOutputAt"] : [])].sort();
      c.eq(`${who}: a full worker session row has exactly the documented keys plus the two the unit fixture never carried`, Object.keys(sessions ?? {}).sort(), expected);
      c.check(`${who}: the full session row still names its project and its agent`, sessions?.projectName === mgr.p.name && sessions?.agentName === w.agent.name, JSON.stringify([sessions?.projectName, sessions?.agentName]));
      const summary = rowsOf(await op.call("list_all_sessions", { projectId: mgr.p.id })).find((s) => s.id === w.id);
      c.check(`${who}: the default session row stays a summary without the heavy fields but with its names`, !!summary && !("title" in summary) && !("cwd" in summary) && !("worktreePath" in summary) && summary.projectName === mgr.p.name && summary.agentName === w.agent.name, JSON.stringify(Object.keys(summary ?? {})));
      const aSummary = rowsOf(await op.call("list_all_agents", { projectId: mgr.p.id })).find((a) => a.id === w.agent.id);
      c.check(`${who}: the default agent row omits startupPrompt and ioSchema`, !!aSummary && !("startupPrompt" in aSummary) && !("ioSchema" in aSummary), JSON.stringify(Object.keys(aSummary ?? {})));
    }
  }),

  own("mcp-lead-list-all-agents-default-read-stops-at-100-rows-with-a-paging-envelope-so-an-unfiltered-lookup-can-miss-an-agent", "past 100 agents the Lead's unfiltered default list_all_agents answers the first 100 in an envelope with the true total and a next offset, the newest agent is not on that page but is reached by paging, and a project filter finds it directly", ["list_all_agents"], async (c) => {
    const p = await c.project();
    const made = [];
    for (let i = 0; i < 101; i += 20) made.push(...(await Promise.all(Array.from({ length: Math.min(20, 101 - i) }, (_, k) => c.agent(p.id, `cap-${i + k}`)))));
    const newest = made[made.length - 1];
    const L = await lead(c);
    const first = await L.call("list_all_agents", {});
    c.check("the unfiltered default read is an envelope, not a bare array", !Array.isArray(first) && Array.isArray(first.agents), JSON.stringify(first).slice(0, 200));
    c.eq("it returns exactly the first 100 rows and says where the next page starts", [first.agents.length, first.returned, first.offset, first.nextOffset], [100, 100, 0, 100]);
    c.check("its total counts every agent, the 101 made here and the seeded ones", first.total >= 101, String(first.total));
    c.check("the page is a summary: no startupPrompt or ioSchema", first.agents.every((a) => !("startupPrompt" in a) && !("ioSchema" in a)));
    c.check("a lookup in that first page misses an agent that exists (the shape the judge's own lookups must not rely on)", !first.agents.some((a) => a.id === newest.id));
    let page = first;
    const seen = [...first.agents];
    for (let guard = 0; page.nextOffset !== null && guard < 10; guard++) {
      page = await L.call("list_all_agents", { offset: page.nextOffset });
      seen.push(...page.agents);
    }
    c.eq("paging by nextOffset ends", page.nextOffset, null);
    c.eq("and the pages together cover the total exactly once", [seen.length, new Set(seen.map((a) => a.id)).size], [first.total, first.total]);
    c.check("the newest agent is reached by paging", seen.some((a) => a.id === newest.id));
    const filtered = await L.call("list_all_agents", { projectId: p.id, limit: 200 });
    c.check("a project filter finds the newest agent in one read", (filtered.agents ?? filtered).some((a) => a.id === newest.id), JSON.stringify(filtered).slice(0, 200));
  }),
];
