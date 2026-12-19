// B1 strengthening: column stale-save protocol and an explicit column layout overriding the default (TS tests column-stale-save, kanban-defaults).
import { S } from "../lib/runner.mjs";

const keysOf = (cols) => cols.map((x) => x.key);
const putCols = (c, pid, body) => c.api.put(`/api/projects/${pid}/columns`, body);
const board = async (c, pid) => (await c.api.get(`/api/projects/${pid}/board`)).json;
const echo = (cols) => cols.map((x) => ({ key: x.key, label: x.label, ...(x.role ? { role: x.role } : {}), ...(x.wipLimit !== undefined ? { wipLimit: x.wipLimit } : {}) }));

export default [
  S("board-columns-stale-save-protocol", "a stale column editor gets a 409 naming added and removed keys with the current layout and moves nothing, a clean save re-homes removed columns' cards, and baseKeys is validated", ["PUT /api/projects/:id/columns"], async (c) => {
    const p = await c.project();
    const base = echo((await board(c, p.id)).columns);
    const baseKeys = keysOf(base);
    const landing = base.find((x) => x.role === "defaultLanding").key;
    const mid = base.find((x) => !x.role && x.key !== landing)?.key ?? base.find((x) => x.role === "active").key;

    const withQa = [...base.slice(0, -1), { key: "qa", label: "QA" }, base[base.length - 1]];
    c.status("another editor adds a column", await putCols(c, p.id, { columns: withQa, baseKeys }), 200);
    const card = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "qa card", columnKey: "qa" })).json;
    c.eq("a card sits on the new column", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, "qa");
    const stored = JSON.stringify((await board(c, p.id)).columns);

    const drifted = await putCols(c, p.id, { columns: base, baseKeys });
    c.status("a stale save omitting the newer column", drifted, 409);
    c.eq("409 code", drifted.json?.code, "columns_drifted");
    c.eq("409 names added and removed keys", [drifted.json?.added, drifted.json?.removed], [["qa"], []]);
    c.eq("409 carries the CURRENT layout including the newer column", keysOf(drifted.json?.columns ?? []), keysOf(withQa));
    c.check("the error names the added column by label", /'QA'/.test(drifted.json?.error ?? ""), drifted.text.slice(0, 200));
    c.eq("the stored board is untouched", JSON.stringify((await board(c, p.id)).columns), stored);
    c.eq("no card moved", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, "qa");

    const retry = await putCols(c, p.id, { columns: withQa, baseKeys: drifted.json.columns.map((x) => x.key) });
    c.status("re-sending against the 409 body's key set", retry, 200);
    c.eq("the newer column survived", keysOf((await board(c, p.id)).columns), keysOf(withQa));

    const legacy = await putCols(c, p.id, { columns: base });
    c.status("no baseKeys is a legacy blind replace and is accepted", legacy, 200);
    c.eq("the newer column is removed and its card re-homed to the default landing lane", [keysOf((await board(c, p.id)).columns), (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey], [baseKeys, landing]);

    const q2 = await c.project();
    const cols2 = echo((await board(c, q2.id)).columns);
    const keys2 = keysOf(cols2);
    const midCard = (await c.api.post(`/api/projects/${q2.id}/tasks`, { title: "mid card", columnKey: mid })).json;
    const without = cols2.filter((x) => x.key !== mid);
    const removedOk = await putCols(c, q2.id, { columns: without, baseKeys: [...keys2].reverse() });
    c.status("a deliberate removal with baseKeys equal to the current set in any order", removedOk, 200);
    c.eq("its card is re-homed to the landing lane", (await c.api.get(`/api/tasks/${midCard.id}`)).json.columnKey, landing);
    const stale = await putCols(c, q2.id, { columns: cols2, baseKeys: keys2 });
    c.status("an editor still listing a removed column", stale, 409);
    c.eq("409 reports removed, not added", [stale.json?.removed, stale.json?.added], [[mid], []]);
    c.eq("the removed column was not silently re-created", keysOf((await board(c, q2.id)).columns), keysOf(without));

    const empty = await putCols(c, q2.id, { columns: echo((await board(c, q2.id)).columns), baseKeys: [] });
    c.status("explicit baseKeys:[] counts as present", empty, 409);
    c.eq("and reports every key as added", empty.json?.added?.length, keys2.length - 1);
    const codes = [];
    for (const bad of [{ baseKeys: "backlog" }, { baseKeys: [""] }, { baseKeys: [1] }, { baseKeys: null }]) {
      codes.push((await putCols(c, q2.id, { columns: without, ...bad })).status);
    }
    c.eq("malformed baseKeys shapes are all 400", codes, [400, 400, 400, 400]);
  }),

  S("board-explicit-columns-override-the-default", "a project's explicit column layout replaces the platform default and a fresh project still reads the default", ["PUT /api/projects/:id/columns", "GET /api/projects/:id/board"], async (c) => {
    const fresh = await c.project();
    const def = keysOf((await board(c, fresh.id)).columns);
    const p = await c.project();
    const cols = echo((await board(c, p.id)).columns);
    const landing = cols.find((x) => x.role === "defaultLanding");
    const terminal = cols.find((x) => x.role === "terminal");
    const custom = [landing, terminal];
    c.status("a two-lane layout is accepted", await putCols(c, p.id, { columns: custom, baseKeys: keysOf(cols) }), 200);
    c.eq("the board shows exactly the override", keysOf((await board(c, p.id)).columns), [landing.key, terminal.key]);
    c.check("it is no longer the default", def.length > 2, def.join());
    c.eq("another project still gets the default", keysOf((await board(c, fresh.id)).columns), def);
  }),
];
