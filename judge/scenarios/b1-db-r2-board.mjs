// B1 DB round 2, board columns: the atomic column-layout PUT carries only what it is given and never orphans a card, and the boot backfill gives a role-less board its roles
// (TS tests column-field-carry, column-lifecycle). Reached through PUT /api/projects/:id/columns and the board reads; the legacy board is a project row edited while the daemon is stopped.
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const putCols = (c, pid, body) => c.api.put(`/api/projects/${pid}/columns`, body);
const board = async (c, pid) => (await c.api.get(`/api/projects/${pid}/board`)).json;
const colOf = async (c, pid, key) => (await board(c, pid)).columns.find((x) => x.key === key);
const T = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const card = async (c, pid, title, columnKey) => (await c.api.post(`/api/projects/${pid}/tasks`, { title, columnKey })).json;
const cfgColumns = async (c, pid) => (await c.api.get("/api/projects")).json.find((x) => x.id === pid)?.config.kanbanColumns;

const LAYOUT = [
  { key: "todo", label: "To do", role: "defaultLanding" },
  { key: "dropped", label: "Dropped", role: "parked", accentColor: "#6b8afd", wipLimit: 3, excludeFromIdleWatchdog: true },
  { key: "done", label: "Done", role: "terminal" },
];
const FIELDS = (x) => [x?.excludeFromIdleWatchdog, x?.accentColor, x?.wipLimit];

