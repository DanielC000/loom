// B1 DB round 7, more rows that need an engine that cannot be launched (`daemon.whileEngineCannotStart`, see b1-db-r6-spawnfail.mjs for the seam and why it is
// Windows only): a Platform Lead recycle whose successor cannot start (TS test platform-lead-recycle-prespawn-throw-restores-old), the Auditor, Workspace Auditor,
// Setup and run starts (createpty-throw-reconciles-live-flip-spawn-sites) and a resume of a retired worker (resume-retirement-lift-after-spawn-success).
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const POSIX_REASON = "on POSIX a missing engine binary fails in the forked child (node-pty unix/pty.cc execvp), so the spawn does not throw synchronously and reconcileFailedSpawn is not reached";
const FAILED = "session spawn failed before it could start:";
const RUN_FAILED = "run spawn failed before it could start:";

const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;
const rowAny = async (c, id) => (await c.sessionRow(id)) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json;
const rowsOf = async (c, agentId) => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId);

/** Insert a due wake for a session through a second writer on the judge-owned DB. */
function plantWake(c, sessionId, id, note) {
  const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO wakes (id, session_id, wake_at, note, created_at, route) VALUES (?, ?, ?, ?, ?, NULL)").run(id, sessionId, "2026-01-01T00:00:00.000Z", note, "2026-01-01T00:00:00.000Z");
  } finally { db.close(); }
}

/** Point a session's project_id at a project that does not exist (foreign keys off on the second writer), run `fn`, then put the real id back. */
async function withProjectIdOf(c, sessionId, missingId, fn) {
  const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  let real;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = OFF");
    real = db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sessionId).project_id;
    db.prepare("UPDATE sessions SET project_id = ? WHERE id = ?").run(missingId, sessionId);
    return await fn();
  } finally {
    if (real) db.prepare("UPDATE sessions SET project_id = ? WHERE id = ?").run(real, sessionId);
    db.close();
  }
}

