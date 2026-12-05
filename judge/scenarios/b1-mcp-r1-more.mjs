// B1 MCP round 1: card relations and vault-path containment (TS tests task-relations, vault-path-repo-containment, commit-trailers-config).
import fs from "node:fs";
import path from "node:path";
import { S, own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const configOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;

export default [
  S("mcp-tasks-relations-parents-blocks-related-and-discovered-from", "tasks_update refuses a parent that is too deep, cyclic, self, in another project or that carries too tall a subtree, and rejects a whole patch with an unresolvable relation; blocks refuse 2- and 3-node cycles and self-blocks, resolve when the blocker is done and re-open when it moves back; related is symmetric and discoveredFrom lists its discoveries", ["tasks_update", "tasks_get"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const mcp = c.mcp(sess);
    await mcp.init();
    const call = async (tool, args = {}) => (await mcp.call(tool, args)).data;
    const mk = async (title) => call("tasks_create", { title: `feat(judge): ${title}` });
    const upd = (id, patch) => call("tasks_update", { id, ...patch });
    const rel = async (id) => (await call("tasks_get", { id })).relations;
    const board = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const terminal = board.find((x) => x.role === "terminal").key;
    const back = board.find((x) => x.role === "defaultLanding").key;

    const epic = await mk("epic");
    const child = await mk("child");
    const grand = await mk("grandchild");
    const great = await mk("great-grandchild");
    c.check("a child can be parented", !errOf(await upd(child.id, { parentId: epic.id })) && (await call("tasks_get", { id: child.id })).parentId === epic.id);
    c.check("a grandchild (two levels below the top card) is allowed", !errOf(await upd(grand.id, { parentId: child.id })));
    const tooDeep = await upd(great.id, { parentId: grand.id });
    c.check("a third level below the top card is refused as too deep", /too deep/.test(errOf(tooDeep)), JSON.stringify(tooDeep).slice(0, 300));
    c.check("the refusal says what would work", /parentId:null/.test(errOf(tooDeep)) && /instead/.test(errOf(tooDeep)), errOf(tooDeep));
    c.eq("and nothing was written", (await call("tasks_get", { id: great.id })).parentId ?? null, null);
    const cyc = await upd(epic.id, { parentId: grand.id });
    c.check("parenting an ancestor under its own descendant is refused as a cycle", /cycle/.test(errOf(cyc)), JSON.stringify(cyc).slice(0, 300));
    c.check("a card cannot be its own parent", /itself/.test(errOf(await upd(epic.id, { parentId: epic.id }))));
    const other = await c.project();
    const foreign = (await c.api.post(`/api/projects/${other.id}/tasks`, { title: "feat(judge): foreign parent" })).json;
    c.check("a parent in another project is refused, saying relations are same-project only", /same-project only/.test(errOf(await upd(great.id, { parentId: foreign.id }))));
    const lone = await mk("a lone top card");
    const holder = await mk("a depth one card");
    await upd(holder.id, { parentId: lone.id });
    c.check("moving a card that carries two levels of children under a depth-one card is refused (subtree height counts)", /too deep/.test(errOf(await upd(child.id, { parentId: holder.id }))));
    c.check("moving a leaf under a depth-one card is fine", !errOf(await upd(great.id, { parentId: holder.id })));
    c.check("parentId null makes it top-level again", !errOf(await upd(great.id, { parentId: null })) && ((await call("tasks_get", { id: great.id })).parentId ?? null) === null);
    const atomic = await upd(lone.id, { title: "feat(judge): renamed in a bad patch", blocks: ["00000000-0000-4000-8000-000000000000"] });
    c.check("an unresolvable relation id rejects the whole patch", /not found/.test(errOf(atomic)), JSON.stringify(atomic).slice(0, 300));
    c.eq("and the title in the same patch was not written", (await call("tasks_get", { id: lone.id })).title, "feat(judge): a lone top card");

    const doomed = await mk("parent to delete");
    const k1 = await mk("kid one");
    const k2 = await mk("kid two");
    await upd(k1.id, { parentId: doomed.id });
    await upd(k2.id, { parentId: doomed.id });
    c.status("deleting a parent that has children succeeds", await c.api.req("DELETE", `/api/tasks/${doomed.id}`), 200);
    c.eq("its children become top-level", [(await call("tasks_get", { id: k1.id })).parentId ?? null, (await call("tasks_get", { id: k2.id })).parentId ?? null], [null, null]);

    const a = await mk("blocker A");
    const b = await mk("blocked B");
    const d = await mk("blocked C");
    c.check("A blocks B", !errOf(await upd(a.id, { blocks: [b.id] })));
    c.check("B blocks C", !errOf(await upd(b.id, { blocks: [d.id] })));
    const cyc3 = await upd(d.id, { blocks: [a.id] });
    c.check("C blocks A would close a three-node cycle and is refused naming the path", /cycle/.test(errOf(cyc3)) && errOf(cyc3).includes(a.id.slice(0, 8)), JSON.stringify(cyc3).slice(0, 300));
    const cyc2 = await upd(a.id, { blockedBy: [b.id] });
    c.check("A blockedBy B (B is downstream of A) is refused as a cycle and the error suggests related", /cycle/.test(errOf(cyc2)) && /related/.test(errOf(cyc2)), JSON.stringify(cyc2).slice(0, 300));
    c.check("a self-block is refused", !!errOf(await upd(a.id, { blocks: [a.id] })));
    const bBlocked = (await rel(b.id)).blockedBy;
    c.check("B's blockedBy lists A as open", bBlocked.length === 1 && bBlocked[0].id === a.id && bBlocked[0].resolved === false, JSON.stringify(bBlocked));
    c.check("A's blocks lists B (the reverse side is computed)", (await rel(a.id)).blocks.some((e) => e.id === b.id));
    await upd(a.id, { columnKey: terminal });
    c.check("a blocker moved to done resolves the edge, kept as history", (await rel(b.id)).blockedBy.length === 1 && (await rel(b.id)).blockedBy[0].resolved === true);
    await upd(a.id, { columnKey: back });
    c.eq("moving the blocker back out of done re-opens it", (await rel(b.id)).blockedBy[0].resolved, false);

    const r1 = await mk("related one");
    const r2 = await mk("related two");
    c.check("related is accepted", !errOf(await upd(r1.id, { related: [r2.id] })));
    c.check("and symmetric: each side lists the other", (await rel(r1.id)).related.some((e) => e.id === r2.id) && (await rel(r2.id)).related.some((e) => e.id === r1.id));
    const origin = await mk("origin card");
    const found = await call("tasks_create", { title: "feat(judge): discovered card", discoveredFrom: origin.id });
    c.check("discoveredFrom on create is accepted", !errOf(found) && !!found.id, JSON.stringify(found).slice(0, 200));
    c.check("the finding lists its origin and the origin lists the finding as a discovery", (await rel(found.id)).discoveredFrom.some((e) => e.id === origin.id) && (await rel(origin.id)).discoveries.some((e) => e.id === found.id), JSON.stringify([await rel(found.id), await rel(origin.id)]).slice(0, 500));
    const viaCreate = await call("tasks_create", { title: "feat(judge): created with a relation", relatedTo: [origin.id] });
    c.check("relatedTo on create writes a relation and no prose", (await rel(viaCreate.id)).related.some((e) => e.id === origin.id) && !(await call("tasks_get", { id: viaCreate.id })).body?.includes(origin.id.slice(0, 8)), JSON.stringify(await rel(viaCreate.id)).slice(0, 300));
  }),

  own("mcp-vault-path-never-aliases-or-contains-a-code-repo", "REST project create and every surface that rebinds a vault path (a manager's, the Lead's, the Setup Assistant's and the REST patch) refuse a vault path equal to, inside or above the project's code repo and accept a distinct one, leaving the old path in place", ["project_update", "POST /api/projects"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const repo = c.makeRepo();
    const own1 = (name) => path.join(path.dirname(repo), `${path.basename(repo)}-${name}`);
    const refusalOf = (r) => (r.json?.error ?? r.text ?? "");

    const exact = await c.api.post("/api/projects", { name: c.uniq("vp"), repoPath: repo, vaultPath: repo });
    c.check("create with vaultPath equal to repoPath is refused as an alias", exact.status === 400 && /equals\/aliases the code repo at/.test(refusalOf(exact)), `${exact.status} ${refusalOf(exact).slice(0, 200)}`);
    const sub = await c.api.post("/api/projects", { name: c.uniq("vp"), repoPath: repo, vaultPath: path.join(repo, "docs") });
    c.check("create with a vault path inside the repo is refused", sub.status === 400 && /is inside the code repo at/.test(refusalOf(sub)), `${sub.status} ${refusalOf(sub).slice(0, 200)}`);
    const parent = await c.api.post("/api/projects", { name: c.uniq("vp"), repoPath: repo, vaultPath: path.dirname(repo) });
    c.check("create with the repo's parent as the vault path is refused", parent.status === 400 && /would contain the code repo at/.test(refusalOf(parent)), `${parent.status} ${refusalOf(parent).slice(0, 200)}`);
    const distinct = own1("vault");
    const made = await c.api.post("/api/projects", { name: c.uniq("vp"), repoPath: repo, vaultPath: distinct });
    c.check("a distinct vault path creates the project and is stored", made.status === 201 && made.json.vaultPath === distinct, `${made.status} ${refusalOf(made).slice(0, 200)}`);

    const p = made.json;
    const stillVault = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).vaultPath;
    const mgr = await c.manager(p);
    const via = {
      manager: (args) => mgr.orch.call("project_update", { projectId: p.id, ...args }).then((r) => r.data),
      lead: (args) => L.call("project_update", { projectId: p.id, ...args }),
      setup: (args) => S1.call("project_update", { projectId: p.id, ...args }),
    };
    for (const [name, upd] of Object.entries(via)) {
      const inside = await upd({ vaultPath: path.join(repo, "notes") });
      c.check(`${name} project_update to a folder inside the repo is refused`, /is inside the code repo at/.test(errOf(inside)), JSON.stringify(inside).slice(0, 300));
      c.eq(`${name}: the vault path is unchanged`, await stillVault(), distinct);
      const above = await upd({ vaultPath: path.dirname(repo) });
      c.check(`${name} project_update to the repo's parent is refused`, /would contain the code repo at/.test(errOf(above)), JSON.stringify(above).slice(0, 300));
      c.eq(`${name}: still unchanged`, await stillVault(), distinct);
    }
    const next = own1(`next-${Date.now().toString(36)}`);
    const ok = await via.manager({ vaultPath: next });
    c.check("a distinct path through the manager is accepted and stored", !errOf(ok) && ok.vaultPath === next && (await stillVault()) === next, JSON.stringify(ok).slice(0, 300));
    const rest = await c.api.patch(`/api/projects/${p.id}`, { vaultPath: path.join(repo, "docs") });
    c.check("the REST patch to a folder inside the repo is a 400 naming the containment", rest.status === 400 && /is inside the code repo at/.test(refusalOf(rest)), `${rest.status} ${refusalOf(rest).slice(0, 200)}`);
    c.eq("and the vault path is unchanged", await stillVault(), next);
    for (const d of [distinct, next]) fs.rmSync(d, { recursive: true, force: true });
  }),

  own("mcp-operators-refuse-the-human-only-commit-trailer-keys", "the Lead and the Setup Assistant refuse orchestration.commitTrailers and commitLogBody, the Lead cannot clear a stored value by unset, prefix unset or replace, and sibling keys stay writable and clearable with both values surviving", ["project_configure"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const p = await c.project();
    const keys = ["commitTrailers", "commitLogBody"];
    const before = JSON.stringify(await configOf(c, p));
    for (const key of keys) {
      const viaLead = await L.call("project_configure", { projectId: p.id, config: { orchestration: { [key]: "off" } } });
      c.check(`the Lead's set of ${key} is refused naming the key`, new RegExp(key).test(errOf(viaLead)), JSON.stringify(viaLead).slice(0, 300));
      const viaSetup = await S1.call("project_configure", { projectId: p.id, config: { orchestration: { [key]: "off" } } });
      c.check(`the Setup Assistant's set of ${key} is refused naming the key`, new RegExp(key).test(errOf(viaSetup)), JSON.stringify(viaSetup).slice(0, 300));
    }
    c.eq("no refused write changed the stored config", JSON.stringify(await configOf(c, p)), before);

    c.status("the human sets both keys off", await patchConfig(c, p, { config: { orchestration: { commitTrailers: "off", commitLogBody: "off" } } }), 200);
    const stored = JSON.stringify(await configOf(c, p));
    for (const key of keys) {
      c.check(`the Lead's unset of ${key} is refused`, new RegExp(key).test(errOf(await L.call("project_configure", { projectId: p.id, config: {}, unset: [`orchestration.${key}`] }))));
    }
    c.check("so is an unset of the orchestration prefix", /commit(Trailers|LogBody)/.test(errOf(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration"] }))));
    c.check("and a replace that would drop them", /commit(Trailers|LogBody)/.test(errOf(await L.call("project_configure", { projectId: p.id, config: { docLint: true }, replace: true }))));
    c.eq("none of the refused clears changed the stored config", JSON.stringify(await configOf(c, p)), stored);
    const sibling = await L.call("project_configure", { projectId: p.id, config: { orchestration: { maxConcurrentWorkers: 2 } } });
    c.check("a sibling nested key is still accepted and both values survive it", !errOf(sibling) && (await configOf(c, p)).orchestration.commitTrailers === "off" && (await configOf(c, p)).orchestration.commitLogBody === "off", JSON.stringify(sibling).slice(0, 300));
    const clearSibling = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration.maxConcurrentWorkers"] });
    c.check("and a sibling nested key is still clearable with both values surviving", !errOf(clearSibling) && (await configOf(c, p)).orchestration.maxConcurrentWorkers === undefined && (await configOf(c, p)).orchestration.commitTrailers === "off" && (await configOf(c, p)).orchestration.commitLogBody === "off", JSON.stringify(clearSibling).slice(0, 300));
    c.status("the human route accepts on and off", await patchConfig(c, p, { config: { orchestration: { commitTrailers: "on" } } }), 200);
    c.status("and refuses another value", await patchConfig(c, p, { config: { orchestration: { commitTrailers: "maybe" } } }), 400);
  }),

  own("mcp-connection-plain-http-opt-in-is-for-private-hosts-only", "a connection's plain-http opt-in defaults off, is accepted only for a private or loopback host form without a default port or a scheme, rejects a public literal or a non-boolean on create and on edit, and no agent tool surface can manage connections", ["POST /api/connections"], async (c) => {
    const body = (extra) => ({ name: c.uniq("plain"), secret: "s", authScheme: "bearer", ...extra });
    const create = (extra) => c.api.post("/api/connections", body(extra));
    const refused = (label, r) => c.check(`${label} is refused`, r.status === 400 && /host|allowPlainHttp|plain|port/i.test(String(r.json?.error ?? r.text)), `${r.status} ${String(r.text).slice(0, 200)}`);
    const plain = await create({ host: "plex.example.com" });
    c.check("by default the metadata carries no allowPlainHttp key", plain.status === 201 && !("allowPlainHttp" in plain.json), JSON.stringify(plain.json).slice(0, 300));
    const lan = await create({ host: "192.168.178.136:32400", allowPlainHttp: true });
    c.check("the opt-in with a private literal and a port is stored and reads back true", lan.status === 201 && lan.json.allowPlainHttp === true && lan.json.host === "192.168.178.136:32400", `${lan.status} ${JSON.stringify(lan.json).slice(0, 300)}`);
    refused("a public IP literal with the opt-in", await create({ host: "8.8.8.8:80", allowPlainHttp: true }));
    refused("a public IP literal with a port", await create({ host: "8.8.8.8:8080", allowPlainHttp: true }));
    refused("port 80, which a URL drops as the default", await create({ host: "192.168.1.5:80", allowPlainHttp: true }));
    const high = await create({ host: "192.168.1.5:8080", allowPlainHttp: true });
    c.check("port 8080 on the same host is accepted", high.status === 201, `${high.status} ${String(high.text).slice(0, 200)}`);
    refused("a scheme in the host even with the opt-in", await create({ host: "http://192.168.1.5:32400", allowPlainHttp: true }));
    const named = await create({ host: "plex.local:32400", allowPlainHttp: true });
    c.check("a .local hostname passes the save check (it is judged at request time)", named.status === 201, `${named.status} ${String(named.text).slice(0, 200)}`);
    const v6 = await create({ host: "[fd00::5]:8080", allowPlainHttp: true });
    c.check("a bracketed ULA v6 literal is accepted", v6.status === 201, `${v6.status} ${String(v6.text).slice(0, 200)}`);
    refused("a public v6 literal", await create({ host: "[2001:db8::5]:8080", allowPlainHttp: true }));
    refused("a non-boolean allowPlainHttp", await create({ host: "192.168.1.9:8080", allowPlainHttp: "yes" }));
    const pub = await create({ host: "8.8.8.8" });
    c.check("a public literal without the opt-in is an ordinary https host", pub.status === 201, `${pub.status} ${String(pub.text).slice(0, 200)}`);
    const flip = await c.api.patch(`/api/connections/${pub.json.id}`, { allowPlainHttp: true });
    c.check("flipping the opt-in on for an unchanged public host is refused", flip.status === 400 && /host|allowPlainHttp|plain/i.test(String(flip.json?.error ?? flip.text)), `${flip.status} ${String(flip.text).slice(0, 200)}`);
    c.eq("and the connection still has it off", (await c.api.get("/api/connections")).json.find((x) => x.id === pub.json.id)?.allowPlainHttp ?? false, false);
    const edit = await c.api.patch(`/api/connections/${lan.json.id}`, { allowPlainHttp: 1 });
    c.check("a non-boolean edit is refused", edit.status === 400 && /allowPlainHttp|boolean/i.test(String(edit.json?.error ?? edit.text)), `${edit.status} ${String(edit.text).slice(0, 200)}`);

    const L = await lead(c);
    const S1 = await setup(c);
    const mgr = await c.manager();
    const names = [...(await L.mcp.listTools()), ...(await S1.mcp.listTools()), ...(await mgr.orch.listTools())].map((t) => t.name);
    c.check("negative control: the sweep sees real tools", names.length > 100 && names.includes("project_configure"), String(names.length));
    c.eq("no tool on the Lead, Setup or manager surface manages connections or plain-http opt-ins", names.filter((n) => /connection|plain_?http/i.test(n)), []);
  }),
];