export default [
  S("db-board-columns-carry-only-what-the-request-sends", "the atomic column-layout PUT stores accentColor, wipLimit and excludeFromIdleWatchdog only when the request carries them: omitting one drops it, a round-tripped one survives a label edit and a key rename (its card following), an explicit false stays false, and the request-only prevKey is never stored", ["PUT /api/projects/:id/columns", "GET /api/projects/:id/board"], async (c) => {
    const p = await c.project();
    c.status("a three-lane layout carrying every optional field on the middle lane", await putCols(c, p.id, { columns: LAYOUT }), 200);
    c.eq("the three optional fields are stored when sent", FIELDS(await colOf(c, p.id, "dropped")), [true, "#6b8afd", 3]);
    const renameOnly = (await board(c, p.id)).columns.map((x) => ({ key: x.key, label: x.key === "todo" ? "Backlog" : x.label, role: x.role }));
    c.status("a rename-only layout that omits the optional fields", await putCols(c, p.id, { columns: renameOnly }), 200);
    c.eq("the renamed lane took the new label", (await colOf(c, p.id, "todo"))?.label, "Backlog");
    c.eq("omitting the three optional fields drops all of them", FIELDS(await colOf(c, p.id, "dropped")), [undefined, undefined, undefined]);

    const q = await c.project();
    await putCols(c, q.id, { columns: LAYOUT });
    const roundTripped = (await board(c, q.id)).columns.map((x) => (x.key === "todo" ? { ...x, label: "Backlog" } : { ...x }));
    c.status("the same rename with every stored field sent back", await putCols(c, q.id, { columns: roundTripped }), 200);
    c.eq("the round-tripped fields survive the rename and the rename landed", [FIELDS(await colOf(c, q.id, "dropped")), (await colOf(c, q.id, "todo"))?.label], [[true, "#6b8afd", 3], "Backlog"]);

    const r = await c.project();
    await putCols(c, r.id, { columns: LAYOUT.map((x) => (x.key === "dropped" ? { ...x, excludeFromIdleWatchdog: false } : x)) });
    const falseCol = await colOf(c, r.id, "dropped");
    c.eq("an explicit false is stored as false, present on the column", [falseCol?.excludeFromIdleWatchdog, "excludeFromIdleWatchdog" in (falseCol ?? {})], [false, true]);

    const s = await c.project();
    await putCols(c, s.id, { columns: LAYOUT });
    const parked = await card(c, s.id, "parked card", "dropped");
    c.eq("(setup) the card sits on the parked lane", (await T(c, parked.id)).columnKey, "dropped");
    const rekeyed = (await board(c, s.id)).columns.map((x) => (x.key === "dropped" ? { ...x, key: "abandoned", prevKey: "dropped" } : { ...x }));
    c.status("a key rename round-tripping the stored fields", await putCols(c, s.id, { columns: rekeyed }), 200);
    const abandoned = await colOf(c, s.id, "abandoned");
    c.eq("the fields survive a key rename", FIELDS(abandoned), [true, "#6b8afd", 3]);
    c.eq("prevKey is not on the stored column, on the board read or in the stored project config", [abandoned && "prevKey" in abandoned, (await cfgColumns(c, s.id)).some((x) => "prevKey" in x)], [false, false]);
    c.eq("the renamed lane's card followed old to new", (await T(c, parked.id)).columnKey, "abandoned");
    const reset = (await board(c, s.id)).columns.map((x) => (x.key === "abandoned" ? { ...x, key: "shelved", prevKey: "abandoned", accentColor: "#112233", wipLimit: 7 } : { ...x }));
    c.status("a key rename that also sends a different accent color and limit", await putCols(c, s.id, { columns: reset }), 200);
    c.eq("the new accent color and limit land on the renamed lane, not the stored ones", FIELDS(await colOf(c, s.id, "shelved")), [true, "#112233", 7]);
  }),

  S("db-board-column-lifecycle-never-orphans-a-card", "a column layout change never leaves a card on a column that does not exist: a removed lane's cards go to the default landing lane with a warning that names the lane by label, a renamed key carries its cards while a label edit moves none, the guards refuse a layout with no, two or a lost landing or terminal column, a swept orphan, and accent/wip persist", ["PUT /api/projects/:id/columns", "GET /api/tasks/:id"], async (c) => {
    const base = async (p) => (await board(c, p.id)).columns.map((x) => ({ ...x }));
    const keysOf = (cols) => cols.map((x) => x.key);

    const a = await c.project();
    const colsA = await base(a);
    c.eq("(setup) the default board has the lanes this scenario drives", ["backlog", "review", "in_progress", "done"].every((k) => keysOf(colsA).includes(k)), true);
    const inReview = await card(c, a.id, "in the review lane", "review");
    const inBacklog = await card(c, a.id, "in the landing lane", "backlog");
    const removeReview = await putCols(c, a.id, { columns: colsA.filter((x) => x.key !== "review") });
    c.status("removing the review lane while it holds a card", removeReview, 200);
    c.eq("the warning names the dropped role", removeReview.json?.warnings?.filter((w) => w.includes("review")).length, 1);
    c.eq("the removed lane's card went to the default landing lane and the landing card stayed", [(await T(c, inReview.id)).columnKey, (await T(c, inBacklog.id)).columnKey], ["backlog", "backlog"]);
    c.eq("the lane is gone from the stored board", keysOf((await board(c, a.id)).columns).includes("review"), false);

    const a2 = await c.project();
    const removeActive = await putCols(c, a2.id, { columns: (await base(a2)).filter((x) => x.key !== "in_progress") });
    const warning = removeActive.json?.warnings?.find((w) => w.includes("active"));
    c.eq("removing in_progress warns about the active role, names the lane by its label and never by its key", [!!warning, warning?.includes("In Progress"), warning?.includes("in_progress")], [true, true, false]);

    const b = await c.project();
    const colsB = await base(b);
    const todoCard = await card(c, b.id, "todo card", "todo");
    const doingCard = await card(c, b.id, "doing card", "in_progress");
    const renamed = colsB.map((x) => (x.key === "todo" ? { ...x, key: "queued", label: "Queued", prevKey: "todo" } : x.key === "in_progress" ? { ...x, key: "doing", label: "Doing", prevKey: "in_progress" } : x));
    c.status("renaming two lane keys", await putCols(c, b.id, { columns: renamed }), 200);
    c.eq("each card followed its lane's new key", [(await T(c, todoCard.id)).columnKey, (await T(c, doingCard.id)).columnKey], ["queued", "doing"]);
    const b2 = await c.project();
    const backlogCard = await card(c, b2.id, "backlog card", "backlog");
    const labelOnly = (await base(b2)).map((x) => (x.key === "backlog" ? { ...x, label: "Renamed Backlog", prevKey: "backlog" } : x));
    c.status("a label-only edit that names its own key as prevKey", await putCols(c, b2.id, { columns: labelOnly }), 200);
    c.eq("it moved no card and applied the label", [(await T(c, backlogCard.id)).columnKey, (await colOf(c, b2.id, "backlog"))?.label], ["backlog", "Renamed Backlog"]);

    const d = await c.project();
    const colsD = await base(d);
    const refused = async (label, columns) => { const r = await putCols(c, d.id, { columns }); c.check(`${label} is refused with a reason and a 400`, r.status === 400 && typeof r.json?.error === "string" && r.json.error.length > 0, `${r.status} ${r.text.slice(0, 160)}`); return r; };
    const before = JSON.stringify((await board(c, d.id)).columns);
    await refused("removing the terminal column without reassigning its role", colsD.filter((x) => x.key !== "done"));
    await refused("removing the default landing column without reassigning its role", colsD.filter((x) => x.key !== "backlog"));
    await refused("an empty board", []);
    await refused("two default landing columns", [{ key: "x", label: "X", role: "defaultLanding" }, { key: "y", label: "Y", role: "defaultLanding" }, { key: "z", label: "Z", role: "terminal" }]);
    await refused("a rename from a key that is not a current column", colsD.map((x) => (x.key === "backlog" ? { ...x, prevKey: "nope" } : x)));
    c.eq("none of the refused layouts changed the board", JSON.stringify((await board(c, d.id)).columns), before);

    const e = await c.project();
    const doneCard = await card(c, e.id, "done card", "done");
    const reassign = (await base(e)).filter((x) => x.key !== "done").map((x) => (x.key === "review" ? { ...x, role: "terminal" } : x));
    c.status("moving the terminal role onto review and removing done", await putCols(c, e.id, { columns: reassign }), 200);
    c.eq("the old terminal lane's card went to the default landing lane", (await T(c, doneCard.id)).columnKey, "backlog");

    const f = await c.project();
    const wip = (await base(f)).map((x) => (x.key === "in_progress" ? { ...x, accentColor: "#00cc88", wipLimit: 2 } : x));
    c.status("accentColor and wipLimit on one lane", await putCols(c, f.id, { columns: wip }), 200);
    c.eq("they persist on that lane and an untouched lane carries neither", [(await colOf(c, f.id, "in_progress"))?.accentColor, (await colOf(c, f.id, "in_progress"))?.wipLimit, "accentColor" in ((await colOf(c, f.id, "backlog")) ?? {}), "wipLimit" in ((await colOf(c, f.id, "backlog")) ?? {})], ["#00cc88", 2, false, false]);

    const g = await c.project();
    const ghost = await card(c, g.id, "orphan to be", "inbox");
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE tasks SET column_key = 'ghost' WHERE id = ?").run(ghost.id); });
    const ghostNow = (await T(c, ghost.id)).columnKey;
    c.eq("(setup) a card stored on a column no board has is read back as stored", ghostNow, "ghost");
    const relabel = (await base(g)).map((x) => (x.key === "inbox" ? { ...x, label: "Intake" } : x));
    c.status("an unrelated layout change over that orphan", await putCols(c, g.id, { columns: relabel }), 200);
    c.eq("the orphan was swept to the default landing lane", (await T(c, ghost.id)).columnKey, "backlog");
  }),

  S("db-board-columns-boot-backfills-roles-once-without-moving-cards", "a board stored with no column roles gets them at the first boot over it, with no card moving: the legacy keys map to their roles, a custom board gets default landing on its first lane and terminal on its last, an override-less board stays unwritten, and the one-shot marker stops a later boot from touching another role-less board", ["GET /api/projects", "GET /api/tasks/:id"], async (c) => {
    const legacy = await c.project(c.uniq("lg"));
    const plain = await c.project(c.uniq("df"));
    const custom = await c.project(c.uniq("cu"));
    const later = await c.project(c.uniq("lt"));
    const mk = (pid, key) => card(c, pid, `card on ${key}`, key);
    const legacyCols = [{ key: "backlog", label: "Backlog" }, { key: "todo", label: "To Do" }, { key: "in_progress", label: "In Progress" }, { key: "done", label: "Done" }];
    const customCols = [{ key: "ideas", label: "Ideas" }, { key: "shipped", label: "Shipped" }];
    await putCols(c, legacy.id, { columns: [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "todo", label: "To Do" }, { key: "in_progress", label: "In Progress" }, { key: "done", label: "Done", role: "terminal" }] });
    await putCols(c, custom.id, { columns: [{ key: "ideas", label: "Ideas", role: "defaultLanding" }, { key: "shipped", label: "Shipped", role: "terminal" }] });
    const cards = [await mk(legacy.id, "backlog"), await mk(legacy.id, "todo"), await mk(legacy.id, "done")];
    const stored = new Map([[legacy.id, legacyCols], [custom.id, customCols]]);
    await downgradeAndBoot(c, (db) => {
      for (const [id, cols] of stored) db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ kanbanColumns: cols }), id);
      db.prepare("DELETE FROM app_meta WHERE key = 'tasks.columnRoleBackfill'").run();
    });
    const roles = async (p) => Object.fromEntries((await cfgColumns(c, p.id) ?? []).map((x) => [x.key, x.role]));
    c.eq("the legacy keys map to their roles", await roles(legacy), { backlog: "defaultLanding", todo: "workReady", in_progress: "active", done: "terminal" });
    c.eq("no card moved", await Promise.all(cards.map(async (x) => (await T(c, x.id)).columnKey)), ["backlog", "todo", "done"]);
    c.eq("a custom board gets default landing on its first lane and terminal on its last", await roles(custom), { ideas: "defaultLanding", shipped: "terminal" });
    c.eq("a board that never stored a layout is not given one", await cfgColumns(c, plain.id), undefined);
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ kanbanColumns: legacyCols }), later.id); });
    c.eq("a later boot leaves another role-less board role-less (the backfill is one-shot)", await roles(later), { backlog: undefined, todo: undefined, in_progress: undefined, done: undefined });
  }),
];
