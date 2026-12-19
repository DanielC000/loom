// B1 REST round 4, agent names: the create-side and rename-side identity checks (TS tests agent-create-name-checks and agent-rename-name-checks), driven over the human routes, the manager's agent_update and a reboot.
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const agentsOf = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/agents`)).json;
const create = (c, projectId, name) => c.api.post(`/api/projects/${projectId}/agents`, { name, startupPrompt: "p" });
const rename = (c, id, name) => c.api.post(`/api/agents/${id}`, { name });

export default [
  own("rest-agent-create-refuses-colliding-and-reserved-names-and-writes-nothing", "a human agent create trims the name and refuses an empty name, a case-insensitive duplicate, a slug twin and a reserved setup-home name with a 400 and no row, while the same name in another project and an ordinary setup-home name are fine", ["POST /api/projects/:id/agents", "GET /api/projects/:id/agents", "GET /api/setup/home"], async (c) => {
    const p = await c.project();
    const first = await create(c, p.id, "QA Tester");
    c.eq("(setup) the first agent is created", [first.status, first.json?.name], [201, "QA Tester"]);
    const before = (await agentsOf(c, p.id)).length;
    const good = await create(c, p.id, "  Architect  ");
    c.eq("(1) a create with padding succeeds with the trimmed name", [good.status, good.json?.name], [201, "Architect"]);
    c.eq("(1) the trimmed name reads back from the project's agent list", (await agentsOf(c, p.id)).some((a) => a.id === good.json?.id && a.name === "Architect"), true);
    const refusals = [];
    for (const [label, name, expected] of [
      ["whitespace-only", "   ", "name must not be empty"],
      ["duplicate name, other case", "qa TESTER", 'another agent in this project is already named "QA Tester"'],
      ["duplicate slug", "qa-tester", '"qa-tester" is too close to the agent "QA Tester": a worker spawned by name would read both as "qa-tester"'],
      ["duplicate of the one just created", "architect", 'another agent in this project is already named "Architect"'],
    ]) {
      const r = await create(c, p.id, name);
      refusals.push([label, r.status, typeof r.json?.error === "string" && r.json.error.includes(expected) ? "named" : `got ${JSON.stringify(r.json)?.slice(0, 160)}`]);
    }
    c.eq("(1) each refusal is a 400 naming its reason", refusals, [["whitespace-only", 400, "named"], ["duplicate name, other case", 400, "named"], ["duplicate slug", 400, "named"], ["duplicate of the one just created", 400, "named"]]);
    c.eq("(1) none of the refused creates wrote a row", (await agentsOf(c, p.id)).length, before + 1);
    const q = await c.project();
    c.eq("(1) the same name in ANOTHER project is allowed", (await create(c, q.id, "QA Tester")).status, 201);

    const home = (await c.api.get("/api/setup/home")).json;
    const homeId = home.project?.id ?? home.id;
    c.check("(2) setup: the setup home resolves", typeof homeId === "string", JSON.stringify(home).slice(0, 200));
    const homeBefore = (await agentsOf(c, homeId)).map((a) => a.name).sort();
    const reserved = [];
    for (const name of ["platform", "PLATFORM"]) {
      const r = await create(c, homeId, name);
      reserved.push([r.status, r.json?.error]);
    }
    c.eq("(2) a reserved built-in name is refused in the setup home in any case, saying why", reserved, [[400, '"platform" is reserved for a built-in agent of this project'], [400, '"PLATFORM" is reserved for a built-in agent of this project']]);
    c.eq("(2) nothing was written into the setup home", (await agentsOf(c, homeId)).map((a) => a.name).sort(), homeBefore);
    c.eq("(2) exactly one Companion agent exists", (await agentsOf(c, homeId)).filter((a) => a.name.toLowerCase() === "companion").length, 1);
    c.eq("(2) control: an ordinary name in the setup home still works", (await create(c, homeId, "Notetaker")).status, 201);
  }),

  own("rest-agent-create-and-rename-leave-a-legacy-same-slug-pair-usable", "a project that already holds two agents with the same slug can re-save each one by its own name, patch the prompt, and add a third distinct agent, while a NEW collision with the pair is still refused", ["POST /api/projects/:id/agents", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const a1 = (await create(c, p.id, "QA Tester")).json;
    const a2 = (await create(c, p.id, "Zed Twin")).json;
    await downgradeAndBoot(c, (db) => db.prepare("UPDATE agents SET name = ? WHERE id = ?").run("qa-tester", a2.id));
    const names = async () => Object.fromEntries((await agentsOf(c, p.id)).map((a) => [a.id, a.name]));
    c.eq("(setup) the planted pair shares one slug", await names(), { [a1.id]: "QA Tester", [a2.id]: "qa-tester" });
    for (const [id, name] of [[a1.id, "QA Tester"], [a2.id, "qa-tester"]]) {
      const resave = await rename(c, id, name);
      c.eq(`(2) re-saving ${name} by its own name passes`, [resave.status, resave.json?.name], [200, name]);
      const prompt = await c.api.post(`/api/agents/${id}`, { startupPrompt: `edited ${name}` });
      c.eq(`(2) a prompt-only patch of ${name} passes`, [prompt.status, prompt.json?.startupPrompt], [200, `edited ${name}`]);
    }
    c.eq("(2) a third DISTINCT name is created", (await create(c, p.id, "Reviewer")).status, 201);
    const fourth = await create(c, p.id, "QA-Tester!");
    c.eq("(2) a NEW collision with the legacy pair is still refused", [fourth.status, typeof fourth.json?.error], [400, "string"]);
    const after = await names();
    c.eq("(2) the pair is untouched", [after[a1.id], after[a2.id]], ["QA Tester", "qa-tester"]);
  }),

  own("rest-agent-rename-checks-names-and-keeps-built-in-agents-pinned", "a human agent rename trims, refuses empty, duplicate-name and duplicate-slug names with nothing written, allows an own-name re-save and a case-only change and a rename in another project, lets the seeded Companion be renamed without a second one seeding at the next boot, and refuses to rename or to take the name of the setup home's built-in Platform agent", ["POST /api/agents/:id", "GET /api/projects/:id/agents", "GET /api/setup/home"], async (c) => {
    const p = await c.project();
    const builder = (await create(c, p.id, "Builder")).json;
    const qa = (await create(c, p.id, "QA Tester")).json;
    const q = await c.project();
    const shipwright = (await create(c, q.id, "Shipwright")).json;
    const nameOf = async (projectId, id) => (await agentsOf(c, projectId)).find((a) => a.id === id)?.name;
    const ok = await rename(c, builder.id, "  Architect  ");
    c.eq("(2) a rename succeeds with the trimmed name", [ok.status, ok.json?.name, await nameOf(p.id, builder.id)], [200, "Architect", "Architect"]);
    const refusals = [];
    for (const [label, name, expected] of [
      ["empty", "", "name must not be empty"],
      ["whitespace-only", "   ", "name must not be empty"],
      ["duplicate name, other case", "qa tester", 'another agent in this project is already named "QA Tester"'],
      ["duplicate slug", "qa-tester", '"qa-tester" is too close to the agent "QA Tester"'],
    ]) {
      const r = await rename(c, builder.id, name);
      refusals.push([label, r.status, typeof r.json?.error === "string" && r.json.error.includes(expected), await nameOf(p.id, builder.id)]);
    }
    c.eq("(2) each refusal is a 400 naming its reason and writes nothing", refusals, [["empty", 400, true, "Architect"], ["whitespace-only", 400, true, "Architect"], ["duplicate name, other case", 400, true, "Architect"], ["duplicate slug", 400, true, "Architect"]]);
    const self = await rename(c, qa.id, "QA Tester");
    c.eq("(2) re-saving an agent's own unchanged name passes", [self.status, await nameOf(p.id, qa.id)], [200, "QA Tester"]);
    const caseOnly = await rename(c, qa.id, "QA tester");
    c.eq("(2) a case-only change of its own name passes", [caseOnly.status, await nameOf(p.id, qa.id)], [200, "QA tester"]);
    const cross = await rename(c, shipwright.id, "Architect");
    c.eq("(2) the same name in ANOTHER project is allowed", [cross.status, await nameOf(q.id, shipwright.id)], [200, "Architect"]);

    const homeId = (await c.api.get("/api/setup/home")).json.project?.id ?? (await c.api.get("/api/setup/home")).json.id;
    const homeAgents = await agentsOf(c, homeId);
    const companion = homeAgents.find((a) => a.name === "Companion");
    const platform = homeAgents.find((a) => a.name === "Platform");
    c.check("(2) setup: the setup home carries a Companion and a Platform agent", !!companion && !!platform, JSON.stringify(homeAgents.map((a) => a.name)));
    const buddy = await rename(c, companion.id, "My Buddy");
    c.eq("(2) the seeded Companion can be renamed", [buddy.status, await nameOf(homeId, companion.id)], [200, "My Buddy"]);
    const platRename = await rename(c, platform.id, "Not Platform");
    c.eq("(2) the built-in Platform agent cannot be renamed, saying why", [platRename.status, platRename.json?.error, await nameOf(homeId, platform.id)], [400, '"Platform" is a built-in agent that Loom finds by this exact name when it starts, so it can\'t be renamed (a renamed copy would be seeded again beside it)', "Platform"]);
    const ordinary = (await create(c, homeId, "Notetaker")).json;
    const take = await rename(c, ordinary.id, "platform");
    c.eq("(2) an ordinary setup-home agent cannot take the reserved name", [take.status, take.json?.error, await nameOf(homeId, ordinary.id)], [400, '"platform" is reserved for a built-in agent of this project', "Notetaker"]);

    await c.daemon.stop({ keep: true });
    await c.daemon.start();
    const after = (await agentsOf(c, homeId)).map((a) => a.name);
    c.eq("(2) after a reboot the renamed Companion is not seeded a second time", [after.filter((n) => n === "Companion").length, after.filter((n) => n === "My Buddy").length], [0, 1]);
  }),

  own("rest-manager-agent-update-applies-the-rename-checks-to-the-whole-patch", "a manager's agent_update refuses an empty name, a duplicate name and a duplicate slug with an agent_update-prefixed error and writes nothing of the patch, and a clean rename lands trimmed", ["agent_update", "GET /api/projects/:id/agents"], async (c) => {
    const mgr = await c.manager();
    const carto = (await c.agent(mgr.p.id, "Cartographer"));
    const lamp = (await c.agent(mgr.p.id, "Lamplighter"));
    const row = async (id) => (await agentsOf(c, mgr.p.id)).find((a) => a.id === id);
    const upd = async (args) => { const r = await mgr.orch.call("agent_update", { agentId: carto.id, ...args }); return { error: r.data?.error ?? (r.isError ? JSON.stringify(r.data) : null), data: r.data }; };
    const dup = await upd({ name: "LAMPLIGHTER" });
    c.check("(3a) a duplicate name is refused with the agent_update prefix naming the other agent", /^agent_update: .*already named "Lamplighter"/.test(dup.error ?? ""), JSON.stringify(dup).slice(0, 300));
    c.eq("(3a) nothing is written", (await row(carto.id)).name, "Cartographer");
    const slug = await upd({ name: "Lamplighter!", startupPrompt: "should not land" });
    c.check("(3a) a duplicate slug is refused with the agent_update prefix", /^agent_update: /.test(slug.error ?? ""), JSON.stringify(slug).slice(0, 300));
    const after = await row(carto.id);
    c.eq("(3a) the WHOLE patch is dropped, name and prompt", [after.name, after.startupPrompt !== "should not land"], ["Cartographer", true]);
    const empty = await upd({ name: "   " });
    c.check("(3a) a whitespace-only name is refused", /^agent_update: .*must not be empty/.test(empty.error ?? ""), JSON.stringify(empty).slice(0, 300));
    const ok = await upd({ name: "  Surveyor  " });
    c.eq("(3a) control: a clean rename through the same tool lands, trimmed", [ok.error, ok.data?.name, (await row(carto.id)).name], [null, "Surveyor", "Surveyor"]);
    c.eq("(3a) the other agent kept its name throughout", (await row(lamp.id)).name, "Lamplighter");
  }),
];
