// B1 REST round 4, reads and drain: the board's body projection (TS test board-task-projection), the kind-filtered events read (boot-stuck-events-by-kind) and the harness drain and switch-now routes (harness-drain-status, harness-switch-now).
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own, S } from "../lib/runner.mjs";

const boardTasks =async (c, p) => (await c.api.get(`/api/projects/${p.id}/board`)).json.tasks;
const setHarness = (c, config) => c.api.patch("/api/platform/config", { config: { harness: config } });
const drain = async (c, projectId) => (await c.api.get(`/api/harness/drain${projectId ? `?projectId=${projectId}` : ""}`)).json;
const ids = (r) => r.pending.map((x) => x.sessionId).sort();
const stopHard = async (c, id) => {
  await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" });
  await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `session ${id} stopped`, timeoutMs: 20000 });
};

export default [
  S("rest-board-read-keeps-a-live-card-body-and-drops-a-done-cards-to-a-flag", "the board read keeps a live card's full body, drops a done card's body down to a hasBody flag that reads true for text and false for whitespace, and the same read after the card leaves done carries the body again", ["GET /api/projects/:id/board", "POST /api/projects/:id/tasks", "POST /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const mk = async (title, columnKey, body) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, columnKey, body })).json;
    const live = await mk("a-live", "backlog", "a live card's full body");
    const done = await mk("a-done", "done", "a done card's body, which should be dropped");
    const doneEmpty = await mk("a-done-empty", "done", "   ");
    const rows = await boardTasks(c, p);
    const row = (t) => rows.find((x) => x.id === t.id);
    c.eq("(1) a live card keeps its full body and reads hasBody true", [row(live)?.body, row(live)?.hasBody], ["a live card's full body", true]);
    c.eq("(2) a done card's body is not on the row at all", "body" in (row(done) ?? { body: 1 }), false);
    c.eq("(3) the done card's hasBody still reads true (derived from the stored body)", row(done)?.hasBody, true);
    c.eq("(3) a done card with a whitespace-only body reads hasBody false and has no body either", [row(doneEmpty)?.hasBody, "body" in (row(doneEmpty) ?? { body: 1 })], [false, false]);
    c.status("(setup) the done card moves back to the backlog", await c.api.post(`/api/tasks/${done.id}`, { columnKey: "backlog" }), 200);
    const back = (await boardTasks(c, p)).find((x) => x.id === done.id);
    c.eq("(control) once it leaves done the same card carries its full body again", [back?.body, back?.hasBody], ["a done card's body, which should be dropped", true]);
  }),

  own("rest-orchestration-events-read-filters-by-kind-across-managers-and-rejects-an-unknown-kind", "the events read with kinds returns only rows of those kinds across every manager, the managerId read keeps returning that manager's rows of every kind, no filter at all returns nothing, and one unknown kind in a list is a 400", ["GET /api/orchestration/events", "worker_spawn"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    await c.worker(a, { title: "feat(judge): events a" });
    await c.worker(b, { title: "feat(judge): events b" });
    const get = async (qs) => c.api.get(`/api/orchestration/events${qs}`);
    const spawns = (await get("?kinds=spawn_worker")).json;
    c.eq("(rest) kinds=spawn_worker returns exactly the two spawn rows, one per manager", [spawns.length, spawns.map((e) => e.kind), spawns.map((e) => e.managerSessionId).sort()], [2, ["spawn_worker", "spawn_worker"], [a.sess.id, b.sess.id].sort()]);
    const own1 = (await get(`?managerId=${a.sess.id}`)).json;
    c.eq("(rest) managerId alone returns only that manager's rows, of more than one kind", [own1.every((e) => e.managerSessionId === a.sess.id), new Set(own1.map((e) => e.kind)).size > 1, own1.some((e) => e.kind === "spawn_worker")], [true, true, true]);
    const otherKind = own1.find((e) => e.kind !== "spawn_worker")?.kind;
    c.eq("(rest) a kind this scenario produced but did not ask for never leaks into the kinds read", [typeof otherKind, spawns.some((e) => e.kind === otherKind)], ["string", false]);
    const none = await get("");
    c.eq("(rest) with neither managerId nor kinds the read answers an empty list", [none.status, none.json], [200, []]);
    const bad = await get("?kinds=not_a_real_kind");
    const mixed = await get("?kinds=spawn_worker,not_a_real_kind");
    c.eq("(rest) an unknown kind is a 400, alone or beside a valid one, never a partial answer", [bad.status, mixed.status, Array.isArray(mixed.json)], [400, 400, false]);
  }),

  own("rest-harness-drain-lists-exactly-the-live-sessions-a-fresh-spawn-would-move-and-recomputes", "the harness drain read, under a platform default of codex, lists exactly the live worker sessions whose agent has no pinned harness, leaves a pinned worker, a manager and a stopped worker out, narrows by project, follows a project override, reports done when nothing differs and recomputes from the config alone", ["GET /api/harness/drain", "PATCH /api/platform/config", "PATCH /api/projects/:id/config", "POST /api/profiles"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    const q = b.p;
    const pin = (await c.api.post("/api/profiles", { name: c.uniq("pin-claude"), role: "worker", description: "", allowDelta: [], skills: null, model: null, harness: "claude" })).json;
    const aPinned = await c.agent(a.p.id, "pinned");
    c.status("(setup) one agent is pinned to claude by its profile", await c.api.post(`/api/agents/${aPinned.id}`, { profileId: pin.id }), 200);
    const plainA = await c.worker(a, { title: "feat(judge): plain a" });
    const pinnedA = await c.worker(a, { title: "feat(judge): pinned a", agent: aPinned });
    const stoppedA = await c.worker(a, { title: "feat(judge): stopped a" });
    const plainB = await c.worker(b, { title: "feat(judge): plain b" });
    await stopHard(c, stoppedA.id);
    c.eq("(0) setup: nothing drifts while no default is set", await drain(c), { target: "claude", scope: "fleet", pending: [], blocked: [], done: true });

    c.status("(1) the human sets the platform default harness to codex", await setHarness(c, { default: "codex" }), 200);
    const r1 = await drain(c);
    c.eq("(1) the pending set is exactly the two plain live workers", ids(r1), [plainA.id, plainB.id].sort());
    c.eq("(1) the target, scope, blocked and done fields", [r1.target, r1.scope, r1.blocked, r1.done], ["codex", "fleet", [], false]);
    c.eq("(1) a pending row carries sessionId, role, the CURRENT harness and projectId and nothing else", r1.pending.find((x) => x.sessionId === plainA.id), { sessionId: plainA.id, role: "worker", harness: "claude", projectId: a.p.id });
    c.eq("(1) the pinned worker, the manager and the stopped worker are not listed", [ids(r1).includes(pinnedA.id), ids(r1).includes(a.sess.id), ids(r1).includes(stoppedA.id)], [false, false, false]);

    c.eq("(2) the project scope narrows to that project's drifting session", [ids(await drain(c, a.p.id)), ids(await drain(c, q.id))], [[plainA.id], [plainB.id]]);
    c.status("(2) the human sets a project override back to claude", await c.api.patch(`/api/projects/${q.id}/config`, { config: { harness: { default: "claude" } } }), 200);
    const rQ = await drain(c, q.id);
    c.eq("(2) that project's pending set empties and the read reports done with target claude", [rQ.pending, rQ.done, rQ.target], [[], true, "claude"]);
    c.eq("(2) control: the fleet set shrinks by exactly that project's session", ids(await drain(c)), [plainA.id]);
    c.status("(2) setup: the override is cleared again", await c.api.patch(`/api/projects/${q.id}/config`, { config: {}, unset: ["harness"] }), 200);

    c.status("(3) the default is flipped back to claude", await setHarness(c, { default: "claude" }), 200);
    c.eq("(3) nothing drifts any more: the set is derived, not stored", (await drain(c)).pending, []);
    c.status("(3) and to codex once more", await setHarness(c, { default: "codex" }), 200);
    c.eq("(3) the earlier set is reproduced exactly", ids(await drain(c)), ids(r1));

    await stopHard(c, plainA.id);
    await stopHard(c, plainB.id);
    c.eq("(2b) once the drifting sessions have stopped the read reports done", [(await drain(c)).pending, (await drain(c)).done], [[], true]);
    await downgradeAndBoot(c, (db) => {
      const row = db.prepare("SELECT archived_at, process_state FROM sessions WHERE id = ?").get(stoppedA.id);
      if (!row?.archived_at || row.process_state !== "exited") throw new Error(`the stopped worker was not archived and exited: ${JSON.stringify(row)}`);
      db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(stoppedA.id);
    });
    const unarchived = (await c.api.get("/api/sessions")).json.find((s) => s.id === stoppedA.id);
    c.eq("(2c) setup: the stopped worker is listed again, still exited", unarchived?.processState, "exited");
    c.eq("(2c) a listed session that is not live never counts as pending", [ids(await drain(c)).includes(stoppedA.id), (await drain(c)).done], [false, true]);
    const missing = await c.api.get("/api/harness/drain?projectId=nope");
    c.eq("(4) an unknown projectId is a 404", [missing.status, missing.json], [404, { error: "project not found" }]);
  }),

  own("rest-harness-switch-now-nudges-no-worker-and-refuses-an-unknown-project-and-a-codex-fleet-default", "the harness switch-now write answers an empty result when only workers drift and never nudges a worker, is a 404 for an unknown project and a 400 for a non-string one, and refuses with a 409 that names the project when a stored default is codex with fleet scope", ["POST /api/harness/switch-now", "PATCH /api/platform/config"], async (c) => {
    const a = await c.manager();
    const worker = await c.worker(a, { title: "feat(judge): drifting" });
    c.status("(setup) the platform default is codex", await setHarness(c, { default: "codex" }), 200);
    c.eq("(setup) the worker now drifts and the manager does not", ids(await drain(c)), [worker.id]);
    const post = (body) => c.api.post("/api/harness/switch-now", body);
    const fleet = await post({});
    c.eq("(1) a fleet call answers 200 with nobody nudged, skipped or blocked", [fleet.status, fleet.json?.nudged, fleet.json?.skippedBusy, fleet.json?.skippedNotLive, fleet.json?.blocked], [200, [], [], [], 0]);
    const scoped = await post({ projectId: a.p.id });
    c.eq("(1) a project-scoped call answers the same empty result", [scoped.status, scoped.json?.nudged], [200, []]);
    const unknown = await post({ projectId: "nope" });
    c.eq("(2) an unknown project is a 404", [unknown.status, unknown.json], [404, { error: "project not found" }]);
    const nonString = await post({ projectId: 7 });
    c.eq("(2) a non-string projectId is a 400", [nonString.status, nonString.json], [400, { error: "projectId must be a string" }]);

    await downgradeAndBoot(c, (db) => db.prepare("UPDATE platform_config SET override_json = ? WHERE id = 1").run(JSON.stringify({ harness: { default: "codex", scope: "fleet" } })));
    const refused = await post({});
    c.eq("(3) a stored codex default with fleet scope is refused with a 409 that names the unsupported combination", [refused.status, (refused.json?.error ?? "").startsWith('default harness codex with scope "fleet" is not supported yet')], [409, true]);
  }),
];
