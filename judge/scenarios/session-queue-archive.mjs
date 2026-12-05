// The human's controls over a session's queued messages, and the archive a stopped session lands in.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const HOLD = "FAKE:SLEEP 20000";
const hold = async (c, id, nth = 1) => {
  await c.api.post(`/api/sessions/${id}/input`, { text: HOLD });
  await waitFor(() => c.fakeEvents().filter((e) => e.ev === "sleep-start").length >= nth, { what: "turn held busy" });
};
const queueOf = async (c, id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending;

export default [
  S("queue-human-entries-edit-reorder-delete", "the human's queued composer messages can be edited, reordered and deleted while the session is busy, and edits of missing things say so", ["PATCH /api/sessions/:id/queue/:entryId", "PATCH /api/sessions/:id/queue", "DELETE /api/sessions/:id/queue/:entryId", "GET /api/sessions/queues", "GET /api/sessions/:id/queue", "POST /api/sessions/:id/input"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    await c.idle(s.id).catch(() => {});
    await hold(c, s.id);
    for (const text of ["first queued", "second queued", "third queued"]) {
      const r = await c.api.post(`/api/sessions/${s.id}/input`, { text });
      c.eq(`"${text}" is held for the next turn boundary`, [r.json.delivered, r.json.queued, r.json.landsAt], [false, true, "next-turn-boundary"]);
    }
    const q = await queueOf(c, s.id);
    c.eq("the queue lists the three in order, human-authored", q.map((e) => [e.text, e.source, e.kind]), [["first queued", "human", "agent"], ["second queued", "human", "agent"], ["third queued", "human", "agent"]]);
    const batch = (await c.api.get(`/api/sessions/queues?ids=${s.id},unknown-id`)).json;
    c.eq("the batch read keys every requested id, an unknown one is empty", [batch[s.id].map((e) => e.text), batch["unknown-id"]], [["first queued", "second queued", "third queued"], []]);
    c.eq("the batch read with no ids is empty", (await c.api.get("/api/sessions/queues")).json, {});

    c.eq("an empty edit is refused", (await c.api.patch(`/api/sessions/${s.id}/queue/${q[0].id}`, { text: "  " })).json, { error: "text required" });
    c.eq("edit", (await c.api.patch(`/api/sessions/${s.id}/queue/${q[0].id}`, { text: "first edited" })).json, { edited: true });
    c.eq("editing an entry that does not exist changes nothing", (await c.api.patch(`/api/sessions/${s.id}/queue/nope`, { text: "x" })).json, { edited: false });
    c.status("editing on an unknown session", await c.api.patch(`/api/sessions/unknown-id/queue/${q[0].id}`, { text: "x" }), 404);
    c.eq("the edit is what the queue now holds", (await queueOf(c, s.id))[0].text, "first edited");

    c.eq("a reorder needs a string array", (await c.api.patch(`/api/sessions/${s.id}/queue`, { orderedIds: "x" })).json, { error: "orderedIds (string[]) required" });
    c.eq("reorder", (await c.api.patch(`/api/sessions/${s.id}/queue`, { orderedIds: [q[2].id, q[1].id, q[0].id] })).json, { reordered: true });
    c.eq("the queue follows the new order", (await queueOf(c, s.id)).map((e) => e.text), ["third queued", "second queued", "first edited"]);
    c.status("reorder on an unknown session", await c.api.patch("/api/sessions/unknown-id/queue", { orderedIds: [] }), 404);

    c.eq("delete", (await c.api.del(`/api/sessions/${s.id}/queue/${q[1].id}`)).json, { deleted: true });
    c.eq("deleting it again deletes nothing", (await c.api.del(`/api/sessions/${s.id}/queue/${q[1].id}`)).json, { deleted: false });
    c.status("delete on an unknown session", await c.api.del(`/api/sessions/unknown-id/queue/${q[1].id}`), 404);
    c.eq("two entries remain", (await queueOf(c, s.id)).map((e) => e.text).sort(), ["first edited", "third queued"]);
  }),

  S("queue-agent-entries-are-read-only", "a manager's queued direction cannot be edited, reordered or deleted by the human", ["PATCH /api/sessions/:id/queue/:entryId", "PATCH /api/sessions/:id/queue", "DELETE /api/sessions/:id/queue/:entryId", "worker_message"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await hold(c, w.id);
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "agent direction" });
    const q = await queueOf(c, w.id);
    c.eq("the entry is system-sourced and tagged as manager direction", [q.length, q[0].source, q[0].text], [1, "system", "[loom:from-manager]\nagent direction"]);
    const refusal = (extra) => ({ error: "entry is agent-authored (read-only)", refused: true, ...extra });
    const edit = await c.api.patch(`/api/sessions/${w.id}/queue/${q[0].id}`, { text: "rewritten" });
    c.eq("edit is a 403", [edit.status, edit.json], [403, refusal({ edited: false })]);
    const del = await c.api.del(`/api/sessions/${w.id}/queue/${q[0].id}`);
    c.eq("delete is a 403", [del.status, del.json], [403, refusal({ deleted: false })]);
    const re = await c.api.patch(`/api/sessions/${w.id}/queue`, { orderedIds: [q[0].id] });
    c.eq("reorder is a 403", [re.status, re.json], [403, refusal({ reordered: false })]);
    c.eq("the entry is untouched", (await queueOf(c, w.id)).map((e) => e.text), ["[loom:from-manager]\nagent direction"]);
  }),

  S("session-archive-list-restore-and-delete", "a stopped session is archived, listed globally and per project with its snapshot flag, restorable, and only an archived one can be permanently deleted", ["POST /api/sessions/:id/restore", "DELETE /api/sessions/:id/archive", "GET /api/archived-sessions/:id", "GET /api/projects/:id/archive", "GET /api/archived-sessions"], async (c) => {
    const p = await c.project();
    const ag = await c.agent(p.id);
    const a = await c.session(ag.id);
    const b = await c.session((await c.agent(p.id)).id);
    c.eq("a live session is not in the archive", [(await c.api.get(`/api/projects/${p.id}/archive`)).json.total, (await c.api.get(`/api/archived-sessions/${a.id}`)).status], [0, 404]);
    c.eq("deleting a session that is not archived is refused", [(await c.api.del(`/api/sessions/${a.id}/archive`)).status, (await c.api.del(`/api/sessions/${a.id}/archive`)).json], [409, { error: "only an archived session can be permanently deleted" }]);

    c.status("stop the first", await c.api.post(`/api/sessions/${a.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${a.id}`)).status === 200, { what: "session archived" });
    const one = (await c.api.get(`/api/archived-sessions/${a.id}`)).json;
    c.eq("the archived row is the session, exited and resumable, with a snapshot flag and its dispatcher", [one.id, one.projectId, one.processState, one.resumability, typeof one.snapshotExists, one.dispatchedBySessionId], [a.id, p.id, "exited", "resumable", "boolean", null]);
    c.check("it left the live list", !(await c.api.get("/api/sessions")).json.some((x) => x.id === a.id));
    const page = (await c.api.get(`/api/projects/${p.id}/archive`)).json;
    c.eq("the project archive lists exactly it, with the total and the effective page size", [page.items.map((x) => x.id), page.total, page.limit], [[a.id], 1, 100]);
    c.eq("a limit above the cap is clamped and reported", (await c.api.get(`/api/projects/${p.id}/archive?limit=100000`)).json.limit, 500);
    c.eq("a limit of 1 pages", (await c.api.get(`/api/projects/${p.id}/archive?limit=1&offset=1`)).json.items.length, 0);
    c.check("the global list includes it", (await c.api.get("/api/archived-sessions")).json.items.some((x) => x.id === a.id));
    c.eq("the global list filters by role", (await c.api.get("/api/archived-sessions?role=manager")).json.items.some((x) => x.id === a.id), false);
    c.status("the archive of an unknown project", await c.api.get("/api/projects/zzz/archive"), 404);
    c.status("an unknown archived session", await c.api.get("/api/archived-sessions/zzz"), 404);

    c.status("restore of an unknown session", await c.api.post("/api/sessions/zzz/restore", {}), 404);
    c.eq("restore", (await c.api.post(`/api/sessions/${a.id}/restore`, {})).json, { restored: a.id });
    c.eq("it leaves the archive and is back in the session list", [(await c.api.get(`/api/projects/${p.id}/archive`)).json.total, (await c.sessionRow(a.id))?.id], [0, a.id]);
    await waitFor(async () => (await c.sessionRow(a.id))?.processState === "live", { what: "restored session live again" });

    c.status("stop the second", await c.api.post(`/api/sessions/${b.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${b.id}`)).status === 200, { what: "second session archived" });
    c.status("permanent delete of an archived session", await c.api.del(`/api/sessions/${b.id}/archive`), 200);
    c.eq("it is gone from the archive and from the session list", [(await c.api.get(`/api/archived-sessions/${b.id}`)).status, (await c.api.get("/api/sessions")).json.some((x) => x.id === b.id)], [404, false]);
    c.status("deleting an unknown session's archive", await c.api.del("/api/sessions/zzz/archive"), 404);
  }),
];
