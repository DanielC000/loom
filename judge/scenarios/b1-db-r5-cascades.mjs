// B1 DB round 5, deleting a session's rows (TS test session-delete-fk-cascade): everything a session owns goes with it, and what only targets it survives with the target cleared.
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-deleting-a-session-removes-what-it-owns-and-clears-what-only-targets-it", "the database holds exactly the known set of foreign keys onto sessions, and deleting an archived worker, an agent with an archived worker or a whole project removes the session's pending wakes and the session itself while a poll job, an event trigger and a webhook endpoint that targeted it survive with their session reference cleared", ["DELETE /api/sessions/:id/archive", "DELETE /api/agents/:id", "DELETE /api/projects/:id/permanent", "POST /api/poll-jobs", "POST /api/event-triggers", "POST /api/webhook-endpoints", "GET /api/sessions/:id/wakes"], async (c) => {
    const db = openRead(c.daemon.loomHome);
    const fks = [];
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        for (const fk of db.prepare(`PRAGMA foreign_key_list(${name})`).all()) if (fk.table === "sessions") fks.push(`${name}.${fk.from}`);
      }
    } finally { db.close(); }
    c.eq("the schema holds exactly the known foreign keys onto sessions", fks.sort(), ["companion_conversations.session_id", "companion_messages.session_id", "companion_reminders.session_id", "event_triggers.target_session_id", "poll_jobs.session_id", "questions.session_id", "wakes.session_id", "webhook_endpoints.target_session_id"]);

    const conn = (await c.api.post("/api/connections", { name: c.uniq("cascade"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json;
    const prepare = async (mgr, tag) => {
      const w = await c.worker(mgr, { title: `feat(judge): cascade ${tag}` });
      const poll = (await c.api.post("/api/poll-jobs", { connectionId: conn.id, path: "/items", intervalMs: 3600000, mode: "wake", sessionId: w.id })).json;
      const trig = (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", targetSessionId: w.id })).json;
      const hook = (await c.api.post("/api/webhook-endpoints", { name: c.uniq("hook"), sourceType: "generic", secret: "hook-secret-1234567890", mode: "wake", targetSessionId: w.id })).json;
      c.eq(`(setup ${tag}) the worker is the target of a poll job, a trigger and a webhook`, [poll.sessionId, trig.targetSessionId, hook.targetSessionId], [w.id, w.id, w.id]);
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      c.check(`(setup ${tag}) the worker is stopped`, !stopped.isError, JSON.stringify(stopped.data));
      await waitFor(async () => (await c.api.get(`/api/archived-sessions/${w.id}`)).status === 200, { what: `worker ${w.id} archived` });
      return { w, pollId: poll.id, trigId: trig.id, hookId: hook.id };
    };
    const survivors = async (f, tag) => {
      const poll = (await c.api.get("/api/poll-jobs")).json.find((x) => x.id === f.pollId);
      const trig = (await c.api.get("/api/event-triggers")).json.find((x) => x.id === f.trigId);
      const hook = (await c.api.get("/api/webhook-endpoints")).json.find((x) => x.id === f.hookId);
      c.eq(`${tag}: the poll job, the trigger and the webhook survive with their session cleared`, [poll?.sessionId, trig?.targetSessionId, hook?.targetSessionId], [null, null, null]);
    };

    const mgrA = await c.manager();
    const a = await prepare(mgrA, "session");
    const mgrB = await c.manager();
    const b = await prepare(mgrB, "agent");
    const mgrC = await c.manager();
    const cc = await prepare(mgrC, "project");
    const stopM = await c.api.post(`/api/sessions/${mgrC.sess.id}/stop`, { mode: "hard" });
    c.status("(setup project) the manager is stopped", stopM, 200);
    await waitFor(async () => (await c.sessionRow(mgrC.sess.id))?.processState !== "live", { what: "the manager no longer live" });
    // A retired worker's own wakes are cancelled, so a wake that outlives its session is planted while the daemon is stopped.
    await downgradeAndBoot(c, (db) => {
      for (const f of [a, b, cc]) db.prepare("INSERT INTO wakes (id, session_id, wake_at, note, created_at) VALUES (?, ?, '2099-01-01T00:00:00.000Z', 'planted', '2026-01-01T00:00:00.000Z')").run(`wake-${f.w.id}`, f.w.id);
    });
    for (const f of [a, b, cc]) f.wakes = (await c.api.get(`/api/sessions/${f.w.id}/wakes`)).json.length;
    c.eq("(setup) each archived worker holds the planted wake after the boot", [a.wakes, b.wakes, cc.wakes], [1, 1, 1]);

    const delA = await c.api.del(`/api/sessions/${a.w.id}/archive`);
    c.status("deleting the archived session", delA, 200);
    c.eq("the session is gone from the archive and its wakes with it", [(await c.api.get(`/api/archived-sessions/${a.w.id}`)).status, (await c.api.get(`/api/sessions/${a.w.id}/wakes`)).json], [404, []]);
    await survivors(a, "after a session delete");

    const delB = await c.api.del(`/api/agents/${b.w.agent.id}`);
    c.eq("deleting the worker's agent", [delB.status, delB.json?.deleted?.sessions], [200, 1]);
    c.eq("the worker session and its wakes are gone", [(await c.api.get(`/api/archived-sessions/${b.w.id}`)).status, (await c.api.get(`/api/sessions/${b.w.id}/wakes`)).json], [404, []]);
    await survivors(b, "after an agent delete");

    const delC = await c.api.del(`/api/projects/${mgrC.p.id}/permanent`);
    c.status("deleting the whole project", delC, 200);
    c.eq("the worker session and its wakes are gone", [(await c.api.get(`/api/archived-sessions/${cc.w.id}`)).status, (await c.api.get(`/api/sessions/${cc.w.id}/wakes`)).json], [404, []]);
    await survivors(cc, "after a project delete");
  }),
];
