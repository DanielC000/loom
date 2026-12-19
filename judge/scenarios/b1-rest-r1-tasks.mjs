// B1 REST round 1: human task writes and board layout over REST (TS tests task-human-version-guard, task-position-finite-guard, task-delete, kanban-columns-schema).
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { setup } from "../lib/surfaces.mjs";

const mkTask = async (c, p, body = {}) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title: c.uniq("task"), body: "body v1", ...body })).json;
const getTask = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const rawPost = (c, path, text) => fetch(`${c.daemon.base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${c.daemon.token}` }, body: text }).then(async (r) => ({ status: r.status, text: await r.text() }));

export default [
  S("rest-task-save-is-compare-and-swap-on-a-supplied-version-and-a-position-must-be-finite", "a human title/body save holding a stale baseVersion is a 409 conflict carrying the current card and changing nothing, a current one, an omitted one and a field-only move with a bogus one are accepted, and a non-finite or non-numeric position is a 400 that writes nothing from the same patch", ["POST /api/tasks/:id", "GET /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const t = await mkTask(c, p, { body: "original body (v1)" });
    c.eq("a fresh card is at version 1", t.version, 1);
    const first = await c.api.post(`/api/tasks/${t.id}`, { title: t.title, body: "a concurrent edit (v2)", baseVersion: 1 });
    c.eq("a save holding the current version succeeds and bumps it", [first.status, (await getTask(c, t.id)).version], [200, 2]);
    const stale = await c.api.post(`/api/tasks/${t.id}`, { title: "the stale rewrite", body: "the stale rewrite body", baseVersion: 1 });
    c.eq("a stale save is a 409 conflict", [stale.status, stale.json?.conflict], [409, true]);
    c.eq("it carries the current card, not the writer's guess", [stale.json?.current?.body, stale.json?.current?.version], ["a concurrent edit (v2)", 2]);
    const kept = await getTask(c, t.id);
    c.eq("neither its body nor its title was written", [kept.body, kept.title, kept.version], ["a concurrent edit (v2)", t.title, 2]);
    const blind = await c.api.post(`/api/tasks/${t.id}`, { title: t.title, body: "blind overwrite" });
    c.eq("a save with no baseVersion is not rejected and bumps the version", [blind.status, (await getTask(c, t.id)).body, (await getTask(c, t.id)).version], [200, "blind overwrite", 3]);
    const plainMove = await c.api.post(`/api/tasks/${t.id}`, { columnKey: "backlog" });
    c.eq("a field-only move with no baseVersion succeeds without advancing the version", [plainMove.status, (await getTask(c, t.id)).version], [200, 3]);
    const move = await c.api.post(`/api/tasks/${t.id}`, { columnKey: "backlog", position: 42, baseVersion: 999 });
    c.eq("a field-only move with a bogus baseVersion succeeds without advancing the version", [move.status, (await getTask(c, t.id)).version], [200, 3]);
    c.eq("a save for a card that does not exist is a 404", (await c.api.post("/api/tasks/does-not-exist", { title: "x", body: "y", baseVersion: 1 })).status, 404);

    const card = await mkTask(c, p, { title: c.uniq("position") });
    c.status("set a starting position", await c.api.post(`/api/tasks/${card.id}`, { position: 7 }), 200);
    const before = await getTask(c, card.id);
    const otherPriority = before.priority === "p0" ? "p3" : "p0";
    for (const raw of ['"abc"', '"5"', "null", "1e999", "-1e999", "true", "[1]", "{}"]) {
      const r = await rawPost(c, `/api/tasks/${card.id}`, `{"position":${raw},"priority":"${otherPriority}"}`);
      c.eq(`position ${raw} is a 400`, r.status, 400);
      const now = await getTask(c, card.id);
      c.eq(`position ${raw}: nothing was written, the same patch's priority too`, [now.position, now.priority], [7, before.priority]);
    }
    for (const v of [3.5, 0, -2, 1.5e12]) {
      const r = await c.api.post(`/api/tasks/${card.id}`, { position: v });
      c.eq(`a finite position ${v} lands`, [r.status, (await getTask(c, card.id)).position], [200, v]);
    }
    const agentSession = await c.session((await c.agent(p.id)).id);
    const tasksMcp = c.mcp(agentSession, "loom-tasks");
    await tasksMcp.init();
    const mcpBefore = await getTask(c, card.id);
    for (const [label, v] of [['"abc"', "abc"], ['"5"', "5"], ["null", null], ["true", true], ["[1]", [1]], ["{}", {}]]) {
      const r = await tasksMcp.call("tasks_update", { id: card.id, position: v, priority: otherPriority });
      c.check(`MCP position ${label} is refused`, r.isError === true || typeof r.data?.error === "string", JSON.stringify(r.data).slice(0, 200));
      const now = await getTask(c, card.id);
      c.eq(`MCP position ${label}: nothing was written, the same call's priority too`, [now.position, now.priority], [mcpBefore.position, mcpBefore.priority]);
    }
    for (const raw of ["1e999", "-1e999"]) {
      const r = await tasksMcp.call("tasks_update", {}, { rawArgs: `{"id":${JSON.stringify(card.id)},"position":${raw},"priority":"${otherPriority}"}` });
      c.check(`MCP position ${raw} (an infinity sent as raw JSON) is refused`, r.isError === true || typeof r.data?.error === "string", JSON.stringify(r.data).slice(0, 200));
      const now = await getTask(c, card.id);
      c.eq(`MCP position ${raw}: nothing was written, the same call's priority too`, [now.position, now.priority], [mcpBefore.position, mcpBefore.priority]);
    }
    for (const v of [3.5, 0, -2, 1.5e12]) {
      const r = await tasksMcp.call("tasks_update", { id: card.id, position: v + 1 });
      c.check(`MCP finite position ${v + 1} lands`, !r.isError && !r.data?.error && (await getTask(c, card.id)).position === v + 1, JSON.stringify(r.data).slice(0, 200));
    }
    const mix = await c.api.post(`/api/tasks/${card.id}`, { position: 42.25, priority: otherPriority });
    const mixed = await getTask(c, card.id);
    c.eq("a valid position and another field in one patch both land", [mix.status, mixed.position, mixed.priority], [200, 42.25, otherPriority]);
  }),

  S("rest-task-delete-refuses-a-card-with-a-live-worker", "DELETE /api/tasks/:id removes a card and is idempotent on an unknown id, refuses with 400 and removes nothing while a live worker is bound to the card, and deletes it once that worker has stopped", ["DELETE /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const plain = await mkTask(c, p);
    const del = await c.api.del(`/api/tasks/${plain.id}`);
    c.eq("a plain card is deleted", [del.status, del.json], [200, { ok: true }]);
    c.eq("and is gone", (await c.api.get(`/api/tasks/${plain.id}`)).status, 404);
    c.eq("deleting it again is still a 200", [(await c.api.del(`/api/tasks/${plain.id}`)).status, (await c.api.del(`/api/tasks/${plain.id}`)).json], [200, { ok: true }]);

    const mgr = await c.manager(p);
    const w = await c.worker(mgr);
    const blocked = await c.api.del(`/api/tasks/${w.task.id}`);
    c.eq("a card with a live worker bound is refused", [blocked.status, /stop the worker first/.test(blocked.json?.error ?? "")], [400, true]);
    c.eq("and survives", (await c.api.get(`/api/tasks/${w.task.id}`)).status, 200);
    c.status("the worker is stopped", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the worker no longer live", timeoutMs: 40000 });
    const after = await c.api.del(`/api/tasks/${w.task.id}`);
    c.eq("once it has stopped the card is deleted", [after.status, (await c.api.get(`/api/tasks/${w.task.id}`)).status], [200, 404]);
  }),

  S("rest-kanban-layout-needs-one-landing-and-one-terminal-column-and-unique-keys", "a config PATCH of kanbanColumns that is empty, repeats a key, lacks or doubles the default-landing or terminal role, is roleless, or repeats another role is a 400 that leaves the stored board alone, while a minimal two-column board and an omitted layout are accepted", ["PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    const cols = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.kanbanColumns;
    const L = (key, role) => ({ key, label: key.toUpperCase(), ...(role ? { role } : {}) });
    const minimal = [L("todo", "defaultLanding"), L("done", "terminal")];
    c.status("a minimal two-column board is accepted", await c.api.patch(`/api/projects/${p.id}/config`, { config: { kanbanColumns: minimal } }), 200);
    c.eq("and stored in order", (await cols()).map((x) => [x.key, x.role]), [["todo", "defaultLanding"], ["done", "terminal"]]);
    const bad = [
      ["an empty board", []], ["a repeated key", [L("todo", "defaultLanding"), L("todo", "terminal")]], ["no default-landing column", [L("todo"), L("done", "terminal")]],
      ["no terminal column", [L("todo", "defaultLanding"), L("done")]], ["no roles at all", [L("todo"), L("done")]],
      ["two default-landing columns", [L("a", "defaultLanding"), L("b", "defaultLanding"), L("c", "terminal")]], ["two terminal columns", [L("a", "defaultLanding"), L("b", "terminal"), L("c", "terminal")]],
      ["a repeated review role", [L("a", "defaultLanding"), L("b", "terminal"), L("r1", "review"), L("r2", "review")]],
    ];
    for (const [label, board] of bad) {
      const r = await c.api.patch(`/api/projects/${p.id}/config`, { config: { kanbanColumns: board } });
      c.check(`${label} is refused 400 naming the layout`, r.status === 400 && /invalid config/.test(r.json?.error ?? ""), `${r.status} ${r.text.slice(0, 200)}`);
      c.eq(`${label}: the stored board is unchanged`, (await cols()).map((x) => x.key), ["todo", "done"]);
    }
    c.status("a config PATCH that omits the layout is accepted", await c.api.patch(`/api/projects/${p.id}/config`, { config: { docLint: true } }), 200);
    c.eq("and leaves the board", (await cols()).map((x) => x.key), ["todo", "done"]);

    const S1 = await setup(c);
    const viaAgent = (board) => S1.call("project_configure", { projectId: p.id, config: { kanbanColumns: board } });
    const refused = (r) => r.isError === true || !!r.error || r.ok === false;
    for (const [label, board] of bad) {
      const r = await viaAgent(board);
      c.check(`the agent-facing validator refuses ${label} too (Setup's project_configure)`, refused(r), JSON.stringify(r).slice(0, 240));
    }
    c.eq("and none of those refusals changed the stored board", (await cols()).map((x) => x.key), ["todo", "done"]);
    const okAgent = await viaAgent(minimal);
    c.check("the agent-facing validator accepts the minimal board", !refused(okAgent), JSON.stringify(okAgent).slice(0, 240));
    const fresh = await c.project();
    const boardRes = (await c.api.get(`/api/projects/${fresh.id}/board`)).json;
    const freshBoard = boardRes.columns;
    c.check("the default board of a fresh project is role-annotated: one default-landing and one terminal column", Array.isArray(freshBoard) && freshBoard.filter((x) => x.role === "defaultLanding").length === 1 && freshBoard.filter((x) => x.role === "terminal").length === 1, JSON.stringify(Object.keys(boardRes)));
    c.status("and the default board is accepted when it is written back", await c.api.patch(`/api/projects/${fresh.id}/config`, { config: { kanbanColumns: freshBoard } }), 200);
    const defAgent = await S1.call("project_configure", { projectId: fresh.id, config: { kanbanColumns: freshBoard } });
    c.check("the agent-facing validator accepts the default board too", !refused(defAgent), JSON.stringify(defAgent).slice(0, 240));
    const omitAgent = await S1.call("project_configure", { projectId: fresh.id, config: { docLint: true } });
    c.check("and a Setup project_configure that omits the layout", !refused(omitAgent), JSON.stringify(omitAgent).slice(0, 240));
  }),
];