export default [
  own("db-a-platform-lead-recycle-that-throws-keeps-the-old-lead-live-and-archives-the-dead-successor", "a Platform Lead recycle whose successor cannot start answers an error, leaves the old Lead live, leaves the dead successor exited, unlinked and archived with the failed-start error, files one recycle_failed event under the old Lead, leaves the old Lead's own wake in place, and a second recycle once the engine launches succeeds", ["recycle_me (platform)", "GET /api/orchestration/events", "GET /api/sessions/:id/wakes"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const home = (await c.api.get("/api/setup/home")).json;
    const pred = await c.session(home.agents[0].id, "platform");
    const lead = c.mcp(pred, "loom-platform");
    await lead.init();
    const tasks = c.mcp(pred, "loom-tasks");
    await tasks.init();
    const wake = await tasks.call("wake_me", { delaySeconds: 3600, note: "lead self-note" });
    c.eq("(setup) the Lead sets a wake that is not due", [wake.isError, (await c.api.get(`/api/sessions/${pred.id}/wakes`)).json.length], [false, 1]);

    const failed = (await c.daemon.whileEngineCannotStart(() => lead.call("recycle_me", { continuationPrompt: "HANDOFF: doomed" }))).data;
    c.check("the recycle answers an error and no successor id", typeof failed.error === "string" && failed.newPlatformSessionId === undefined, JSON.stringify(failed).slice(0, 300));
    const ev = (await eventsOf(c, "recycle_failed")).filter((e) => e.detail?.recycledFrom === pred.id);
    c.eq("one recycle_failed event is filed under the old Lead and carries the error", [ev.length, ev[0]?.managerSessionId, typeof ev[0]?.detail?.error], [1, pred.id, "string"]);
    const dead = ev[0] && await rowAny(c, ev[0].detail.failedSuccessorId);
    c.eq("the dead successor is exited, archived, unlinked and carries the failed-start error", [dead?.processState, typeof dead?.archivedAt, dead?.recycledFrom ?? null, String(dead?.lastError).startsWith(FAILED)], ["exited", "string", null, true]);
    c.eq("the old Lead is still live", (await c.sessionRow(pred.id))?.processState, "live");
    c.eq("the old Lead's own wake is untouched", (await c.api.get(`/api/sessions/${pred.id}/wakes`)).json.length, 1);

    const retry = (await lead.call("recycle_me", { continuationPrompt: "HANDOFF: second try" })).data;
    c.check("a second recycle is not refused as already superseded and answers a successor", typeof retry.newPlatformSessionId === "string", JSON.stringify(retry).slice(0, 300));
    const next = await waitFor(async () => (await c.sessionRow(retry.newPlatformSessionId)) ?? null, { what: "the retried successor row", timeoutMs: 60000 });
    c.eq("the retried successor is a live Lead linked to the old one", [next.processState, next.recycledFrom], ["live", pred.id]);
  }),

  own("db-a-auditor-workspace-auditor-setup-and-run-starts-that-throw-end-exited-not-live", "with an engine that cannot be launched the Auditor, Workspace Auditor and Setup starts each answer 500 and leave exactly one exited row with the failed-start error, a run start answers 500 and leaves one failed run that holds no concurrency slot and does not answer an idempotency replay, and each start works once the engine launches", ["POST /api/agents/:id/sessions", "POST /api/runs", "GET /api/projects/:id/runs"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const p = await c.project();
    const sync = [];
    for (const role of ["auditor", "workspace-auditor", "setup"]) {
      const agent = await c.agent(p.id, c.uniq(role));
      const res = await c.daemon.whileEngineCannotStart(() => c.api.post(`/api/agents/${agent.id}/sessions`, { role }));
      const rows = await rowsOf(c, agent.id);
      sync.push({ role, agent, status: res.status, rows });
      c.eq(`${role}: the start answers 500 and leaves exactly one exited row with the failed-start error and no engine session`, [res.status, rows.length, rows[0]?.processState, String(rows[0]?.lastError).startsWith(FAILED), rows[0]?.engineSessionId ?? null, rows[0]?.role], [500, 1, "exited", true, null, role]);
    }
    for (const s of sync) {
      const again = await c.api.post(`/api/agents/${s.agent.id}/sessions`, { role: s.role });
      c.eq(`${s.role}: the next start once the engine launches answers a live session`, [again.status, again.json?.processState], [200, "live"]);
      if (again.json?.id) await waitFor(() => c.bootOf(again.json.id), { what: `the ${s.role}'s engine boot` });
    }

    const ep = await c.agent(p.id, c.uniq("ep"));
    c.status("(setup) the agent is flagged as an endpoint", await c.api.post(`/api/agents/${ep.id}`, { endpoint: true }), 200);
    const authOf = async (name) => {
      const key = await c.api.post(`/api/projects/${p.id}/keys`, { name, endpointAgentIds: [ep.id], caps: { maxConcurrentRuns: 1 } });
      c.status(`(setup) the key ${name}, with one concurrent run, is created`, key, 201);
      return { auth: false, headers: { authorization: `Bearer ${key.json.plaintext}` } };
    };
    const withIdem = await authOf("judge-idem");
    const noIdem = await authOf("judge-plain");
    const body = (idempotencyKey) => ({ agent: ep.id, input: "judge run", ...(idempotencyKey ? { idempotencyKey } : {}) });
    const [doomed, doomedPlain] = await c.daemon.whileEngineCannotStart(async () => [
      await c.api.req("POST", "/api/runs", body("judge-idem-1"), withIdem),
      await c.api.req("POST", "/api/runs", body(null), noIdem),
    ]);
    c.eq("both run starts answer 500 naming the failed start", [doomed.status, String(doomed.json?.error).startsWith("could not start run:"), doomedPlain.status, String(doomedPlain.json?.error).startsWith("could not start run:")], [500, true, 500, true]);
    const epRows = await rowsOf(c, ep.id);
    c.eq("two exited run sessions were left with the failed-start error", [epRows.length, epRows.map((r) => r.processState), epRows.map((r) => String(r.lastError).startsWith(FAILED)), epRows.map((r) => r.role)], [2, ["exited", "exited"], [true, true], ["run", "run"]]);
    const runs = (await c.api.get(`/api/projects/${p.id}/runs`)).json;
    c.eq("two run rows exist and both are failed with the failed-start error", [runs.length, runs.map((r) => r.status), runs.map((r) => String(r.error).startsWith(RUN_FAILED))], [2, ["failed", "failed"], [true, true]]);
    const retry = await c.api.req("POST", "/api/runs", body("judge-idem-1"), withIdem);
    c.eq("the same idempotency key starts a new run once the engine launches: no replay of a dead run", [retry.status, typeof retry.json?.runId, runs.some((r) => r.id === retry.json?.runId)], [202, "string", false]);
    const retryPlain = await c.api.req("POST", "/api/runs", body(null), noIdem);
    c.eq("a start with no idempotency key reaches the concurrency cap and finds the failed run's one slot free", [retryPlain.status, typeof retryPlain.json?.runId, runs.some((r) => r.id === retryPlain.json?.runId)], [202, "string", false]);
    await waitFor(async () => (await c.api.get(`/api/projects/${p.id}/runs`)).json.length === 4 ? true : null, { what: "the two new run rows" });
  }),

  own("db-a-resume-that-throws-does-not-lift-a-workers-retirement-and-a-resume-that-succeeds-does", "a worker retired by worker_stop is not resumed by a due wake, a human resume whose engine cannot be launched answers 500 and files no retirement lift so the next due wake is still refused, a human resume that succeeds files one lift so a due wake then fires, and a second worker_stop re-arms the retirement so the next due wake is refused again", ["worker_stop", "POST /api/sessions/:id/resume", "GET /api/orchestration/events"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): retired worker" });
    await c.idle(w.id);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const droppedFor = async (id) => (await eventsOf(c, "wake_dropped")).filter((e) => e.managerSessionId === w.id && e.detail?.wakeId === id);
    const firedFor = async (id) => (await eventsOf(c, "wake_fired")).filter((e) => e.managerSessionId === w.id && e.detail?.wakeId === id);
    const settled = (id, what) => waitFor(async () => { const d = await droppedFor(id); if (d.length) return d[0].detail?.reason ?? "dropped"; return (await firedFor(id)).length ? "fired" : null; }, { what, timeoutMs: 20000 });
    const lifts = async () => (await eventsOf(c, "worker_retirement_lifted")).filter((e) => e.workerSessionId === w.id);

    const stopped = await call("worker_stop", { workerSessionId: w.id });
    c.check("(setup) the worker is stopped", stopped.stopped === true, JSON.stringify(stopped).slice(0, 200));
    await waitFor(async () => (await rowAny(c, w.id))?.processState !== "live", { what: "the worker no longer live" });
    c.eq("(setup precondition) the stop filed one worker_retired event and no lift", [(await eventsOf(c, "worker_retired")).filter((e) => e.workerSessionId === w.id).length, (await lifts()).length], [1, 0]);
    const boots0 = c.bootCount(w.id);

    plantWake(c, w.id, "judge-wake-a", "wake a");
    const a = await settled("judge-wake-a", "the first due wake settled");
    c.eq("a due wake for the retired worker is refused as administratively retired and starts no engine", [/administratively retired/.test(a), (await firedFor("judge-wake-a")).length, c.bootCount(w.id)], [true, 0, boots0]);

    const orphaned = await withProjectIdOf(c, w.id, "judge-missing-project", () => c.api.post(`/api/sessions/${w.id}/resume`, {}));    c.eq("a human resume of a worker whose project is gone answers an error naming the project", [orphaned.status >= 400, /project not found/i.test(String(orphaned.json?.message))], [true, true]);
    c.eq("the resume that found no project filed no retirement lift and the worker stays archived", [(await lifts()).length, typeof (await rowAny(c, w.id))?.archivedAt], [0, "string"]);

    const failed = await c.daemon.whileEngineCannotStart(() => c.api.post(`/api/sessions/${w.id}/resume`, {}));
    c.eq("the human resume with an engine that cannot be launched answers 500", failed.status, 500);
    c.eq("it filed no retirement lift and the worker stays archived", [(await lifts()).length, typeof (await rowAny(c, w.id))?.archivedAt], [0, "string"]);
    plantWake(c, w.id, "judge-wake-b", "wake b");
    const b = await settled("judge-wake-b", "the second due wake settled");
    c.eq("the next due wake is still refused as administratively retired", [/administratively retired/.test(b), (await firedFor("judge-wake-b")).length, c.bootCount(w.id)], [true, 0, boots0]);

    c.status("the human resume once the engine launches", await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
    await c.bootAfter(w.id, boots0, { timeoutMs: 40000 });
    const lifted = await lifts();
    c.eq("it filed exactly one retirement lift naming the human resume and kept the worker_retired event", [lifted.length, lifted[0]?.detail?.reason, (await eventsOf(c, "worker_retired")).filter((e) => e.workerSessionId === w.id).length], [1, "allow_superseded_resume", 1]);
    const boots1 = c.bootCount(w.id);
    c.status("(setup) the revived worker's engine is told to crash", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${w.id}`)).status === 200 ? true : null, { what: "the revived-then-crashed worker archived" });
    c.eq("the crash of the revived worker files no new retirement and no new lift", [(await eventsOf(c, "worker_retired")).filter((e) => e.workerSessionId === w.id).length, (await lifts()).length], [1, 1]);
    plantWake(c, w.id, "judge-wake-c", "wake c");
    const cSettled = await settled("judge-wake-c", "the third due wake settled");
    c.eq("a due wake for the revived-then-crashed worker resumes it through the retirement check and is not dropped", [cSettled, (await firedFor("judge-wake-c")).length, (await droppedFor("judge-wake-c")).length], ["fired", 1, 0]);
    await c.bootAfter(w.id, boots1, { timeoutMs: 40000 });
    c.eq("the worker the wake resumed is live", (await c.sessionRow(w.id))?.processState, "live");

    const again = await call("worker_stop", { workerSessionId: w.id });
    c.check("the revived worker is stopped again", again.stopped === true, JSON.stringify(again).slice(0, 200));
    await waitFor(async () => (await rowAny(c, w.id))?.processState !== "live", { what: "the worker no longer live" });
    c.eq("a second worker_retired event was filed", (await eventsOf(c, "worker_retired")).filter((e) => e.workerSessionId === w.id).length, 2);
    const boots2 = c.bootCount(w.id);
    plantWake(c, w.id, "judge-wake-d", "wake d");
    const d = await settled("judge-wake-d", "the fourth due wake settled");
    c.eq("after the second stop the retirement is active again: the due wake is refused and starts no engine", [/administratively retired/.test(d), (await firedFor("judge-wake-d")).length, c.bootCount(w.id)], [true, 0, boots2]);
  }, { own: true, env: { LOOM_WAKE_INTERVAL_MS: "1000", LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS: "3600000" } }),
];
