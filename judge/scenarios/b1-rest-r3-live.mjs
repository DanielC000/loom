// B1 REST round 3, the live-engine loops the TS tests ran with a real claude (busy-flag, manager-live, worker-report), driven with the fake engine's scripted tool calls.
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("rest-busy-flag-rises-with-the-startup-turn-and-falls-on-its-stop", "a session whose start-up prompt holds a turn open reads busy true while the turn runs, still captures its engine session id, and reads busy false after the turn's Stop", ["POST /api/agents/:id/sessions", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("busy"), startupPrompt: "FAKE:SLEEP 4000" })).json;
    const started = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
    c.eq("the session spawns live", [started.status, started.json?.processState], [200, "live"]);
    const id = started.json.id;
    const row = async () => (await c.api.get("/api/sessions")).json.find((s) => s.id === id);
    const rose = await waitFor(async () => { const s = await row(); return s?.busy === true ? s : null; }, { what: "busy true", timeoutMs: 20000 }).catch(() => null);
    c.eq("busy is true while the start-up turn runs", rose?.busy, true);
    const warmed = await waitFor(async () => ((await row())?.engineSessionId ? await row() : null), { what: "engine id", timeoutMs: 30000 });
    c.check("the engine session id is captured", typeof warmed?.engineSessionId === "string" && warmed.engineSessionId.length > 0, JSON.stringify(warmed));
    const fell = await waitFor(async () => { const s = await row(); return s?.busy === false ? s : null; }, { what: "busy false", timeoutMs: 30000 }).catch(() => null);
    c.eq("busy is false after the turn's Stop", fell?.busy, false);
  }),

  S("rest-manager-spawns-a-worker-unattended-from-its-own-turn", "a manager whose turn calls worker_spawn spawns a worker session (role worker, parent the manager) with its worktree on disk and moves the card to in_progress", ["POST /api/agents/:id/sessions", "worker_spawn", "GET /api/projects/:id/board"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): unattended spawn", columnKey: "todo" })).json;
    const workerAgent = await c.agent(p.id, c.uniq("w"));
    c.eq("the manager session is live with role manager", [(await c.sessionRow(mgr.sess.id))?.processState, (await c.sessionRow(mgr.sess.id))?.role], ["live", "manager"]);
    c.status("the manager's turn is a scripted worker_spawn call", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: `FAKE:MCP loom-orchestration worker_spawn ${JSON.stringify({ agentId: workerAgent.id, taskId: task.id, kickoffPrompt: "FAKE:SLEEP 1" })}` }), 200);
    const worker = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.role === "worker" && s.parentSessionId === mgr.sess.id), { what: "unattended worker", timeoutMs: 60000 });
    c.eq("a worker session exists, role worker and parented to the manager", [worker?.role, worker?.parentSessionId], ["worker", mgr.sess.id]);
    c.check("its worktree is on disk", !!worker?.worktreePath && fs.existsSync(worker.worktreePath), String(worker?.worktreePath));
    const board = (await c.api.get(`/api/projects/${p.id}/board`)).json;
    c.eq("the card moved to in_progress", board.tasks.find((t) => t.id === task.id)?.columnKey, "in_progress");
  }),

  S("rest-worker-report-done-moves-the-card-to-review-and-notifies-the-manager", "a worker whose turn calls worker_report done moves its card to review, files a worker_report event for the manager and the manager's session receives a [loom:worker-report] message", ["worker_spawn", "worker_report", "GET /api/projects/:id/board", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const wk = await c.worker(mgr, { title: "feat(judge): reported work" });
    c.eq("before the worker's report the card is not in review", (await c.api.get(`/api/projects/${mgr.p.id}/board`)).json.tasks.find((t) => t.id === wk.task.id)?.columnKey !== "review", true);
    c.status("the worker's turn is a scripted worker_report call", await c.api.post(`/api/sessions/${wk.id}/input`, { text: `FAKE:MCP loom-orchestration worker_report ${JSON.stringify({ status: "done", summary: "WORKER-DONE", noChanges: true })}` }), 200);
    const inReview = await waitFor(async () => ((await c.api.get(`/api/projects/${mgr.p.id}/board`)).json.tasks.find((t) => t.id === wk.task.id)?.columnKey === "review" ? true : null), { what: "card in review", timeoutMs: 60000 }).catch(() => null);
    c.eq("the card moved to review", inReview, true);
    const events = (await c.api.get("/api/orchestration/events?kinds=worker_report")).json.filter((e) => e.managerSessionId === mgr.sess.id);
    c.eq("one worker_report event is filed for the manager and names the worker", [events.length, JSON.stringify(events[0] ?? {}).includes(wk.id)], [1, true]);
    const note = await waitFor(() => c.promptsOf(mgr.sess.id).find((t) => t.includes("[loom:worker-report]")), { what: "manager notification", timeoutMs: 30000 });
    c.check("the manager's engine received the framed [loom:worker-report] notification naming the summary", typeof note === "string" && note.includes("WORKER-DONE"), String(note).slice(0, 300));
  }),
];
