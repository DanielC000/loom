// B1 DB round 6: the boot-time retirement of the operator role, which needs the daemon killed, its stored DB edited and the same home booted again
// (`daemon.killEditStart`; TS test profile-update-non-clobber, whose real partial writer is retire-operator's `updateProfile(id, { role: null })`), and the
// sibling-session sweep on a recycle and on a landing (TS test sibling-session-sweep), whose sibling is a judge-planted role-less row of the worker's task
// resumed through the resume route, no kill needed (record 936dd348). The DB rows are judge-planted synthetic ones, never a copy of anyone's DB.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "../lib/client.mjs";
import { alive } from "../lib/teardown.mjs";
import { own } from "../lib/runner.mjs";

const profileOf = async (c, id) => (await c.api.get("/api/profiles")).json.find((p) => p.id === id);

/**
 * PLANTED state. Resume refuses a WORKER row onto a task another engine holds (record 936dd348), so a boot can no longer bring back two worker rows of one task.
 * The sweep still covers any live session bound to the task, so the sibling is planted as a role-less row (a plain session) of the worker's task and worktree,
 * and resumed through the product's own resume route: the claim applies to worker rows only, and both rows end up with a REAL engine.
 */
async function workerWithPlantedSibling(c, title) {
  const mgr = await c.manager();
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  const sibling = { id: randomUUID(), engine: randomUUID() };
  const writer = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  try {
    writer.exec("PRAGMA busy_timeout = 10000");
    const row = writer.prepare("SELECT * FROM sessions WHERE id = ?").get(w.id);
    if (!row) throw new Error("the worker row was not found to copy");
    const copy = { ...row, id: sibling.id, engine_session_id: sibling.engine, role: null, parent_session_id: null, process_state: "exited", resumability: "resumable", busy: 0 };
    const cols = Object.keys(copy);
    writer.prepare(`INSERT INTO sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((k) => copy[k]));
    const dir = path.join(c.daemon.sandboxHome, ".claude", "projects", path.resolve(row.cwd).replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sibling.engine}.jsonl`), JSON.stringify({ type: "user", sessionId: sibling.engine, cwd: row.cwd, message: { role: "user", content: "judge planted sibling" } }) + "\n");
  } finally { writer.close(); }
  c.status("(PLANTED setup) the role-less sibling row on the worker's task resumes", await c.api.post(`/api/sessions/${sibling.id}/resume`, {}), 200);
  await c.bootAfter(sibling.id, 0, { timeoutMs: 60000 });
  c.eq("(PLANTED setup precondition) the worker and the sibling each have a live engine process", [alive(c.bootOf(w.id)?.pid), alive(c.bootOf(sibling.id)?.pid)], [true, true]);
  return { mgr, w, sibling };
}
const stateOf = async (c, id) => ((await c.sessionRow(id)) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json)?.processState;
const siblingEngineGone = async (c, id) => {
  const retired = ((await c.api.get("/api/orchestration/events?kinds=worker_retired")).json ?? []).filter((e) => e.workerSessionId === id);
  c.eq("the sweep filed one worker_retired event naming the sibling with the reason sibling_sweep", retired.map((e) => e.detail?.reason), ["sibling_sweep"]);
  const pid = c.bootOf(id)?.pid;
  await waitFor(() => !alive(pid), { what: "the sibling's engine process to end", timeoutMs: 20000 }).catch(() => null);
  c.check("the sibling's engine process has ended, not only its row", typeof pid === "number" && !alive(pid), `pid ${pid}`);
};
const liveOnTask = async (c, taskId) => (await c.api.get("/api/sessions")).json.filter((s) => s.taskId === taskId && s.processState === "live");

