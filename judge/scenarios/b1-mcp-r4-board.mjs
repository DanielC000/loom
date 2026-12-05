// B1 MCP round 4: board column changes made through every config surface keep every card on an existing column (TS test project-config-column-orphan).
import { S } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const LANDING = "backlog";
const DEFAULT_COLUMNS = [
  { key: "inbox", label: "Inbox", role: "intake" },
  { key: "backlog", label: "Backlog", role: "defaultLanding" },
  { key: "todo", label: "To Do", role: "workReady" },
  { key: "in_progress", label: "In Progress", role: "active" },
  { key: "waiting", label: "Waiting", role: "parked" },
  { key: "review", label: "Review", role: "review" },
  { key: "done", label: "Done", role: "terminal" },
];

export default [
  S("mcp-column-changes-through-every-config-surface-re-key-the-cards-and-never-orphan-one", "dropping or renaming a board column that holds a card re-keys the card to the landing lane through the Lead's project_configure, the REST config PATCH, the Setup Assistant's project_configure and project_update and a manager's project_update, a label-only edit leaves cards where they are, and an empty board is refused leaving the stored board and the card alone", ["project_configure", "project_update", "PATCH /api/projects/:id/config"], async (c) => {
    const L = await lead(c);
    const A = await setup(c);
    const mkProject = async (label, columnKey, config) => {
      const p = await c.project(c.uniq(label), config ? { config } : {});
      const card = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: `feat(judge): card on ${columnKey}`, body: "" })).json;
      c.status(`(setup) ${label}: the card moves to ${columnKey}`, await c.api.post(`/api/tasks/${card.id}`, { columnKey }), 200);
      c.eq(`(setup) ${label}: the card really sits on ${columnKey} before the change`, (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, columnKey);
      return { p, card };
    };
    const stored = async (pid) => (await c.api.get("/api/projects")).json.find((x) => x.id === pid)?.config?.kanbanColumns;
    const columnOf = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.columnKey;
    const noOrphan = async (label, pid) => {
      const keys = new Set(((await stored(pid)) ?? DEFAULT_COLUMNS).map((x) => x.key));
      const cards = (await c.api.get(`/api/projects/${pid}/tasks`)).json;
      c.check(`${label}: no card is left on a column that does not exist`, cards.length > 0 && cards.every((t) => keys.has(t.columnKey)), JSON.stringify({ keys: [...keys], cards: cards.map((t) => t.columnKey) }));
    };
    const two = [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "done", label: "Done", role: "terminal" }];
    const renamed = DEFAULT_COLUMNS.map((x) => (x.key === "todo" ? { ...x, key: "doing", label: "Doing" } : x));

    const a = await mkProject("a", "review");
    const resA = await L.call("project_configure", { projectId: a.p.id, config: { kanbanColumns: two } });
    c.check("(1) the Lead's project_configure dropping a column is accepted", !errOf(resA) && resA.ok === true, JSON.stringify(resA).slice(0, 300));
    c.eq("(1) the new columns are stored exactly", await stored(a.p.id), two);
    c.eq("(1) the card on the dropped column is re-keyed to the landing lane", await columnOf(a.card.id), LANDING);
    await noOrphan("(1)", a.p.id);

    const b = await mkProject("b", "todo");
    c.status("(2) the REST config PATCH renaming a column", await c.api.patch(`/api/projects/${b.p.id}/config`, { config: { kanbanColumns: renamed } }), 200);
    const bKeys = ((await stored(b.p.id)) ?? []).map((x) => x.key);
    c.check("(2) todo is gone from the stored board and doing is present", !bKeys.includes("todo") && bKeys.includes("doing"), JSON.stringify(bKeys));
    c.eq("(2) the card on the renamed-away column is re-keyed to the landing lane", await columnOf(b.card.id), LANDING);
    await noOrphan("(2)", b.p.id);

    const cc = await mkProject("c", "review");
    const relabeled = DEFAULT_COLUMNS.map((x) => (x.key === "review" ? { ...x, label: "In Review" } : x));
    const r3 = await L.call("project_configure", { projectId: cc.p.id, config: { kanbanColumns: relabeled } });
    c.check("(3) a label-only patch is accepted", !errOf(r3) && r3.ok === true, JSON.stringify(r3).slice(0, 300));
    c.eq("(3) the card stays on its column", await columnOf(cc.card.id), "review");
    c.eq("(3) the new label applied", (await stored(cc.p.id)).find((x) => x.key === "review").label, "In Review");
    await noOrphan("(3)", cc.p.id);

    const board2 = [{ key: "todo", label: "Todo", role: "defaultLanding" }, { key: "done", label: "Done", role: "terminal" }];
    const d = await mkProject("d", "todo", { kanbanColumns: board2 });
    const r4 = await L.call("project_configure", { projectId: d.p.id, config: { kanbanColumns: [] } });
    c.check("(4) an empty-board patch is refused", errOf(r4) !== "" && !r4.ok, JSON.stringify(r4).slice(0, 300));
    c.eq("(4) the stored board is unchanged", await stored(d.p.id), board2);
    c.eq("(4) and the card stays", await columnOf(d.card.id), "todo");
    await noOrphan("(4)", d.p.id);

    const e = await mkProject("e", "review");
    const r5 = await A.call("project_configure", { projectId: e.p.id, config: { kanbanColumns: two } });
    c.check("(5) the Setup Assistant's project_configure dropping a column is accepted", !errOf(r5) && r5.ok === true, JSON.stringify(r5).slice(0, 300));
    c.eq("(5) the card is re-keyed to the landing lane", await columnOf(e.card.id), LANDING);
    await noOrphan("(5)", e.p.id);

    const f = await mkProject("f", "todo");
    const r6 = await A.call("project_update", { projectId: f.p.id, config: { kanbanColumns: renamed } });
    c.check("(6) the Setup Assistant's project_update renaming a column is accepted", !errOf(r6), JSON.stringify(r6).slice(0, 300));
    const fKeys = ((await stored(f.p.id)) ?? []).map((x) => x.key);
    c.check("(6) todo is gone and doing is present", !fKeys.includes("todo") && fKeys.includes("doing"), JSON.stringify(fKeys));
    c.eq("(6) the card is re-keyed to the landing lane", await columnOf(f.card.id), LANDING);
    await noOrphan("(6)", f.p.id);

    const g = await mkProject("g", "review");
    const gm = await c.manager(g.p);
    const r7 = await gm.orch.call("project_update", { projectId: g.p.id, config: { kanbanColumns: two } });
    c.check("(7) a manager's project_update dropping a column is accepted", !r7.isError && !errOf(r7.data),JSON.stringify(r7.data).slice(0, 300));
    c.eq("(7) the card on the dropped column is re-keyed to the landing lane", await columnOf(g.card.id), LANDING);
    c.eq("(7) the new columns are stored exactly", await stored(g.p.id), two);
    await noOrphan("(7)", g.p.id);

    const h = await mkProject("h", "todo", { kanbanColumns: board2 });
    const r8 = await A.call("project_configure", { projectId: h.p.id, config: { kanbanColumns: [] } });
    c.check("(8) an empty-board patch through the Setup Assistant is refused", errOf(r8) !== "" && !r8.ok, JSON.stringify(r8).slice(0, 300));
    c.eq("(8) the stored board is unchanged", await stored(h.p.id), board2);
    c.eq("(8) and the card stays", await columnOf(h.card.id), "todo");
    await noOrphan("(8)", h.p.id);
  }),
];
