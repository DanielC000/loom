// B1 strengthening: workflow templates (TS tests setup-templates-rest, workflow-templates).
import { S, own } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const tasksOf = async (c, id) => (await c.api.get(`/api/projects/${id}/board`)).json;
const cardTitles = (board) => (board.tasks ?? board.cards ?? Object.values(board.columnsTasks ?? {}).flat()).map((t) => t.title);

export default [
  own("setup-templates-bind-bundled-profiles-and-gate-collisions", "applied template agents are bound to the existing bundled profiles with their roles, a human apply is allowed a field-carrying profile collision but never an elevated role, and a refused apply writes nothing", ["POST /api/setup/templates/apply"], async (c) => {
    const profiles = (await c.api.get("/api/profiles")).json;
    const p = await c.project();
    const applied = await c.api.post("/api/setup/templates/apply", { projectId: p.id, templateName: "Solo builder" });
    c.status("apply", applied, 201);
    const agents = (await c.api.get(`/api/projects/${p.id}/agents`)).json;
    const bound = Object.fromEntries(agents.map((a) => [a.name, profiles.find((x) => x.id === a.profileId)]));
    c.check("every agent is bound to an existing profile, none minted", agents.every((a) => !!a.profileId) && Object.values(bound).every(Boolean), JSON.stringify(agents.map((a) => [a.name, a.profileId])));
    c.eq("the Orchestrator binds a manager profile and Dev a worker profile", [bound.Orchestrator?.role, bound.Dev?.role], ["manager", "worker"]);
    c.eq("the Code Reviewer binds the worker profile that cannot commit", [bound["Code Reviewer"]?.role, bound["Code Reviewer"]?.noCommit], ["worker", true]);
    c.eq("the Orchestrator profile is the bundled one by name", bound.Orchestrator?.name, "Orchestrator");
    c.eq("no profile was minted by the apply", (await c.api.get("/api/profiles")).json.length, profiles.length);

    const vw = await c.api.post("/api/profiles", { name: "Dev", role: "worker", description: "collision", vaultWrite: true });
    c.status("a later profile named Dev that carries vaultWrite", vw, 201);
    const q = await c.project();
    const human = await c.api.post("/api/setup/templates/apply", { projectId: q.id, templateName: "Solo builder" });
    c.status("a human apply skips the field check", human, 201);
    c.eq("and the Dev agent is bound to the colliding profile", (await c.api.get(`/api/projects/${q.id}/agents`)).json.find((a) => a.name === "Dev")?.profileId, vw.json.id);

    const el = await c.api.post("/api/profiles", { name: "Dev", role: "platform", description: "elevated collision" });
    c.status("a later profile named Dev with an elevated role", el, 201);
    const r = await c.project();
    const refused = await c.api.post("/api/setup/templates/apply", { projectId: r.id, templateName: "Solo builder" });
    c.status("a human apply never lifts the elevated-role check", refused, 400);
    c.check("the refusal carries a reason", typeof refused.json?.error === "string", refused.text.slice(0, 200));
    c.eq("and nothing was written", [(await c.api.get(`/api/projects/${r.id}/agents`)).json.length, cardTitles(await tasksOf(c, r.id)).length], [0, 0]);
  }),

  S("setup-templates-roster-board-seed-and-apply-effects", "the bundled presets have exactly their documented names, rosters and starter card, apply creates those agents and that card, and a refused apply writes nothing", ["GET /api/setup/templates", "POST /api/setup/templates/apply"], async (c) => {
    const tpls = (await c.api.get("/api/setup/templates")).json;
    const names = tpls.map((t) => t.name).sort();
    c.eq("exactly the two bundled presets", names, ["Software team (orchestrated)", "Solo builder"]);
    const solo = tpls.find((t) => t.name === "Solo builder");
    const team = tpls.find((t) => t.name === "Software team (orchestrated)");
    c.eq("Solo builder's roster", solo.agents.map((a) => `${a.name}:${a.profileName}`), ["Orchestrator:Orchestrator", "Dev:Dev", "Code Reviewer:Code Reviewer"]);
    c.eq("Solo builder seeds the orient card", [solo.boardSeed.count, solo.boardSeed.titles], [1, ["Get oriented in this project"]]);
    c.check("every preset carries a description and a roster with profile names", tpls.every((t) => t.description.length > 0 && t.agents.every((a) => a.name && a.profileName)), JSON.stringify(tpls).slice(0, 300));
    c.eq("the orchestrated preset's exact roster", team.agents.map((a) => `${a.name}:${a.profileName}`), ["Orchestrator:Orchestrator", "Dev:Dev", "Bugfix:Bugfix", "QA Tester:QA Tester", "Web Designer:Web Designer", "Code Reviewer:Code Reviewer"]);

    const p = await c.project();
    const bad = await c.api.post("/api/setup/templates/apply", { projectId: p.id, templateName: "no such template" });
    c.status("an unknown template", bad, 400);
    c.eq("a refused apply wrote no agents and no cards", [(await c.api.get(`/api/projects/${p.id}/agents`)).json.length, cardTitles(await tasksOf(c, p.id)).length], [0, 0]);
    c.status("an unknown project", await c.api.post("/api/setup/templates/apply", { projectId: UNKNOWN, templateName: "Solo builder" }), 404);

    const applied = await c.api.post("/api/setup/templates/apply", { projectId: p.id, templateName: "Solo builder" });
    c.status("apply Solo builder", applied, 201);
    c.eq("the response carries three created agents and one task", [applied.json.agents.length, applied.json.tasks.length], [3, 1]);
    c.eq("the project now has exactly the roster", (await c.api.get(`/api/projects/${p.id}/agents`)).json.map((a) => a.name).sort(), ["Code Reviewer", "Dev", "Orchestrator"]);
    c.eq("the starter card is on the board", cardTitles(await tasksOf(c, p.id)), ["Get oriented in this project"]);
    const board = await tasksOf(c, p.id);
    const landing = board.columns.find((x) => x.role === "defaultLanding").key;
    c.eq("and it sits on the board's default landing lane", (board.tasks ?? board.cards).map((t) => t.columnKey), [landing]);
  }),
];