export default [
  own("db-a-boot-that-demotes-a-retired-operator-profile-keeps-its-harness-and-binding", "a profile that still carries the retired operator role, has a codex harness and is bound to an agent is demoted to no role by the next boot with its harness, name, description and agent binding untouched", ["boot-time retirement of the operator role", "GET /api/profiles"], async (c) => {
    const p = await c.project();
    const made = await c.api.post("/api/profiles", { name: c.uniq("legacy-op"), role: "worker", description: "kept description", harness: "codex", allowDelta: [], skills: null, model: null, icon: null });
    c.status("(setup) a codex profile is created", made, 201);
    const profileId = made.json.id;
    const agent = await c.agent(p.id, "Bound");
    c.status("(setup) the agent is bound to it", await c.api.post(`/api/agents/${agent.id}`, { profileId }), 200);
    const before = await profileOf(c, profileId);
    c.eq("(setup precondition) the profile reads codex before the kill", [before?.role, before?.harness], ["worker", "codex"]);

    await c.daemon.killEditStart((db) => {
      const hit = db.prepare("UPDATE profiles SET role = 'operator' WHERE id = ?").run(profileId);
      if (hit.changes !== 1) throw new Error("the profile row was not found to retire");
    });

    const after = await profileOf(c, profileId);
    c.eq("the profile is demoted: no role left", after?.role ?? null, null);
    c.eq("and its harness is still codex", after?.harness, "codex");
    c.eq("and its name and description are untouched", [after?.name, after?.description], [before?.name, before?.description]);
    c.eq("and the agent is still bound to it", (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === agent.id)?.profileId, profileId);
  }),

  own("db-a-recycle-retires-a-second-live-session-bound-to-the-same-task", "with a worker and a PLANTED role-less sibling session (resumed through the resume route with a real engine) live on one task and worktree, a worker recycle leaves exactly one live session for the task, the successor, and the sibling exited", ["worker_recycle", "POST /api/sessions/:id/resume"], async (c) => {
    const { mgr, w, sibling } = await workerWithPlantedSibling(c, "feat(judge): sibling recycle");
    c.eq("(setup precondition) two live sessions are bound to the task", (await liveOnTask(c, w.task.id)).map((s) => s.id).sort(), [w.id, sibling.id].sort());
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on" })).data;
    const successor = recycled.newWorkerSessionId;
    c.check("the recycle answers a successor linked to the recycled worker", typeof successor === "string" && recycled.recycledFrom === w.id, JSON.stringify(recycled).slice(0, 300));
    const successorRow = (await c.api.get("/api/sessions")).json.find((s) => s.id === successor);
    c.eq("the successor reuses the recycled worker's worktree", successorRow?.worktreePath, w.worktreePath);
    await waitFor(async () => (await liveOnTask(c, w.task.id)).every((s) => s.id === successor), { what: "the old worker and the sibling retired", timeoutMs: 40000 }).catch(() => null);
    c.eq("exactly one live session remains for the task: the successor", (await liveOnTask(c, w.task.id)).map((s) => s.id), [successor]);
    c.eq("the recycled worker and the sibling are both exited", [await stateOf(c, w.id), await stateOf(c, sibling.id)], ["exited", "exited"]);
    await siblingEngineGone(c, sibling.id);
    for (const s of await liveOnTask(c, w.task.id)) await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" });
  }),

  own("db-a-landing-retires-a-second-live-session-bound-to-the-same-worktree", "with a worker and a PLANTED role-less sibling session (as in the recycle scenario) live on one task and worktree, a confirmed landing removes the worktree and leaves no live session bound to it: the landed worker and the sibling are both exited", ["worker_merge_confirm", "POST /api/sessions/:id/resume"], async (c) => {
    const { mgr, w, sibling } = await workerWithPlantedSibling(c, "feat(judge): sibling landing");
    c.eq("(setup precondition) two live sessions are bound to the task", (await liveOnTask(c, w.task.id)).map((s) => s.id).sort(), [w.id, sibling.id].sort());
    c.commitIn(w.worktreePath, "sibling.txt", "landed\n", "feat(judge): sibling landing");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.check("(setup) the review sees the branch's one file", review?.filesChanged === 1 || (review?.files ?? []).length === 1, JSON.stringify(review).slice(0, 300));
    const landed = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
    c.check("the landing succeeds", landed?.merged === true, JSON.stringify(landed).slice(0, 300));
    c.check("the worktree is gone", !fs.existsSync(w.worktreePath), w.worktreePath);
    c.eq("the landed worker and the sibling are both exited", [await stateOf(c, w.id), await stateOf(c, sibling.id)], ["exited", "exited"]);
    c.eq("no live session is bound to the removed worktree", (await liveOnTask(c, w.task.id)).length, 0);
    await siblingEngineGone(c, sibling.id);
  }),

  own("db-a-worker-stop-on-a-live-row-with-no-process-reports-not-stopped-and-releases-the-task", "a worker row written live into the running daemon's DB with no process behind it holds its task (worker_spawn on it is refused), worker_stop answers stopped false with a reason instead of a false success, the row becomes exited, and the task spawns again", ["worker_stop", "worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): phantom donor" });
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): phantom task", body: "b" })).json;
    const phantomId = randomUUID();
    const writer = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
    try {
      writer.exec("PRAGMA busy_timeout = 10000");
      const row = writer.prepare("SELECT * FROM sessions WHERE id = ?").get(w.id);
      const copy = { ...row, id: phantomId, engine_session_id: null, process_state: "live", busy: 0, task_id: task.id, worktree_path: mgr.p.repoPath, branch: "loom/judge-phantom", cwd: mgr.p.repoPath, resumability: "unknown" };
      const cols = Object.keys(copy);
      writer.prepare(`INSERT INTO sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((k) => copy[k]));
    } finally { writer.close(); }
    c.eq("(setup precondition) the planted row reads live with no engine session", [(await c.sessionRow(phantomId))?.processState, (await c.sessionRow(phantomId))?.engineSessionId ?? null], ["live", null]);
    const agent = await c.agent(mgr.p.id, c.uniq("dev"));
    const refused = (await mgr.orch.call("worker_spawn", { taskId: task.id, agentId: agent.id, kickoffPrompt: "GO" })).data;
    c.check("worker_spawn on the held task is refused", typeof refused.error === "string" && refused.workerSessionId === undefined, JSON.stringify(refused).slice(0, 300));
    const stop = (await mgr.orch.call("worker_stop", { workerSessionId: phantomId })).data;
    c.check("worker_stop answers stopped false with a reason, never a false success", stop.stopped === false && typeof stop.reason === "string" && stop.reason.length > 0, JSON.stringify(stop).slice(0, 300));
    c.eq("the phantom row is now exited", await stateOf(c, phantomId), "exited");
    const again = (await mgr.orch.call("worker_spawn", { taskId: task.id, agentId: agent.id, kickoffPrompt: "GO" })).data;
    c.check("the task spawns again right after the honest stop", typeof again.workerSessionId === "string", JSON.stringify(again).slice(0, 300));
    if (again.workerSessionId) { await waitFor(() => c.bootOf(again.workerSessionId), { what: "the respawned worker's engine boot" }); await mgr.orch.call("worker_stop", { workerSessionId: again.workerSessionId }); }
  }),

  own("db-a-resume-that-throws-keeps-an-unarchived-session-unarchived", "a session that is exited and not archived (an archived one un-archived in the stopped DB) whose resume cannot start its engine answers 500 and stays exited and not archived with the failed-start error, and the next resume once the engine launches goes live", ["POST /api/sessions/:id/resume"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", "on POSIX a missing engine binary fails in the forked child (node-pty unix/pty.cc execvp), so the spawn does not throw synchronously and reconcileFailedSpawn is not reached"); return; }
    const p = await c.project();
    const plain = await c.session((await c.agent(p.id, c.uniq("pl"))).id);
    c.status("(setup) the session's engine exits on its own", await c.api.post(`/api/sessions/${plain.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${plain.id}`)).json?.processState === "exited", { what: "the session exited and archived" });
    await c.daemon.killEditStart((db) => {
      const hit = db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ? AND process_state = 'exited'").run(plain.id);
      if (hit.changes !== 1) throw new Error("the exited session row was not found to un-archive");
    });
    const planted = await c.sessionRow(plain.id);
    c.eq("(setup precondition) the boot kept the planted row: exited and on the live list, not archived", [planted?.processState, planted?.archivedAt ?? null], ["exited", null]);
    const boots = c.bootCount(plain.id);
    const res = await c.daemon.whileEngineCannotStart(() => c.api.post(`/api/sessions/${plain.id}/resume`, {}));
    c.eq("the resume answers 500", res.status, 500);
    const after = await c.sessionRow(plain.id);
    c.eq("the session is exited, still not archived, with the failed-start error", [after?.processState, after?.archivedAt ?? null, String(after?.lastError).startsWith("session spawn failed before it could start:")], ["exited", null, true]);
    c.status("the next resume once the engine launches succeeds", await c.api.post(`/api/sessions/${plain.id}/resume`, {}), 200);
    await c.bootAfter(plain.id, boots, { timeoutMs: 40000 });
    c.eq("and the session is live", (await c.sessionRow(plain.id))?.processState, "live");
  }),
];
