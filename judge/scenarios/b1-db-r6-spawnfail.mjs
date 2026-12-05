// B1 DB round 6, a spawn that fails synchronously (TS tests worker-spawn-prespawn-throw-marks-exited, worker-spawn-phantom-stop-honesty,
// session-resume-prespawn-throw-marks-exited, -restores-archive-state, -preserves-recycled-from): the engine binary cannot be launched
// (`daemon.whileEngineCannotStart`), so the daemon's own spawn call throws before any process exists and the row is reconciled to exited.
// Windows only: on POSIX node-pty forks first and a missing binary fails in the child, so the start answers success and the exit follows
// asynchronously (node-pty src/unix/pty.cc, execvp in the forked child); a WSL probe of worker_spawn returned a worker id there.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const POSIX_REASON = "on POSIX a missing engine binary fails in the forked child (node-pty unix/pty.cc execvp), so the spawn does not throw synchronously and reconcileFailedSpawn is not reached";
const FAILED = "session spawn failed before it could start:";

const sessionsOf = async (c) => (await c.api.get("/api/sessions")).json;
const rowAny = async (c, id) => (await c.sessionRow(id)) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json;
const stateOf = async (c, id) => (await rowAny(c, id))?.processState;
const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;

export default [
  own("db-a-worker-spawn-that-throws-leaves-an-exited-unarchived-row-and-frees-its-slot", "with an engine that cannot be launched worker_spawn answers an error and leaves one exited, unarchived worker row that names the failure, holds no capacity slot and no per-task claim, keeps its worktree through a recycle, and the same task spawns again once the engine launches", ["worker_spawn", "worker_list", "worker_recycle"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const p = await c.project(c.uniq("sf"), { config: { orchestration: { maxConcurrentWorkers: 2 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const agent = await c.agent(p.id, c.uniq("dev"));
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): doomed spawn", body: "b" })).json;

    const failed = await c.daemon.whileEngineCannotStart(() => call("worker_spawn", { taskId: task.id, agentId: agent.id, kickoffPrompt: "GO" }));
    c.check("the spawn answers an error and no worker id", typeof failed.error === "string" && failed.workerSessionId === undefined, JSON.stringify(failed));
    const rows = (await sessionsOf(c)).filter((s) => s.parentSessionId === mgr.sess.id);
    c.eq("exactly one worker row was left for the task", rows.length, 1);
    const row = rows[0];
    c.eq("the row is exited, was never given an engine session and is not archived", [row?.processState, row?.engineSessionId ?? null, row?.archivedAt ?? null], ["exited", null, null]);
    c.check("its last error names the failed start before the cause", typeof row?.lastError === "string" && row.lastError.startsWith(FAILED) && row.lastError.length > FAILED.length + 1, String(row?.lastError));

    const listed = await call("worker_list");
    const mine = listed.find((w) => w.workerSessionId === row?.id);
    c.eq("worker_list shows the exited row", mine?.processState, "exited");
    c.eq("and its capacity counts no live worker and no in-flight claim: cap 2, live 0, inFlight 0, free 2", mine?.capacity && [mine.capacity.cap, mine.capacity.live, mine.capacity.inFlight, mine.capacity.free], [2, 0, 0, 2]);

    const kept = row.worktreePath;
    c.check("the worktree was provisioned before the failure and is still there", typeof kept === "string" && fs.existsSync(kept), String(kept));
    fs.writeFileSync(path.join(kept, "marker.txt"), "uncommitted marker");
    const recycled = await call("worker_recycle", { workerSessionId: row.id, handoffSummary: "carry on" });
    const successorId = recycled.newWorkerSessionId;
    c.check("worker_recycle takes the engine-less row and answers a successor linked to it", typeof successorId === "string" && recycled.recycledFrom === row.id, JSON.stringify(recycled).slice(0, 300));
    const next = successorId && (await sessionsOf(c)).find((s) => s.id === successorId);
    c.eq("the successor reuses the same worktree and branch", [next?.worktreePath, next?.branch], [row.worktreePath, row.branch]);
    c.check("an uncommitted file in that worktree survives the recycle", fs.existsSync(path.join(kept, "marker.txt")));
    if (successorId) {
      await waitFor(() => c.bootOf(successorId), { what: "the successor's engine boot" });
      await call("worker_stop", { workerSessionId: successorId });
      await waitFor(async () => (await stateOf(c, successorId)) === "exited", { what: "the stopped successor's row reading exited" });
      c.eq("(setup) the stopped successor reads exited before the second spawn", await stateOf(c, successorId), "exited");
    }

    const task2 = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): second task", body: "b" })).json;
    const failed2 = await c.daemon.whileEngineCannotStart(() => call("worker_spawn", { taskId: task2.id, agentId: agent.id, kickoffPrompt: "GO" }));
    c.check("(setup) a second doomed spawn fails the same way", typeof failed2.error === "string", JSON.stringify(failed2));
    const again = await call("worker_spawn", { taskId: task2.id, agentId: agent.id, kickoffPrompt: "GO AGAIN" });
    c.check("the same task spawns again as soon as the engine launches, so the failure left no per-task claim", typeof again.workerSessionId === "string" && again.capacity?.live === 1 && again.capacity?.inFlight === 0, JSON.stringify(again).slice(0, 300));
    await waitFor(() => c.bootOf(again.workerSessionId), { what: "the retried worker's engine boot" });
    for (const w of (await call("worker_list")).filter((x) => x.processState === "live")) await call("worker_stop", { workerSessionId: w.workerSessionId });
  }),

  own("db-a-resume-that-throws-leaves-the-session-exited-and-keeps-its-archive-state-and-lineage", "a resume of a stopped session whose engine cannot be launched answers 500 and leaves the row exited with the failed-start error, a previously archived plain session and worker stay archived, a failed resume of a recycled successor keeps its recycled-from link, and the next resume once the engine launches goes live", ["POST /api/sessions/:id/resume", "worker_recycle"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const mgr = await c.manager();
    const rowAny = async (id) => (await c.sessionRow(id)) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json;
    const plain = await c.session((await c.agent(mgr.p.id, c.uniq("pl"))).id);
    c.status("(setup) the plain session's engine exits on its own", await c.api.post(`/api/sessions/${plain.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await waitFor(async () => (await rowAny(plain.id))?.processState === "exited", { what: "the plain session exited" });
    c.check("(setup precondition) the exited plain session is archived", typeof (await rowAny(plain.id))?.archivedAt === "string");
    const plainBoots = c.bootCount(plain.id);

    const w = await c.worker(mgr);
    await c.idle(w.id);
    c.status("(setup) the worker is stopped", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the worker stopped" });
    const archived = (await c.api.get("/api/archived-sessions/" + w.id)).json;
    c.check("(setup precondition) the stopped worker is archived", typeof archived?.archivedAt === "string", JSON.stringify(archived)?.slice(0, 200));

    const res = await c.daemon.whileEngineCannotStart(async () => ({
      plain: await c.api.post(`/api/sessions/${plain.id}/resume`, {}),
      worker: await c.api.post(`/api/sessions/${w.id}/resume`, {}),
    }));
    c.eq("both resumes are refused with a server error", [res.plain.status, res.worker.status], [500, 500]);
    const after = await rowAny(plain.id);
    c.eq("the plain session is exited and archived again, with the failed-start error", [after?.processState, typeof after?.archivedAt, String(after?.lastError).startsWith(FAILED)], ["exited", "string", true]);
    const archivedAfter = (await c.api.get("/api/archived-sessions/" + w.id)).json;
    c.eq("the worker is exited and archived again, with the failed-start error", [archivedAfter?.processState, typeof archivedAfter?.archivedAt, String(archivedAfter?.lastError).startsWith(FAILED)], ["exited", "string", true]);

    c.status("the plain session resumes once the engine launches", await c.api.post(`/api/sessions/${plain.id}/resume`, {}), 200);
    await c.bootAfter(plain.id, plainBoots, { timeoutMs: 40000 });
    c.eq("and is live with a new engine boot", (await c.sessionRow(plain.id))?.processState, "live");

    const w2 = await c.worker(mgr, { title: "feat(judge): lineage" });
    await c.idle(w2.id);
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w2.id, handoffSummary: "carry on" })).data;
    const succ = recycled.newWorkerSessionId;
    c.check("(setup) the worker is recycled into a successor", typeof succ === "string", JSON.stringify(recycled).slice(0, 300));
    await waitFor(() => c.bootOf(succ), { what: "the successor's engine boot" });
    await c.idle(succ);
    c.eq("(setup precondition) the successor links back to its predecessor", (await c.sessionRow(succ))?.recycledFrom, w2.id);
    await c.api.post(`/api/sessions/${succ}/stop`, { mode: "hard" });
    await waitFor(async () => (await rowAny(succ))?.processState !== "live", { what: "the successor stopped" });
    const failedResume = await c.daemon.whileEngineCannotStart(() => c.api.post(`/api/sessions/${succ}/resume`, {}));
    c.eq("a failed resume of the successor answers 500", failedResume.status, 500);
    const succRow = await rowAny(succ);
    c.eq("the successor is exited with the failed-start error and still links back to its predecessor", [succRow?.processState, String(succRow?.lastError).startsWith(FAILED), succRow?.recycledFrom], ["exited", true, w2.id]);
  }),

  own("db-a-worker-recycle-that-throws-unlinks-and-archives-its-successor-and-can-be-retried", "a worker recycle whose successor cannot start answers an error, leaves the successor exited with the failed-start error, no recycled-from link and archived, files one recycle_failed event naming both sessions, leaves the manager's capacity free, and a second recycle of the same worker once the engine launches succeeds", ["worker_recycle", "GET /api/orchestration/events"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const p = await c.project(c.uniq("wr"), { config: { orchestration: { maxConcurrentWorkers: 2 } } });
    const mgr = await c.manager(p);
    const w = await c.worker(mgr, { title: "feat(judge): doomed recycle" });
    await c.idle(w.id);
    const failed = (await c.daemon.whileEngineCannotStart(() => mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on" }))).data;
    c.check("the recycle answers an error and no successor", typeof failed.error === "string" && failed.newWorkerSessionId === undefined, JSON.stringify(failed).slice(0, 300));
    const failedEvent = (await eventsOf(c, "recycle_failed")).find((e) => e.detail?.recycledFrom === w.id);
    const dead = failedEvent && await rowAny(c, failedEvent.detail.failedSuccessorId);
    c.check("one recycle_failed event names the predecessor and the dead successor and carries the error", !!failedEvent && failedEvent.detail.failedSuccessorId !== w.id && typeof failedEvent.detail.error === "string" && failedEvent.workerSessionId === failedEvent.detail.failedSuccessorId, JSON.stringify(failedEvent)?.slice(0, 300));
    c.eq("the failed successor is exited, archived, unlinked and carries the failed-start error", [dead?.processState, typeof dead?.archivedAt, dead?.recycledFrom ?? null, String(dead?.lastError).startsWith(FAILED)], ["exited", "string", null, true]);
    await waitFor(async () => (await stateOf(c, w.id)) !== "live", { what: "the recycled worker's row leaving live" });
    c.check("(setup) the recycled worker itself was stopped by the attempt", (await stateOf(c, w.id)) !== "live");
    const task2 = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): capacity probe", body: "b" })).json;
    const probe = (await mgr.orch.call("worker_spawn", { taskId: task2.id, agentId: w.agent.id, kickoffPrompt: "GO" })).data;
    c.eq("a fresh spawn on another task reads cap 2, live 1, inFlight 0, free 1: the failed recycle holds no slot or claim", [probe.capacity?.cap, probe.capacity?.live, probe.capacity?.inFlight, probe.capacity?.free], [2, 1, 0, 1]);
    if (probe.workerSessionId) await waitFor(() => c.bootOf(probe.workerSessionId), { what: "the probe worker's engine boot" });

    const retry = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on, again" })).data;
    c.check("a second recycle of the same worker is not refused as already superseded and answers a successor linked to it", typeof retry.newWorkerSessionId === "string" && retry.recycledFrom === w.id, JSON.stringify(retry).slice(0, 300));
    if (retry.newWorkerSessionId) {
      await waitFor(() => c.bootOf(retry.newWorkerSessionId), { what: "the retried successor's engine boot" });
      c.eq("and that successor is live", (await c.sessionRow(retry.newWorkerSessionId))?.processState, "live");
      await mgr.orch.call("worker_stop", { workerSessionId: retry.newWorkerSessionId });
    }
    if (probe.workerSessionId) await mgr.orch.call("worker_stop", { workerSessionId: probe.workerSessionId });
  }),

  own("db-a-manager-recycle-that-throws-leaves-the-old-manager-live-and-archives-the-dead-successor", "a manager recycle whose successor cannot start answers an error, leaves the old manager live and untouched, leaves the dead successor exited, unlinked and archived, files one recycle_failed event under the old manager, and a second recycle once the engine launches succeeds", ["recycle_me", "GET /api/orchestration/events"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const mgr = await c.manager();
    const failed = (await c.daemon.whileEngineCannotStart(() => mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry on" }))).data;
    c.check("the recycle answers an error", typeof failed.error === "string", JSON.stringify(failed).slice(0, 300));
    c.eq("the old manager is still live", (await c.sessionRow(mgr.sess.id))?.processState, "live");
    const ev = (await eventsOf(c, "recycle_failed")).filter((e) => e.detail?.recycledFrom === mgr.sess.id);
    c.eq("one recycle_failed event is filed under the old manager", [ev.length, ev[0]?.managerSessionId], [1, mgr.sess.id]);
    const dead = ev[0] && await rowAny(c, ev[0].detail.failedSuccessorId);
    c.eq("the dead successor is exited, archived, unlinked and carries the failed-start error", [dead?.processState, typeof dead?.archivedAt, dead?.recycledFrom ?? null, String(dead?.lastError).startsWith(FAILED)], ["exited", "string", null, true]);
    c.check("the event carries the error text", typeof ev[0]?.detail?.error === "string" && ev[0].detail.error.length > 0, JSON.stringify(ev[0]?.detail));

    const retry = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry on, again" })).data;
    c.check("a second recycle is not refused and answers a successor", !retry.error, JSON.stringify(retry).slice(0, 300));
    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id && s.processState === "live"), { what: "the retried manager successor live", timeoutMs: 60000 });
    c.check("the retried successor is a live session linked to the old manager", next?.recycledFrom === mgr.sess.id);
  }),

  own("db-a-manager-start-that-throws-leaves-an-exited-row-with-the-failed-start-error", "starting a manager whose engine cannot be launched answers 500 and leaves exactly one exited row for the agent with the failed-start error, and the next start once the engine launches succeeds", ["POST /api/agents/:id/sessions"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const p = await c.project();
    const agent = await c.agent(p.id, "Mgr");
    const res = await c.daemon.whileEngineCannotStart(() => c.api.post(`/api/agents/${agent.id}/sessions`, { role: "manager" }));
    c.eq("the start answers 500", res.status, 500);
    const rows = (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agent.id);
    c.eq("exactly one row was created, exited, with the failed-start error and no engine session", [rows.length, rows[0]?.processState, String(rows[0]?.lastError).startsWith(FAILED), rows[0]?.engineSessionId ?? null], [1, "exited", true, null]);
    const again = await c.api.post(`/api/agents/${agent.id}/sessions`, { role: "manager" });
    c.eq("the next start answers a live manager", [again.status, again.json?.processState], [200, "live"]);
    await waitFor(() => c.bootOf(again.json.id), { what: "the retried manager's engine boot" });
  }),
];
