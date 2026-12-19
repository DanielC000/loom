// B1 MCP round 7: the project-write tools of the two operator mounts refuse a smuggled repos array (TS test repo-entry-no-gate-by-design, Part B).
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const smuggled = (r) => r.isError === true && JSON.stringify(r.data).includes("Unrecognized param(s): repos.");

export default [
  own("mcp-operator-project-writes-refuse-a-smuggled-repos-array-and-apply-nothing", "neither the Lead's nor the Setup Assistant's project_create, project_init and project_update advertise a repos key, a call carrying a repos array with a per-entry noGateByDesign is refused naming repos, no project is created and a co-supplied rename of an existing project is not applied either, while the same call without repos still works", ["project_create", "project_init", "project_update"], async (c) => {
    const target = (await c.api.post("/api/projects", { name: c.uniq("repos-target"), repoPath: c.makeRepo() })).json;
    const read = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === target.id);
    const surfaces = [["the Platform Lead", await lead(c)], ["the Setup Assistant", await setup(c)]];
    for (const [who, op] of surfaces) {
      const tools = await op.mcp.listTools();
      for (const tool of ["project_create", "project_init", "project_update"]) {
        const props = tools.find((t) => t.name === tool)?.inputSchema?.properties;
        c.check(`${who}: ${tool} is listed and its schema has no repos`, !!props && !("repos" in props), JSON.stringify(props ? Object.keys(props) : null));
      }
      const smuggledRepos = [{ key: "sneaky", path: c.makeRepo(), noGateByDesign: true }];
      const count = async () => (await c.api.get("/api/projects")).json.length;
      const before = await count();
      const create = await op.raw("project_create", { name: c.uniq("smuggled"), repoPath: c.makeRepo(), repos: smuggledRepos });
      c.check(`${who}: project_create with repos is refused naming it`, smuggled(create), JSON.stringify(create.data).slice(0, 200));
      const init2 = await op.raw("project_init", { name: c.uniq("smuggled"), kind: "vault", repos: smuggledRepos });
      c.check(`${who}: project_init with repos is refused naming it`, smuggled(init2), JSON.stringify(init2.data).slice(0, 200));
      c.eq(`${who}: no project was created by the refused calls`, await count(), before);

      const was = await read();
      const upd = await op.raw("project_update", { projectId: target.id, name: c.uniq("smuggled-name"), repos: smuggledRepos });
      c.check(`${who}: project_update with repos is refused naming it`, smuggled(upd), JSON.stringify(upd.data).slice(0, 200));
      const after = await read();
      c.eq(`${who}: the whole call was refused, the registry and the name are unchanged`, [after.repos, after.name], [[], was.name]);

      const good = c.uniq("renamed");
      const ok = await op.raw("project_update", { projectId: target.id, name: good });
      c.check(`${who}: the same update without repos applies (the control)`, ok.isError !== true && (await read()).name === good, JSON.stringify(ok.data).slice(0, 200));
    }
  }),
];
