// Checks for the board mutants the independent set left alive (i15, i17, i19, i20, i21, i22, i25): column-layout floors, tasks_list paging and the ready filter, the task row's keys, ambiguous task id prefixes.
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";
import { tasksSession } from "./b1-mcp-r1-tasks.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const echo = (cols) => cols.map((x) => ({ key: x.key, label: x.label, ...(x.role ? { role: x.role } : {}) }));
const ID_A = "feedface-0000-4000-8000-00000000000a";
const ID_B = "feedface-0000-4000-8000-00000000000b";

export default [
  S("board-columns-put-refuses-a-board-without-a-terminal-lane", "PUT columns with no terminal (done) lane is a 400 naming the one-terminal rule and leaves the stored board and its cards alone, while the same layout with the terminal role kept is accepted", ["PUT /api/projects/:id/columns"], async (c) => {
    const p = await c.project();
    const board = async () => (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const before = echo(await board());
    const terminal = before.find((x) => x.role === "terminal");
    const card = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): card", columnKey: terminal.key })).json;
    const noTerminal = before.map((x) => (x.role === "terminal" ? { key: x.key, label: x.label } : x));
    c.check("(setup) the layout under test has no terminal role and exactly one default landing", noTerminal.every((x) => x.role !== "terminal") && noTerminal.filter((x) => x.role === "defaultLanding").length === 1);
    const refused = await c.api.put(`/api/projects/${p.id}/columns`, { columns: noTerminal });
    c.status("a layout with no terminal lane is refused", refused, 400);
    c.eq("the error names the one-terminal rule", refused.json?.error, "the board must have exactly one terminal (done) column");
    c.eq("the stored board is unchanged", echo(await board()), before);
    c.eq("the card on the terminal lane stays", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, terminal.key);
    c.status("(control) the same layout with the terminal role kept is accepted", await c.api.put(`/api/projects/${p.id}/columns`, { columns: before }), 200);
  }),

  own("orch-board-column-delete-refuses-to-empty-the-board", "board_column_delete on a project's only lane is refused by the at-least-one-column floor, naming that rule, and leaves the lane and its card in place", ["board_column_delete"], async (c) => {
    const p = await c.project();
    const card = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): card on the only lane" })).json;
    await downgradeAndBoot(c, (db) => {
      c.eq("(setup) the plant rewrote exactly one project's board", db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ kanbanColumns: [{ key: "only", label: "Only" }] }), p.id).changes, 1);
      c.eq("(setup) and moved the card onto it", db.prepare("UPDATE tasks SET column_key = 'only' WHERE id = ?").run(card.id).changes, 1);
    });
    const lanes = async () => (await c.api.get(`/api/projects/${p.id}/board`)).json.columns.map((x) => x.key);
    c.eq("(setup) the board has exactly one lane", await lanes(), ["only"]);
    const mgr = await c.manager(p);
    const res = (await mgr.orch.call("board_column_delete", { key: "only" })).data;
    c.eq("the refusal names the at-least-one-column rule", res, { ok: false, error: "a board must keep at least one column" });
    c.eq("the lane is still there", await lanes(), ["only"]);
    c.eq("the card is still on it", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, "only");
    c.eq("(control) a missing lane is a different refusal", (await mgr.orch.call("board_column_delete", { key: "nope" })).data, { ok: false, error: "no such column 'nope'" });
  }),

  S("mcp-tasks-list-offset-skips-exactly-that-many-rows", "tasks_list offset 1 limit 2 over four cards returns exactly the second and third in board order with total 4 and nextOffset 3, and an offset alone skips only that many", ["tasks_list"], async (c) => {
    const { call, text, rows } = await tasksSession(c);
    const ids = [];
    for (const n of ["one", "two", "three", "four"]) ids.push((await call("tasks_create", { title: `feat(judge): card ${n}` })).id);
    c.eq("(control) the unpaged list is all four cards in creation order", (await rows({})).map((t) => t.id), ids);
    const page = JSON.parse(await text("tasks_list", { offset: 1, limit: 2 }));
    c.eq("offset 1 limit 2 returns exactly the second and third card", page.rows?.map((t) => t.id), [ids[1], ids[2]]);
    c.eq("the envelope counts the filtered total, the page, and where the next page starts", [page.total, page.returned, page.nextOffset], [4, 2, 3]);
    c.eq("one card remains after the page", page.total - page.nextOffset, 1);
    const tail = JSON.parse(await text("tasks_list", { offset: 3, limit: 2 }));
    c.eq("the last page is the fourth card alone and reports nothing more", [tail.rows?.map((t) => t.id), tail.nextOffset], [[ids[3]], null]);
    c.eq("an offset with no limit skips exactly that many", (await rows({ offset: 2 })).map((t) => t.id), [ids[2], ids[3]]);
  }),

  S("mcp-tasks-list-ready-excludes-held-and-blocked-cards", "tasks_list ready:true returns a work-ready card, drops a held one and one with an open blocker, and returns the blocked one once its blocker is done", ["tasks_list"], async (c) => {
    const { p, call, rows } = await tasksSession(c);
    const cols = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const workReady = cols.find((x) => x.role === "workReady").key;
    const terminal = cols.find((x) => x.role === "terminal").key;
    const free = await call("tasks_create", { title: "feat(judge): free card", columnKey: workReady });
    const held = await call("tasks_create", { title: "feat(judge): held card", columnKey: workReady });
    const blocker = await call("tasks_create", { title: "feat(judge): the blocker" });
    const blocked = await call("tasks_create", { title: "feat(judge): blocked card", columnKey: workReady, blockedBy: [blocker.id] });
    const hold = await call("tasks_update", { id: held.id, held: true });
    c.check("(setup) the card is held", hold.held === true && !errOf(hold), JSON.stringify(hold).slice(0, 200));
    c.eq("(setup) the blocked card carries exactly one open blocker", (await call("tasks_get", { id: blocked.id })).relations?.blockedBy?.map((b) => [b.id, b.resolved]), [[blocker.id, false]]);
    c.eq("(control) all three cards sit on the work-ready lane, so only the filter can drop them", (await rows({ columns: [workReady] })).map((t) => t.id).sort(), [free.id, held.id, blocked.id].sort());

    const ready = async () => (await rows({ ready: true })).map((t) => t.id);
    const first = await ready();
    c.check("the unheld, unblocked card is ready", first.includes(free.id), JSON.stringify(first));
    c.check("a held card is not ready", !first.includes(held.id), JSON.stringify(first));
    c.check("a card with exactly one open blocker is not ready", !first.includes(blocked.id), JSON.stringify(first));
    c.check("the blocker, off the work-ready lane, is not ready either", !first.includes(blocker.id), JSON.stringify(first));
    c.status("the blocker moves to the done lane", await c.api.post(`/api/tasks/${blocker.id}`, { columnKey: terminal }), 200);
    const second = await ready();
    c.check("once its blocker is done the blocked card is ready", second.includes(blocked.id), JSON.stringify(second));
    c.check("the held card is still not ready", !second.includes(held.id), JSON.stringify(second));
  }),

  S("mcp-tasks-list-and-get-rows-carry-merged-verification-at-merge", "a full tasks_list row and the tasks_get row of a card that has not landed both carry mergedVerificationAtMerge as null next to merged:null", ["tasks_list", "tasks_get"], async (c) => {
    const { call, rows } = await tasksSession(c);
    const card = await call("tasks_create", { title: "feat(judge): unlanded card", body: "BODY" });
    const row = (await rows({ includeBody: true })).find((t) => t.id === card.id);
    c.check("(control) the full list row is the card", row?.body === "BODY", JSON.stringify(row)?.slice(0, 300));
    c.check("the full list row has a mergedVerificationAtMerge key", row !== undefined && "mergedVerificationAtMerge" in row, JSON.stringify(Object.keys(row ?? {})));
    c.eq("it reads null for a card that has not landed, with merged null beside it", [row?.mergedVerificationAtMerge, row?.merged], [null, null]);
    const got = await call("tasks_get", { id: card.id });
    c.check("tasks_get carries the same key", "mergedVerificationAtMerge" in got && got.mergedVerificationAtMerge === null && got.merged === null, JSON.stringify(Object.keys(got)));
  }),

  own("mcp-tasks-get-refuses-an-ambiguous-id-prefix-naming-both-cards", "tasks_get on an 8-character prefix shared by two cards answers an ambiguity error naming both full ids and returns neither card, while a prefix of one card and a full id still resolve", ["tasks_get"], async (c) => {
    const p = await c.project();
    const twinA = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): twin a" })).json;
    const twinB = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): twin b" })).json;
    const solo = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): solo" })).json;
    await downgradeAndBoot(c, (db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      c.check("(setup) the plant renamed exactly two stored cards", db.prepare("UPDATE tasks SET id = ? WHERE id = ?").run(ID_A, twinA.id).changes + db.prepare("UPDATE tasks SET id = ? WHERE id = ?").run(ID_B, twinB.id).changes === 2);
    });
    const { call } = await tasksSession(c, p);
    const prefix = ID_A.slice(0, 8);
    const amb = await call("tasks_get", { id: prefix });
    c.eq("an ambiguous prefix is an error naming both ids", errOf(amb), `ambiguous task id-prefix '${prefix}' — it matches ${ID_A}, ${ID_B}; pass more characters or the full id`);
    c.check("and no card comes back", amb.id === undefined && amb.title === undefined, JSON.stringify(amb).slice(0, 200));
    c.eq("(control) a full id resolves its own card", (await call("tasks_get", { id: ID_B })).title, "feat(judge): twin b");
    c.eq("(control) an 8-character prefix of an unshared id resolves", (await call("tasks_get", { id: solo.id.slice(0, 8) })).id, solo.id);
  }),
];
