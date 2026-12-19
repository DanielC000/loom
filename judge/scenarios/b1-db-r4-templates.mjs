// B1 DB round 4, workflow templates (TS test template-apply-skip-existing): an apply adds only the agents and starter cards a project lacks, and the setup home's re-seed never mints a name or slug twin.
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own, S } from "../lib/runner.mjs";

const agentsOf = async (c, pid) => (await c.api.get(`/api/projects/${pid}/agents`)).json;
const tasksOf = async (c, pid) => (await c.api.get(`/api/projects/${pid}/tasks`)).json;
const apply = (c, projectId, templateName) => c.api.post("/api/setup/templates/apply", { projectId, templateName });
const meta = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };

export default [
  S("db-template-apply-adds-only-the-agents-and-starter-cards-a-project-lacks", "applying the larger template onto a project that ran the smaller one adds only the missing agents after the highest position, reports each shared agent as skipped with whether its prompt or profile differs and never its text, leaves the existing agent untouched, dedupes the starter card by trimmed case-insensitive title in any column, matches agent names case-insensitively, brings back one deleted agent on a re-apply, and refuses a re-apply that adds nothing, a slug twin and a template that names an agent twice", ["POST /api/setup/templates/apply", "POST /api/agents/:id", "DELETE /api/agents/:id", "POST /api/projects/:id/agents", "POST /api/projects/:id/tasks"], async (c) => {
    const tpls = (await c.api.get("/api/setup/templates")).json;
    const solo = tpls.find((t) => t.name === "Solo builder");
    const team = tpls.find((t) => t.name === "Software team (orchestrated)");
    const soloNames = solo.agents.map((a) => a.name);
    const missing = team.agents.map((a) => a.name).filter((n) => !soloNames.includes(n));
    const profiles = (await c.api.get("/api/profiles")).json;

    const p = await c.project();
    const first = await apply(c, p.id, solo.name);
    c.status("the smaller template applies", first, 201);
    c.eq("it lands every agent with nothing skipped", [first.json.agents.map((a) => a.name), first.json.skipped], [soloNames, []]);
    const dev = first.json.agents.find((a) => a.name === "Dev");
    c.status("the owner edits the Dev prompt", await c.api.post(`/api/agents/${dev.id}`, { startupPrompt: "my own dev prompt" }), 200);
    const cardsBefore = (await tasksOf(c, p.id)).length;
    const r = await apply(c, p.id, team.name);
    c.status("the larger template applies onto it", r, 201);
    c.eq("only the missing agents are added, in template order", r.json.agents.map((a) => a.name), missing);
    c.eq("every shared agent is skipped and reported", r.json.skipped.map((s) => s.name).sort(), [...soloNames].sort());
    c.eq("each skip names the existing agent's id", r.json.skipped.every((s) => first.json.agents.find((a) => a.name === s.name)?.id === s.existingAgentId), true);
    c.eq("a skip's prompt differs only for the edited agent", r.json.skipped.map((s) => [s.name, s.promptDiffers]).sort(), soloNames.map((n) => [n, n === "Dev"]).sort());
    c.eq("no skip says its profile differs when the agents hold the template's own profiles", r.json.skipped.map((s) => s.profileDiffers), r.json.skipped.map(() => false));
    c.eq("a skip carries exactly its name, id and two flags and no prompt text", [r.json.skipped.every((s) => JSON.stringify(Object.keys(s).sort()) === JSON.stringify(["existingAgentId", "name", "profileDiffers", "promptDiffers"])), r.text.includes("my own dev prompt")], [true, false]);
    c.eq("the existing agent is never overwritten", (await agentsOf(c, p.id)).find((a) => a.id === dev.id).startupPrompt, "my own dev prompt");
    const roster = await agentsOf(c, p.id);
    c.eq("the roster is the union with no duplicate", [roster.length, new Set(roster.map((a) => a.name)).size], [soloNames.length + missing.length, soloNames.length + missing.length]);
    const sharedTitle = team.boardSeed.titles.find((t) => solo.boardSeed.titles.includes(t));
    c.check("the two templates share a starter card", !!sharedTitle, JSON.stringify([team.boardSeed, solo.boardSeed]));
    c.eq("the upgrade adds no second starter card and reports the shared one skipped against the existing card", [r.json.tasks.length, (await tasksOf(c, p.id)).length, r.json.skippedCards.map((s) => s.title), (await tasksOf(c, p.id)).find((t) => t.id === r.json.skippedCards[0]?.existingTaskId)?.title], [0, cardsBefore, [sharedTitle], sharedTitle]);
    const maxExisting = Math.max(...first.json.agents.map((a) => a.position));
    c.eq("the added agents take the positions after the highest existing one, in template order", r.json.agents.map((a) => a.position), r.json.agents.map((_, i) => maxExisting + 1 + i));
    c.eq("so no two agents share a position", new Set(roster.map((a) => a.position)).size, roster.length);

    const pr = await c.project();
    const prFirst = await apply(c, pr.id, solo.name);
    const reviewer = prFirst.json.agents.find((a) => a.name === "Code Reviewer");
    c.status("the owner deletes one template agent", await c.api.del(`/api/agents/${reviewer.id}`), 200);
    const cardsR = (await tasksOf(c, pr.id)).length;
    const rr = await apply(c, pr.id, solo.name);
    c.eq("a re-apply adds just that agent and skips the rest", [rr.json.agents.map((a) => a.name), rr.json.skipped.length], [["Code Reviewer"], solo.agents.length - 1]);
    c.eq("and seeds no second starter card", [rr.json.tasks.length, (await tasksOf(c, pr.id)).length, rr.json.skippedCards.length], [0, cardsR, solo.boardSeed.count]);

    const pt = await c.project();
    const moved = (await c.api.post(`/api/projects/${pt.id}/tasks`, { title: `  ${solo.boardSeed.titles[0].toUpperCase()}  `, columnKey: "done" })).json;
    c.eq("a card of the same title in another column, padded and upper-cased, is not seeded again", [(await apply(c, pt.id, solo.name)).json].map((j) => [j.tasks.length, j.skippedCards.map((s) => s.existingTaskId)])[0], [0, [moved.id]]);

    const pp = await c.project();
    const orch = (await c.api.post(`/api/projects/${pp.id}/agents`, { name: "Orchestrator" })).json;
    const devProfile = profiles.find((x) => x.name === "Dev");
    c.status("an existing Orchestrator is bound to the worker profile Dev", await c.api.post(`/api/agents/${orch.id}`, { profileId: devProfile.id }), 200);
    const rp = await apply(c, pp.id, solo.name);
    c.eq("it is skipped with its profile reported as different, the matching agents are added, and it keeps its profile", [rp.json.skipped.map((s) => [s.existingAgentId, s.profileDiffers]), rp.json.agents.length, (await agentsOf(c, pp.id)).find((a) => a.id === orch.id).profileId], [[[orch.id, true]], solo.agents.length - 1, devProfile.id]);

    const pl = await c.project();
    const lower = (await c.api.post(`/api/projects/${pl.id}/agents`, { name: "orchestrator" })).json;
    const r2 = await apply(c, pl.id, solo.name);
    c.eq("an existing agent whose name differs only in case is the same agent", [r2.json.skipped?.map((s) => s.existingAgentId), r2.json.agents?.length], [[lower.id], solo.agents.length - 1]);

    const pa = await c.project();
    await apply(c, pa.id, solo.name);
    const rosterA = (await agentsOf(c, pa.id)).length;
    const cardsA = (await tasksOf(c, pa.id)).length;
    const again = await apply(c, pa.id, solo.name);
    c.status("re-applying the same template", again, 400);
    c.eq("is refused naming every agent that already exists", [/already exists/.test(again.json.error), soloNames.every((n) => again.json.error.includes(`"${n}"`))], [true, true]);
    c.eq("and writes nothing", [(await agentsOf(c, pa.id)).length, (await tasksOf(c, pa.id)).length], [rosterA, cardsA]);

    const pq = await c.project();
    const twin = await c.api.post(`/api/projects/${pq.id}/agents`, { name: "qa-tester" });
    c.status("an agent named as the slug of QA Tester is created", twin, 201);
    const refused = await apply(c, pq.id, team.name);
    c.status("the larger template is refused for the slug twin", refused, 400);
    c.eq("naming the template agent", [/too close/.test(refused.json.error), /"QA Tester"/.test(refused.json.error)], [true, true]);
    c.eq("with nothing written", [(await agentsOf(c, pq.id)).length, (await tasksOf(c, pq.id)).length], [1, 0]);
  }),

  own("db-setup-home-reseed-never-mints-a-name-or-slug-twin-and-never-brings-back-platform", "after the owner deletes a seeded Workspace Auditor or Companion and an agent holding its bundled name, or its slug, exists in the setup home, the next boot seeds it again under a free numbered name and pins that agent, a further boot adds nothing and the other agent is untouched, with nothing in the way the bundled name comes back, the Platform agent's slug twins are refused while it exists, and a deleted Platform agent is never seeded again", ["GET /api/setup/home", "DELETE /api/agents/:id", "POST /api/projects/:id/agents"], async (c) => {
    const homeId = (await c.api.get("/api/setup/home")).json.agents[0].projectId;
    const agents = async () => agentsOf(c, homeId);
    const SEEDS = [{ label: "auditor", name: "Workspace Auditor", key: "setup.workspaceAuditorAgentId" }, { label: "companion", name: "Companion", key: "setup.companionAgentId" }];
    const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

    const platform = (await agents()).find((a) => a.name === "Platform");
    c.check("the setup home holds the Platform agent", !!platform, JSON.stringify((await agents()).map((a) => a.name)));
    for (const n of ["Platform!", "platform-", "PLATFORM"]) c.status(`a slug twin of Platform (${n}) is refused while the Platform agent exists`, await c.api.post(`/api/projects/${homeId}/agents`, { name: n }), 400);

    const gone = {};
    for (const s of SEEDS) {
      gone[s.label] = (await agents()).find((a) => a.name === s.name);
      c.status(`(${s.label}) the owner deletes the seeded agent`, await c.api.del(`/api/agents/${gone[s.label].id}`), 200);
    }
    const mine = { auditor: slugOf("Workspace Auditor"), companion: "Companion" };
    await downgradeAndBoot(c, (db) => {
      for (const s of SEEDS) db.prepare("INSERT INTO agents (id, project_id, name, startup_prompt, position) VALUES (?, ?, ?, 'mine', 70)").run(`user-${s.label}`, homeId, mine[s.label]);
    });
    const after = await agents();
    for (const s of SEEDS) {
      const seeded = after.find((a) => a.id === meta(c, s.key));
      c.eq(`(${s.label}) the re-seed lands under a free numbered name and is pinned, the old id is not reused`, [seeded?.name, seeded?.id !== gone[s.label].id], [`${s.name} 2`, true]);
      c.eq(`(${s.label}) the owner's agent is untouched`, after.find((a) => a.id === `user-${s.label}`)?.startupPrompt, "mine");
    }
    const slugs = after.map((a) => slugOf(a.name));
    c.eq("no two agents in the home share a slug", new Set(slugs).size, slugs.length);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot adds nothing and keeps both pins", [(await agents()).map((a) => a.id).sort(), SEEDS.map((s) => meta(c, s.key))], [after.map((a) => a.id).sort(), SEEDS.map((s) => after.find((a) => a.name === `${s.name} 2`).id)]);

    for (const s of SEEDS) {
      const seeded = (await agents()).find((a) => a.id === meta(c, s.key));
      c.status(`(${s.label}) the re-seeded agent and the owner's agent are deleted`, await c.api.del(`/api/agents/${seeded.id}`), 200);
      c.status(`(${s.label}) the owner's agent is deleted`, await c.api.del(`/api/agents/user-${s.label}`), 200);
    }
    await downgradeAndBoot(c, () => {});
    const back = await agents();
    c.eq("with nothing in the way each bundled name comes back and is pinned", SEEDS.map((s) => [back.filter((a) => a.name === s.name).length, back.find((a) => a.id === meta(c, s.key))?.name]), SEEDS.map((s) => [1, s.name]));

    c.status("the owner deletes the Platform agent", await c.api.del(`/api/agents/${platform.id}`), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("no boot seeds it again", (await agents()).some((a) => a.name === "Platform"), false);
  }),
];
