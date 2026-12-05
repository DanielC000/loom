// B1 DB round 1: the tasks table opened in place after a release that predates its newer columns (TS tests task-version-migration, task-merged-fields-migration,
// task-deferred-field, task-manual-deferral-migration, task-deferred-items-migration, task-deferred-until-event-migration). The pre-migration shape is the daemon's own schema minus
// the migrated columns, written by the judge into its own DB (lib/legacy-db.mjs), never a copy of anyone's DB.
import { dropColumns, downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const T = (c, id) => c.api.get(`/api/tasks/${id}`).then((r) => r.json);
const listed = async (c, p, id) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.find((t) => t.id === id);
const err = (d) => (typeof d?.error === "string" ? d.error : "");

async function mcpOn(c, p) {
  const sess = await c.session((await c.agent(p.id)).id);
  const mcp = c.mcp(sess);
  await mcp.init();
  return async (tool, args) => (await mcp.call(tool, args)).data;
}

const PRE_DEFERRAL_STAMP_TASKS = `CREATE TABLE tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  column_key TEXT NOT NULL, position REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'p2', held INTEGER NOT NULL DEFAULT 0, deferred INTEGER NOT NULL DEFAULT 0, held_by TEXT, repo_key TEXT,
  merged_sha TEXT, merged_repo_key TEXT, merged_date TEXT, merged_verification TEXT, deferred_until_task_id TEXT
)`;

export default [
  S("db-legacy-tasks-deferred-card-keeps-its-flag-and-gets-no-invented-stamp", "method: hand-written CREATE. A tasks table written by a release before deferral stamps, that has deferred but no deferred_at, deferred_reason, deferred_stuck or version, opens in place: a card that was deferred stays deferred and its stamp and reason read null, never a time or reason made up", ["GET /api/tasks/:id", "GET /api/projects/:id/tasks", "tasks_update"], async (c) => {
    const p = await c.project();
    const at = "2026-01-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE tasks");
      db.exec(PRE_DEFERRAL_STAMP_TASKS);
      const ins = db.prepare("INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at, priority, held, deferred, deferred_until_task_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      ins.run("legacy-parked", p.id, "A legitimately owner-gated epic, parked long ago", "", "backlog", 3, at, at, "p1", 0, 1, null);
      ins.run("legacy-plain", p.id, "Ordinary card", "", "todo", 1, at, at, "p2", 0, 0, null);
    });
    const parked = await T(c, "legacy-parked");
    c.eq("the card that was deferred is still deferred and keeps its title, lane, position, priority and no named blocker", [parked.deferred, parked.title, parked.columnKey, parked.position, parked.priority, parked.deferredUntilTaskId], [true, "A legitimately owner-gated epic, parked long ago", "backlog", 3, "p1", null]);
    c.eq("its deferral stamp and reason read null, never a made-up time or reason", [parked.deferredAt, parked.deferredReason], [null, null]);
    c.eq("deferredStuck and version are added in the same pass", [parked.deferredStuck, parked.version], [false, 1]);
    const plain = await T(c, "legacy-plain");
    c.eq("a card that was never deferred stays not deferred with null stamp and reason", [plain.deferred, plain.deferredAt, plain.deferredReason, plain.title], [false, null, null, "Ordinary card"]);
    const l = await listed(c, p, "legacy-parked");
    c.eq("the list read agrees", [l.deferred, l.deferredAt, l.deferredReason], [true, null, null]);
    const call = await mcpOn(c, p);
    const back = await call("tasks_update", { id: "legacy-parked", deferredReason: "confirmed with the owner: still gated on the Q3 infra migration" });
    c.check("backfilling a reason onto the migrated card succeeds", !back.error, JSON.stringify(back).slice(0, 200));
    const after = await T(c, "legacy-parked");
    c.eq("the reason is stored and a stamp is now recorded from this write, not before", [after.deferredReason, typeof after.deferredAt === "string" && after.deferredAt > at], ["confirmed with the owner: still gated on the Q3 infra migration", true]);
    c.eq("the list read carries the reason", (await listed(c, p, "legacy-parked")).deferredReason, "confirmed with the owner: still gated on the Q3 infra migration");
  }),

  S("db-legacy-tasks-deferral-columns-keep-their-rows", "a tasks table without deferred_items and deferred_until_event opens in place: every populated column survives, the new ones read [] and null, appended hand-offs and a set trigger persist, and a corrupt stored trigger reads as null", ["tasks_update", "tasks_defer_item", "tasks_defer_item_ack", "GET /api/tasks/:id", "GET /api/projects/:id/tasks"], async (c) => {
    const p = await c.project();
    const mk = async (title, body, extra = {}) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body, ...extra })).json;
    const legacy = await mk("A legacy card that predates deferredItems", "some body text", { priority: "p1", columnKey: "backlog" });
    const other = await mk("A receiving card", "");
    const at = "2026-06-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE tasks SET deferred = 1, deferred_at = ?, deferred_reason = ?, version = 3, position = 7 WHERE id = ?").run(at, "gated on an owner decision", legacy.id);
      dropColumns(db, "tasks", ["deferred_items", "deferred_until_event"]);
    });
    const after = await T(c, legacy.id);
    c.eq("the migrated row is still readable with its title", after.title, "A legacy card that predates deferredItems");
    c.eq("deferredItems backfills to an empty array, never null", after.deferredItems, []);
    c.eq("deferredUntilEvent backfills to null", after.deferredUntilEvent, null);
    c.eq("every populated column survives untouched", [after.body, after.columnKey, after.priority, after.position, after.deferred, after.deferredAt, after.deferredReason, after.version], ["some body text", "backlog", "p1", 7, true, at, "gated on an owner decision", 3]);
    const l0 = await listed(c, p, legacy.id);
    c.eq("the list read shows the same backfills", [l0.deferredItems, l0.deferredUntilEvent], [[], null]);

    const call = await mcpOn(c, p);
    const item = await call("tasks_defer_item", { id: legacy.id, toTaskId: other.id, text: "carry this over" });
    c.eq("a hand-off appends to the migrated row and starts open", [item.status, item.toTaskId], ["open", other.id]);
    c.eq("the stored row round-trips the item", (await T(c, legacy.id)).deferredItems.map((i) => [i.id, i.status, i.text]), [[item.id, "open", "carry this over"]]);
    c.eq("the list read carries it too", (await listed(c, p, legacy.id)).deferredItems.map((i) => i.id), [item.id]);
    const ack = await call("tasks_defer_item_ack", { id: legacy.id, itemId: item.id, status: "declined" });
    c.eq("a status change is persisted on the migrated row", [ack.status, (await T(c, legacy.id)).deferredItems[0].status, (await listed(c, p, legacy.id)).deferredItems[0].status], ["declined", "declined", "declined"]);

    const ev = { kind: "gate-fail-naming", key: "some-test-file.mjs" };
    const setEv = await call("tasks_update", { id: legacy.id, deferredUntilEvent: ev });
    c.eq("a freshly set deferredUntilEvent round-trips on the answer, the stored row and the list", [setEv.deferredUntilEvent, (await T(c, legacy.id)).deferredUntilEvent, (await listed(c, p, legacy.id)).deferredUntilEvent], [ev, ev, ev]);
    await call("tasks_update", { id: legacy.id, priority: "p0" });
    c.eq("an unrelated patch leaves the trigger alone and applies its own field", [(await T(c, legacy.id)).deferredUntilEvent, (await T(c, legacy.id)).priority], [ev, "p0"]);
    await call("tasks_update", { id: legacy.id, deferredUntilEvent: null });
    c.eq("an explicit null clears it", (await T(c, legacy.id)).deferredUntilEvent, null);
    await call("tasks_update", { id: legacy.id, deferredUntilEvent: ev });

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE tasks SET deferred_until_event = ? WHERE id = ?").run("{not valid json", legacy.id); });
    const corrupt = await c.api.get(`/api/tasks/${legacy.id}`);
    c.status("a stored trigger that is not valid JSON still reads", corrupt, 200);
    c.eq("and degrades to null instead of a half-shaped object", [corrupt.json.deferredUntilEvent, corrupt.json.title], [null, "A legacy card that predates deferredItems"]);
  }),

  S("db-legacy-tasks-oldest-shape-backfills-and-keeps-cas", "a tasks table with none of the migrated columns opens in place: version backfills to 1 and gates edits by compare-and-set, merge and deferral provenance read null and are never invented, a hold gains a human holder, and deferred defaults off and survives omitted patches", ["tasks_update", "POST /api/tasks/:id", "POST /api/projects/:id/tasks", "GET /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const mk = async (title, body, extra = {}) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body, ...extra })).json;
    const plain = await mk("Pre-existing card", "original pre-migration body", { priority: "p1", columnKey: "done" });
    const held = await mk("A held card", "");
    const parked = await mk("A parked card", "");
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE tasks SET held = 1, held_by = 'agent' WHERE id = ?").run(held.id);
      db.prepare("UPDATE tasks SET deferred = 1, deferred_at = '2026-01-02T00:00:00.000Z', deferred_reason = 'long ago', merged_sha = 'abc1234', version = 9, repo_key = 'secondary' WHERE id = ?").run(parked.id);
      dropColumns(db, "tasks", ["repo_key", "version", "merged_sha", "merged_repo_key", "merged_date", "merged_verification", "deferred_stuck", "deferred_at", "deferred_reason", "deferred_items", "deferred_until_event", "held_by", "held_request_id", "deferred"]);
    });
    const row = await T(c, plain.id);
    c.eq("version backfills to 1", row.version, 1);
    c.eq("the merge ship-state reads null on all four fields", [row.mergedSha, row.mergedRepoKey, row.mergedDate, row.mergedVerification], [null, null, null, null]);
    c.eq("the deferral provenance and flags read null and false", [row.deferredAt, row.deferredReason, row.deferredStuck, row.deferred, row.heldBy, row.heldRequestId], [null, null, false, false, null, null]);
    c.eq("a repo key that was stored when the column was dropped reads null: the primary repo", (await T(c, parked.id)).repoKey, null);
    c.eq("unrelated fields survive untouched", [row.title, row.body, row.priority, row.columnKey], ["Pre-existing card", "original pre-migration body", "p1", "done"]);
    const parkedRow = await T(c, parked.id);
    c.eq("a card whose deferral columns were dropped is not deferred and carries no invented reason, stamp or ship-state", [parkedRow.deferred, parkedRow.deferredAt, parkedRow.deferredReason, parkedRow.mergedSha, parkedRow.version], [false, null, null, null, 1]);
    const heldRow = await T(c, held.id);
    c.eq("a card that was held when held_by did not exist is stamped human on the add", [heldRow.held, heldRow.heldBy], [true, "human"]);
    c.eq("the list read surfaces the version too", (await listed(c, p, plain.id)).version, 1);

    const fresh = await mk("Fresh after migration", "");
    c.eq("omitting deferred on create defaults it to false", fresh.deferred, false);
    const setD = await c.api.post(`/api/tasks/${plain.id}`, { deferred: true });
    c.eq("a REST deferred:true sets the flag and it persists", [setD.status, (await T(c, plain.id)).deferred], [200, true]);
    await c.api.post(`/api/tasks/${plain.id}`, { priority: "p0" });
    c.eq("a patch that omits deferred leaves it set while its own field applies", [(await T(c, plain.id)).deferred, (await T(c, plain.id)).priority], [true, "p0"]);
    await c.api.post(`/api/tasks/${plain.id}`, { deferred: false });
    c.eq("deferred:false clears it", (await T(c, plain.id)).deferred, false);

    const call = await mcpOn(c, p);
    const edit = await call("tasks_update", { id: plain.id, body: "post-migration edit", baseVersion: 1 });
    c.eq("a body edit based on version 1 lands and moves the version to 2", [edit.body, edit.version, (await T(c, plain.id)).version], ["post-migration edit", 2, 2]);
    await call("tasks_update", { id: plain.id, columnKey: "review" });
    c.eq("a field-only edit persists and does not bump the version", [(await T(c, plain.id)).columnKey, (await T(c, plain.id)).version], ["review", 2]);
    const stale = await call("tasks_update", { id: plain.id, body: "stale clobber", baseVersion: 1 });
    c.check("a stale base is refused naming the current version", /current version is 2/.test(err(stale)), JSON.stringify(stale).slice(0, 300));
    c.eq("and the stored body and version are untouched", [(await T(c, plain.id)).body, (await T(c, plain.id)).version], ["post-migration edit", 2]);
    const omitted = await call("tasks_update", { id: plain.id, body: "no base" });
    c.check("a body write without a base is refused", /baseVersion/.test(err(omitted)), JSON.stringify(omitted).slice(0, 300));
    c.eq("and the stored body is unchanged", (await T(c, plain.id)).body, "post-migration edit");
    const good = await call("tasks_update", { id: plain.id, body: "correctly based edit", baseVersion: 2 });
    c.eq("the current base lands and the version reaches 3", [good.version, (await T(c, plain.id)).version, (await listed(c, p, plain.id)).version], [3, 3, 3]);
  }),
];
