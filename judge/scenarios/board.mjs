// Task board: column layout contract and dependency resolution across REST and MCP.
import { S } from "../lib/runner.mjs";

export default [
  S("board-column-layout-contract", "PUT columns validates the layout, rejects a stale editor with 409 and the current layout, and applies a rename", ["PUT /api/projects/:id/columns", "board column layout"], async (c) => {
    const p = await c.project();
    const cols = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const keys = cols.map((x) => x.key);
    const bad = await c.api.put(`/api/projects/${p.id}/columns`, { columns: [...cols, { key: "qa", title: "QA", role: null }], baseKeys: keys });
    c.status("an unknown column shape is refused", bad, 400);
    c.check("the refusal names the invalid fields", /invalid column layout/.test(bad.json?.error ?? "") && /role/.test(bad.json.error), bad.text.slice(0, 200));
    const stale = await c.api.put(`/api/projects/${p.id}/columns`, { columns: cols, baseKeys: ["zzz"] });
    c.status("an editor based on a different key set", stale, 409);
    c.eq("409 carries a machine-readable code", stale.json?.code, "columns_drifted");
    c.check("and says nothing was saved", /nothing was saved/.test(stale.json?.error ?? ""), stale.text.slice(0, 200));
    c.eq("the refused writes changed nothing", (await c.api.get(`/api/projects/${p.id}/board`)).json.columns, cols);
    const renamed = cols.map((x) => (x.key === "review" ? { ...x, label: "Needs Review" } : x));
    const ok = await c.api.put(`/api/projects/${p.id}/columns`, { columns: renamed, baseKeys: keys });
    c.status("a rename with the right base keys", ok, 200);
    c.eq("the board now shows the new label and the same keys", (await c.api.get(`/api/projects/${p.id}/board`)).json.columns, renamed);
    c.status("an unknown project is a 404", await c.api.put("/api/projects/00000000-0000-4000-8000-000000000000/columns", { columns: cols, baseKeys: keys }), 404);
  }),

  S("task-blockers-resolve-when-done", "a blocker is reported unresolved until its card reaches the terminal column, identically over REST and MCP", ["tasks_get (relations)", "POST /api/tasks/:id", "task dependency resolution"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const m = c.mcp(sess);
    await m.init();
    const blocker = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "blocker" })).json;
    const dependent = (await m.call("tasks_create", { title: "dependent", blockedBy: [blocker.id] })).data;
    const viaMcp = async () => (await m.call("tasks_get", { id: dependent.id })).data.relations.blockedBy;
    const viaRest = async () => (await c.api.get(`/api/tasks/${dependent.id}`)).json.relations.blockedBy;
    for (const [label, read] of [["MCP", viaMcp], ["REST", viaRest]]) {
      const [rel] = await read();
      c.eq(`${label}: the blocker is listed and unresolved`, [rel.id, rel.title, rel.resolved], [blocker.id, "blocker", false]);
    }
    c.status("blocker moved to the terminal column", await c.api.post(`/api/tasks/${blocker.id}`, { columnKey: "done" }), 200);
    for (const [label, read] of [["MCP", viaMcp], ["REST", viaRest]]) {
      const [rel] = await read();
      c.eq(`${label}: now resolved, with its new column`, [rel.columnKey, rel.resolved], ["done", true]);
    }
    const cycle = await c.api.post(`/api/tasks/${blocker.id}`, { blockedBy: [dependent.id] });
    c.status("a dependency cycle is refused", cycle, 400);
    c.check("and the refusal names the cycle", /^blocks cycle \(/.test(cycle.json?.error ?? ""), cycle.text.slice(0, 200));
  }),
];
