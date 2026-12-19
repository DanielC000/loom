// Board wire contract the web e2e suite leans on: ordering fields, the done-lane window, hierarchy rollups, relation edits, bulk writes, stale saves.
import { S } from "../lib/runner.mjs";

const mk = async (c, p, body) => {
  const r = await c.api.post(`/api/projects/${p.id}/tasks`, body);
  if (r.status !== 201) throw new Error(`task create ${r.status}: ${r.text}`);
  return r.json;
};
const getTask = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const board = async (c, p, q = "") => (await c.api.get(`/api/projects/${p.id}/board${q}`)).json;
const row = (b, id) => b.tasks.find((t) => t.id === id);

export default [
  S("e2e-board-position-priority-writes", "POST /api/tasks/:id persists position and priority, refuses a non-finite position or unknown priority, and leaves neighbours alone", ["POST /api/tasks/:id", "GET /api/projects/:id/board"], async (c) => {
    const p = await c.project();
    const a = await mk(c, p, { title: "a", columnKey: "todo", priority: "p2" });
    const b = await mk(c, p, { title: "b", columnKey: "todo", priority: "p2" });
    const bystander = await mk(c, p, { title: "bystander", columnKey: "todo", priority: "p2" });
    c.status("position write", await c.api.post(`/api/tasks/${a.id}`, { position: 5 }), 200);
    c.status("position write on a sibling", await c.api.post(`/api/tasks/${b.id}`, { position: 1.5 }), 200);
    c.status("priority write", await c.api.post(`/api/tasks/${a.id}`, { priority: "p0" }), 200);
    const bd = await board(c, p);
    c.eq("a: position and priority stored", [row(bd, a.id).position, row(bd, a.id).priority], [5, "p0"]);
    c.eq("b: a fractional position is stored as sent", [row(bd, b.id).position, row(bd, b.id).priority], [1.5, "p2"]);
    c.eq("the bystander kept its create-time position and priority", [row(bd, bystander.id).position, row(bd, bystander.id).priority], [bystander.position, "p2"]);
    const badPos = await c.api.post(`/api/tasks/${a.id}`, { position: "7" });
    c.status("a string position is refused", badPos, 400);
    c.eq("with the position error", badPos.json?.error, "position must be a finite number");
    c.status("an unknown priority is refused", await c.api.post(`/api/tasks/${a.id}`, { priority: "p9" }), 400);
    c.eq("refused writes changed nothing", [row(await board(c, p), a.id).position, row(await board(c, p), a.id).priority], [5, "p0"]);
    c.status("an unknown task is a 404", await c.api.post("/api/tasks/00000000-0000-4000-8000-000000000000", { position: 1 }), 404);
  }),

  S("e2e-board-done-window", "GET board?doneLimit=N windows only the done lane, reports the true doneTotal and effective doneLimit, and fails open on garbage", ["GET /api/projects/:id/board"], async (c) => {
    const p = await c.project();
    const live = await mk(c, p, { title: "live", columnKey: "todo" });
    const done = [];
    for (let i = 0; i < 5; i++) {
      done.push(await mk(c, p, { title: `done-${i}`, columnKey: "done" }));
      await new Promise((r) => setTimeout(r, 15)); // distinct updatedAt so the recency order is deterministic
    }
    const full = await board(c, p);
    c.eq("the default response carries no window keys", [full.doneTotal, full.doneLimit], [undefined, undefined]);
    c.eq("the default response ships every done card", full.tasks.filter((t) => t.columnKey === "done").length, 5);
    const w = await board(c, p, "?doneLimit=2");
    c.eq("window: doneTotal is the lane's true length and doneLimit echoes the effective limit", [w.doneTotal, w.doneLimit], [5, 2]);
    const wDone = w.tasks.filter((t) => t.columnKey === "done");
    c.eq("window: exactly 2 done cards, the most recently touched ones", wDone.map((t) => t.id).sort(), [done[3].id, done[4].id].sort());
    c.check("window: live lanes are never windowed", !!row(w, live.id), "live card missing");
    const frac = await board(c, p, "?doneLimit=2.9");
    c.eq("a fractional limit is floored", [frac.doneLimit, frac.tasks.filter((t) => t.columnKey === "done").length], [2, 2]);
    const zero = await board(c, p, "?doneLimit=0");
    c.eq("a zero window is honoured: no done cards, true total kept", [zero.doneLimit, zero.doneTotal, zero.tasks.filter((t) => t.columnKey === "done").length], [0, 5, 0]);
    for (const bad of ["abc", "-3", ""]) {
      const r = await board(c, p, `?doneLimit=${bad}`);
      c.eq(`doneLimit=${JSON.stringify(bad)} fails open to the full set with no window keys`, [r.doneTotal, r.doneLimit, r.tasks.filter((t) => t.columnKey === "done").length], [undefined, undefined, 5]);
    }
    const big = await board(c, p, "?doneLimit=100");
    c.eq("a window larger than the lane returns all of it and the real total", [big.doneTotal, big.tasks.filter((t) => t.columnKey === "done").length], [5, 5]);
  }),

  S("e2e-board-hierarchy-rollups", "parent/child rollups on the board and single-task routes, reverse edges and derived resolved flags", ["POST /api/tasks/:id", "GET /api/tasks/:id", "GET /api/projects/:id/board"], async (c) => {
    const p = await c.project();
    const epic = await mk(c, p, { title: "epic", columnKey: "todo" });
    const k1 = await mk(c, p, { title: "kid-1", columnKey: "todo" });
    const k2 = await mk(c, p, { title: "kid-2", columnKey: "done" });
    const blocker = await mk(c, p, { title: "blocker", columnKey: "todo" });
    const found = await mk(c, p, { title: "found-from-epic", columnKey: "todo" });
    for (const k of [k1, k2]) c.status("parent a child", await c.api.post(`/api/tasks/${k.id}`, { parentId: epic.id }), 200);
    c.status("k1 is blocked by an open card", await c.api.post(`/api/tasks/${k1.id}`, { blockedBy: [blocker.id] }), 200);
    c.status("a discovery edge", await c.api.post(`/api/tasks/${found.id}`, { discoveredFrom: epic.id }), 200);
    let bd = await board(c, p);
    c.eq("epic rollup counts 2 children, 1 done", [row(bd, epic.id).childCount, row(bd, epic.id).childDone], [2, 1]);
    c.eq("a card with no children rolls up zero", [row(bd, blocker.id).childCount, row(bd, blocker.id).childDone], [0, 0]);
    c.eq("k1 reports one open blocker with its title", [row(bd, k1.id).blockedByOpen, row(bd, k1.id).blockedByFirst], [1, { id: blocker.id, title: "blocker" }]);
    c.eq("k2 child carries the parent id", row(bd, k2.id).parentId, epic.id);
    const e = await getTask(c, epic.id);
    c.eq("single-task view: children done/total", [e.children.done, e.children.total], [1, 2]);
    c.eq("children items name id, column and priority", e.children.items.map((i) => [i.id, i.columnKey, i.priority]).sort(), [[k1.id, "todo", "p2"], [k2.id, "done", "p2"]].sort());
    c.eq("the discovery shows on the origin as discoveries", e.relations.discoveries.map((r) => r.id), [found.id]);
    const f = await getTask(c, found.id);
    c.eq("and on the discovered card as discoveredFrom", f.relations.discoveredFrom.map((r) => r.id), [epic.id]);
    const k = await getTask(c, k1.id);
    c.eq("child's parent summary", [k.parent.id, k.parent.title], [epic.id, "epic"]);
    c.eq("blockedBy lists the blocker unresolved", k.relations.blockedBy.map((r) => [r.id, r.resolved]), [[blocker.id, false]]);
    const bk = await getTask(c, blocker.id);
    c.eq("the reverse edge was written by nobody on the blocker: blocks lists k1", bk.relations.blocks.map((r) => r.id), [k1.id]);
    c.status("the blocker reaches the terminal lane", await c.api.post(`/api/tasks/${blocker.id}`, { columnKey: "done" }), 200);
    c.eq("resolved is derived from the blocker's column", (await getTask(c, k1.id)).relations.blockedBy.map((r) => r.resolved), [true]);
    bd = await board(c, p);
    c.eq("and the board's open-blocker count drops to zero", [row(bd, k1.id).blockedByOpen, row(bd, k1.id).blockedByFirst], [0, null]);
    c.status("discoveredFrom takes one id, an array is refused", await c.api.post(`/api/tasks/${found.id}`, { discoveredFrom: [epic.id] }), 400);
    c.status("a card cannot be its own parent", await c.api.post(`/api/tasks/${epic.id}`, { parentId: epic.id }), 400);
    const loop = await c.api.post(`/api/tasks/${epic.id}`, { parentId: k1.id });
    c.status("a parent cycle is refused", loop, 400);
    c.eq("and nothing was stored by the refusal", (await getTask(c, epic.id)).parentId, null);
  }),

  S("e2e-board-relation-edits-and-released-edges", "relation sets are whole-set replaces: edges clear on edit, a released edge stays history and is never re-declared", ["POST /api/tasks/:id", "GET /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const subject = await mk(c, p, { title: "subject", columnKey: "todo" });
    const x = await mk(c, p, { title: "x", columnKey: "todo" });
    const y = await mk(c, p, { title: "y", columnKey: "todo" });
    const parent = await mk(c, p, { title: "parent", columnKey: "todo" });
    c.status("declare blockedBy [x], related [y], parent", await c.api.post(`/api/tasks/${subject.id}`, { blockedBy: [x.id], related: [y.id], parentId: parent.id }), 200);
    let s = await getTask(c, subject.id);
    c.eq("declared edges read back", [s.relations.blockedBy.map((r) => r.id), s.relations.related.map((r) => r.id), s.parentId], [[x.id], [y.id], parent.id]);
    c.eq("the related edge is symmetric", (await getTask(c, y.id)).relations.related.map((r) => r.id), [subject.id]);
    c.status("clear blockedBy and parent by edit", await c.api.post(`/api/tasks/${subject.id}`, { blockedBy: [], parentId: null }), 200);
    s = await getTask(c, subject.id);
    c.eq("blockedBy emptied and parent cleared; related untouched", [s.relations.blockedBy, s.parentId, s.relations.related.map((r) => r.id)], [[], null, [y.id]]);
    c.eq("the reverse edge disappeared from the former blocker", (await getTask(c, x.id)).relations.blocks, []);
    c.eq("the former parent has no children", (await getTask(c, parent.id)).children.total, 0);

    const old = await mk(c, p, { title: "old-gate", columnKey: "todo" });
    const fresh = await mk(c, p, { title: "fresh-blocker", columnKey: "todo" });
    c.status("pair via the deferral alias", await c.api.post(`/api/tasks/${subject.id}`, { deferred: true, deferredUntilTaskId: old.id }), 200);
    const gated = await getTask(c, subject.id);
    c.eq("the alias edge is live, not released", [gated.relations.blockedBy.map((r) => r.id), gated.relations.blockedBy[0]?.released, gated.deferred], [[old.id], undefined, true]);
    c.status("release the deferral", await c.api.post(`/api/tasks/${subject.id}`, { deferred: false }), 200);
    const released = await getTask(c, subject.id);
    c.eq("the edge survives as released history", [released.relations.blockedBy.map((r) => r.id), released.relations.blockedBy[0]?.released, released.deferred], [[old.id], true, false]);
    c.status("declare an unrelated new blocker", await c.api.post(`/api/tasks/${subject.id}`, { blockedBy: [fresh.id] }), 200);
    const after = (await getTask(c, subject.id)).relations.blockedBy;
    const byId = Object.fromEntries(after.map((r) => [r.id, r.released === true]));
    c.eq("released history kept, new edge declared live", byId, { [old.id]: true, [fresh.id]: false });
    c.status("writing blockedBy [] clears only declared edges", await c.api.post(`/api/tasks/${subject.id}`, { blockedBy: [] }), 200);
    c.eq("the released edge is still history, never re-declared or dropped", (await getTask(c, subject.id)).relations.blockedBy.map((r) => [r.id, r.released === true]), [[old.id, true]]);
    c.status("re-declare subject blockedBy fresh", await c.api.post(`/api/tasks/${subject.id}`, { blockedBy: [fresh.id] }), 200);
    const cyc = await c.api.post(`/api/tasks/${fresh.id}`, { blockedBy: [subject.id] });
    c.status("a two-card cycle among live edges is refused", cyc, 400);
    c.check("with the validator's wording", /blocks cycle/.test(cyc.json?.error ?? ""), cyc.text);
    c.eq("the refused cycle edge was not stored", (await getTask(c, fresh.id)).relations.blockedBy, []);
  }),

  S("e2e-board-bulk-hold-priority", "bulk hold/release and priority writes persist per card, stamp heldBy, and a refused write leaves the rest alone", ["POST /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const a = await mk(c, p, { title: "a", columnKey: "inbox" });
    const b = await mk(c, p, { title: "b", columnKey: "inbox" });
    const bystander = await mk(c, p, { title: "bystander", columnKey: "inbox" });
    for (const t of [a, b]) c.status("priority write", await c.api.post(`/api/tasks/${t.id}`, { priority: "p0" }), 200);
    for (const t of [a, b]) c.status("hold write", await c.api.post(`/api/tasks/${t.id}`, { held: true }), 200);
    for (const t of [a, b]) c.eq("held with human provenance", [(await getTask(c, t.id)).priority, (await getTask(c, t.id)).held, (await getTask(c, t.id)).heldBy], ["p0", true, "human"]);
    c.eq("the bystander is untouched", [(await getTask(c, bystander.id)).priority, (await getTask(c, bystander.id)).held, (await getTask(c, bystander.id)).heldBy], ["p2", false, null]);
    const sneaky = await c.api.post(`/api/tasks/${bystander.id}`, { heldBy: "agent" });
    c.status("a heldBy-only write is accepted but ignored", sneaky, 200);
    c.eq("heldBy is never client-suppliable", (await getTask(c, bystander.id)).heldBy, null);
    c.status("a non-boolean held is refused", await c.api.post(`/api/tasks/${a.id}`, { held: "yes" }), 400);
    c.eq("the refusal left the hold in place", (await getTask(c, a.id)).held, true);
    for (const t of [a, b]) c.status("release", await c.api.post(`/api/tasks/${t.id}`, { held: false }), 200);
    for (const t of [a, b]) c.eq("released: held false, provenance cleared, priority kept", [(await getTask(c, t.id)).held, (await getTask(c, t.id)).heldBy, (await getTask(c, t.id)).priority], [false, null, "p0"]);
    c.status("a bad priority in a bulk row is refused", await c.api.post(`/api/tasks/${b.id}`, { priority: "urgent" }), 400);
    c.eq("and the card kept its priority", (await getTask(c, b.id)).priority, "p0");
  }),

  S("e2e-board-stale-save-and-defer-release", "a title/body save with a stale baseVersion is a 409 carrying the current row; hold/defer state persists and releases", ["POST /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const t = await mk(c, p, { title: "conflict-card", body: "v1", columnKey: "todo" });
    c.eq("a new card starts at version 1", t.version, 1);
    const ok = await c.api.post(`/api/tasks/${t.id}`, { title: "conflict-card", body: "agent edit", baseVersion: 1 });
    c.status("a fresh baseVersion writes", ok, 200);
    const stale = await c.api.post(`/api/tasks/${t.id}`, { body: "stale human edit", baseVersion: 1 });
    c.status("a stale baseVersion", stale, 409);
    c.eq("409 flags conflict and carries the current row", [stale.json?.conflict, stale.json?.current?.body, stale.json?.current?.version], [true, "agent edit", 2]);
    c.eq("nothing was overwritten", (await getTask(c, t.id)).body, "agent edit");
    c.status("omitting baseVersion writes blind (the human override)", await c.api.post(`/api/tasks/${t.id}`, { body: "overwrite anyway" }), 200);
    const afterBlind = await getTask(c, t.id);
    c.eq("overwrite landed and bumped the version", [afterBlind.body, afterBlind.version], ["overwrite anyway", 3]);
    c.status("a stale base on a field-only patch is not a conflict", await c.api.post(`/api/tasks/${t.id}`, { position: 9, baseVersion: 1 }), 200);
    c.status("a non-numeric baseVersion is refused", await c.api.post(`/api/tasks/${t.id}`, { body: "x", baseVersion: "1" }), 400);

    c.status("hold + defer with a reason", await c.api.post(`/api/tasks/${t.id}`, { held: true, deferred: true, deferredReason: "sequenced behind another card" }), 200);
    let d = await getTask(c, t.id);
    c.eq("held and deferred persisted with their reason", [d.held, d.deferred, d.deferredReason], [true, true, "sequenced behind another card"]);
    c.eq("the REST defer write leaves deferredAt unset (only the agent path stamps it)", d.deferredAt, null);
    c.status("release both", await c.api.post(`/api/tasks/${t.id}`, { held: false, deferred: false }), 200);
    d = await getTask(c, t.id);
    c.eq("both cleared, deferral fields reset", [d.held, d.deferred, d.deferredAt, d.deferredUntilEvent, d.deferredUntilTaskId], [false, false, null, null, null]);
    c.check("the outgoing reason was folded into the body, not lost", d.body.includes("sequenced behind another card"), d.body);
  }),
];
