// Post-freeze reference sync (primary 5c9b9182b, record 936dd348; judge/traceability/reference-sync.tsv), not a B1 round: a worker row is never resumed onto a task that already has a live worker, a merge in flight or a spawn in flight, by any door (restore, REST resume, boot fleet resume, crash recovery), and the human doors' allowSuperseded does not lift it. The TS test is resume-refuses-occupied-task.mjs.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, events, fixture, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { notesOf } from "../lib/notes.mjs";
import { own, S, shimOwn } from "../lib/runner.mjs";
import { awaitSettled } from "../lib/verdict-of-op.mjs";

const PREFIX = "cannot resume this worker: its task";
const heldBy = (id) => `${PREFIX} already has a live worker (${id}); stop or recycle it before resuming`;
const archivedRow = async (c, id) => { const r = await c.api.get(`/api/archived-sessions/${id}`); return r.status === 200 ? r.json : undefined; };
const stateOf = async (c, id) => (await c.sessionRow(id))?.processState ?? (await archivedRow(c, id))?.processState;

/** Stops a worker through the manager's real worker_stop and waits until it is on the archive, exited. */
async function stopWorker(c, mgr, w) {
  const stop = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
  c.check(`(setup) ${w.id.slice(0, 8)} is stopped`, !stop.isError, JSON.stringify(stop.data).slice(0, 200));
  await waitFor(async () => (await archivedRow(c, w.id))?.processState === "exited", { what: `worker ${w.id} stopped and archived`, timeoutMs: 40000 });
}
const liveOnTask = async (mgr, taskId) => (await mgr.orch.call("worker_list", {})).data.filter((x) => x.processState === "live" && x.taskId === taskId).map((x) => x.workerSessionId);

export default [
  S("db-task-claim-restore-and-resume-of-a-stopped-worker-are-refused-while-another-worker-holds-its-task-and-allowed-once-it-stops", "an archived worker whose task has since been given to another live worker is refused by both human doors (archive restore and REST resume, each of which passes allowSuperseded) with the same 409 naming the holder, stays archived with no new engine, and is restored once the holder stops",
    ["POST /api/sessions/:id/restore", "POST /api/sessions/:id/resume", "resume (one live worker per task)"], async (c) => {
      const f = await fixture(c, undefined, { gate: false });
      const first = await c.worker(f.mgr, { title: "feat(judge): task claim first" });
      await c.idle(first.id);
      await stopWorker(c, f.mgr, first);
      const spawn = await f.mgr.orch.call("worker_spawn", { agentId: first.agent.id, taskId: first.task.id, kickoffPrompt: "second" });
      const second = spawn.data?.workerSessionId;
      c.check("(setup) a second worker is spawned on the same task", typeof second === "string", JSON.stringify(spawn.data).slice(0, 200));
      await c.idle(second);
      const before = c.bootCount(first.id);
      c.eq("(setup) the second worker is the only live one on the task", await liveOnTask(f.mgr, first.task.id), [second]);

      const restore = await c.api.post(`/api/sessions/${first.id}/restore`);
      c.eq("(restore) the archived worker is refused with 409 and the whole reason naming the holder", [restore.status, restore.json?.error], [409, heldBy(second)]);
      const resume = await c.api.post(`/api/sessions/${first.id}/resume`, {});
      c.eq("(resume) the same worker through the REST resume gets the same 409 and the same whole reason", [resume.status, resume.json?.error], [409, heldBy(second)]);
      c.eq("the refused worker is still on the archive, exited, with no engine started for it", [(await archivedRow(c, first.id))?.processState, await c.sessionRow(first.id), c.bootCount(first.id)], ["exited", undefined, before]);
      c.eq("the holder is still the only live worker on the task", await liveOnTask(f.mgr, first.task.id), [second]);

      const secondBoots = c.bootCount(second);
      const noop = await c.api.post(`/api/sessions/${second}/resume`, {});
      c.eq("(control) resuming the live holder itself answers 200 with the row still live", [noop.status, noop.json?.processState], [200, "live"]);

      await stopWorker(c, f.mgr, { id: second });
      c.eq("(control) with the holder stopped no worker is live on the task", await liveOnTask(f.mgr, first.task.id), []);
      const again = await c.api.post(`/api/sessions/${first.id}/restore`);
      c.eq("(control) the same restore is now allowed and says which session it restored", [again.status, again.json?.restored], [200, first.id]);
      await c.bootAfter(first.id, before, { timeoutMs: 40000 });
      c.eq("(control) the restored worker is live again and the only one on its task", [await stateOf(c, first.id), await liveOnTask(f.mgr, first.task.id)], ["live", [first.id]]);
      c.eq("the no-op resume started no new engine for the holder, read after the later boots (m5001 kills it on Windows only)", c.bootCount(second), secondBoots);
    }),

  S("db-task-claim-resume-of-a-stopped-worker-is-refused-while-a-merge-for-its-task-is-in-flight-and-allowed-after-it-settles", "a worker stopped after it reported done cannot be resumed while the merge gate of its task is running (409 naming the merge op and saying to resume after it settles, never to re-spawn), and the same resume is allowed once that merge has settled",
    ["POST /api/sessions/:id/resume", "worker_merge_confirm (gate running)"], async (c) => {
      const f = await fixture(c, undefined, { gate: false });
      const hold = holdUntil(c, 1);
      c.status("(setup) a merge gate command that holds until released and then fails", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
      let settledOp = null;
      c.onDone(async () => { hold.release(); await settledOp?.catch(() => null); });
      const w = await doneWorker(c, f.mgr, { "claim.txt": "claim\n" }, "feat(judge): task claim merge");
      await stopWorker(c, f.mgr, w);
      c.check("(setup) the stopped worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
      const start = await f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
      const opId = start.data?.opId;
      c.eq("(setup) the confirm answers pending with the op id of the merge now in flight", [start.data?.status, typeof opId], ["pending", "string"]);
      settledOp = awaitSettled(f.mgr.orch, opId);
      settledOp.catch(() => null);
      const running = await waitFor(async () => { const g = (await c.api.get("/api/gates/active")).json.gates.find((x) => x.sessionId === w.id && x.gateType === "merge"); return g?.phase === "running" ? g : null; }, { what: "the merge gate running", timeoutMs: 40000 });
      c.check("(setup) the merge gate of the stopped worker is running", !!running, JSON.stringify(running));
      const before = c.bootCount(w.id);

      const refused = await c.api.post(`/api/sessions/${w.id}/resume`, {});
      c.eq("the resume is refused with 409 and the whole reason naming the merge op and saying to resume after it settles", [refused.status, refused.json?.error], [409, `${PREFIX} has a merge for this task in flight [op ${opId}]; resume after it settles`]);
      c.eq("the refused worker is still stopped with no engine started for it", [await stateOf(c, w.id), c.bootCount(w.id)], ["exited", before]);

      hold.release();
      const settled = await settledOp;
      c.check("(setup) the held merge settles without landing (its gate fails)", settled?.state === "settled" && settled?.outcome === "fail", JSON.stringify(settled).slice(0, 300));
      const allowed = await c.api.post(`/api/sessions/${w.id}/resume`, {});
      c.status("(control) once the merge has settled the same resume is allowed", allowed, 200);
      await c.bootAfter(w.id, before, { timeoutMs: 40000 });
      c.eq("(control) the resumed worker is live", await stateOf(c, w.id), "live");
    }),

  shimOwn("db-task-claim-resume-of-a-stopped-worker-is-refused-while-a-spawn-on-its-task-is-in-flight-and-then-names-the-new-holder", "a stopped worker cannot be resumed while a worker_spawn for its task is held inside its worktree reset (409, resume after it settles), and once that spawn completes the same resume is refused for the NEW live worker instead",
    ["POST /api/sessions/:id/resume", "worker_spawn (worktree setup in flight)"], async (c) => {
      const shim = c.daemon.gitShim;
      if (!shim) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
      const f = await fixture(c, undefined, { gate: false });
      const first = await c.worker(f.mgr, { title: "feat(judge): task claim spawn" });
      await c.idle(first.id);
      await stopWorker(c, f.mgr, first);
      const dir = fs.mkdtempSync(path.join(shim.dir, "rel-"));
      const releaseFile = path.join(dir, "release.txt");
      c.onDone(async () => { fs.writeFileSync(releaseFile, "go\n"); });
      const heldCalls = () => shim.calls().filter((x) => x.mode === "release").length;
      shim.arm({ sub: "reset", has: ["--hard"], mode: "release", releaseFile, once: true }); // a spawn onto a stopped worker's task re-attaches its kept worktree and resets it
      const spawning = f.mgr.orch.call("worker_spawn", { agentId: first.agent.id, taskId: first.task.id, kickoffPrompt: "second" });
      let spawnSettled = false;
      spawning.then(() => { spawnSettled = true; }, () => { spawnSettled = true; });
      await waitFor(() => heldCalls() === 1, { what: "the worktree reset of the new spawn held inside git", timeoutMs: 40000 });
      const before = c.bootCount(first.id);

      const refused = await c.api.post(`/api/sessions/${first.id}/resume`, {});
      c.eq("the resume is refused with 409 and the whole spawn-in-flight reason", [refused.status, refused.json?.error], [409, `${PREFIX} has a spawn or recycle in flight; resume after it settles`]);
      c.eq("the refused worker is still stopped with no engine started for it, and the spawn is still unsettled with no worker live on the task", [await stateOf(c, first.id), c.bootCount(first.id), spawnSettled, await liveOnTask(f.mgr, first.task.id)], ["exited", before, false, []]);

      fs.writeFileSync(releaseFile, "go\n");
      const spawned = await spawning;
      const second = spawned.data?.workerSessionId;
      c.check("(setup) the released spawn completes and starts the new worker", typeof second === "string", JSON.stringify(spawned.data).slice(0, 300));
      await c.idle(second);
      const after = await c.api.post(`/api/sessions/${first.id}/resume`, {});
      c.eq("once the spawn has settled the same resume is refused for the live worker it created, not for a spawn in flight", [after.status, after.json?.error], [409, heldBy(second)]);
    }),

  own("db-task-claim-a-boot-fleet-resume-skips-a-worker-whose-task-another-resumed-worker-holds-without-filing-it-as-a-failure", "a restart intent that names a worker and the exited, unretired worker whose task it was given to resumes the holder and skips the exited one without filing it as a failed resume, while a worker whose resume truly fails in the same boot is the one failure the fleet_resume_failed event names",
    ["daemon boot (restart-intent.json)", "resumeFleetOnBoot"], async (c) => {
      const req = await c.manager();
      await c.idle(req.sess.id);
      const old = await c.worker(req, { title: "feat(judge): boot claim stopped sibling" });
      await c.idle(old.id);
      c.status("(setup) crash recovery is off for the project, so an engine exit is final and never a retirement", await setCfg(c, req.p, { crashRecoveryMaxAttempts: 0 }), 200);
      c.status("(setup) the first worker's engine is told to exit", await c.api.post(`/api/sessions/${old.id}/input`, { text: "FAKE:EXIT 1" }), 200);
      await waitFor(async () => (await archivedRow(c, old.id))?.processState === "exited", { what: "the first worker exited and archived", timeoutMs: 40000 });
      const spawn = await req.orch.call("worker_spawn", { agentId: old.agent.id, taskId: old.task.id, kickoffPrompt: "holder" });
      const holder = { id: spawn.data?.workerSessionId, task: old.task };
      c.check("(setup) a second worker holds the stopped worker's task", typeof holder.id === "string", JSON.stringify(spawn.data).slice(0, 200));
      const broken = await c.worker(req, { title: "feat(judge): boot claim real failure" });
      for (const id of [holder.id, broken.id]) await c.idle(id);
      const entries = [{ sessionId: req.sess.id, role: "manager", parentSessionId: null }, ...[holder.id, old.id, broken.id].map((id) => ({ sessionId: id, role: "worker", parentSessionId: req.sess.id }))];
      const intent = { reason: "deploy merged daemon code", managerSessionId: req.sess.id, requestedAt: new Date().toISOString(), resume: entries };
      for (const e of entries.filter((x) => x.sessionId !== old.id)) await waitFor(async () => (await c.sessionRow(e.sessionId))?.engineSessionId, { what: `engine session id of ${e.sessionId}` });
      const before = Object.fromEntries(entries.map((e) => [e.sessionId, c.bootCount(e.sessionId)]));
      await downgradeAndBoot(c, (db) => {
        db.prepare("UPDATE sessions SET engine_session_id = 'bogus-id-no-transcript-12345' WHERE id = ?").run(broken.id);
        fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent));
      });
      c.eq("(setup) PLANTED: hand-written restart intent and a bogus engine id; both rows of the task are the product's own", [(await archivedRow(c, old.id) ?? await c.sessionRow(old.id))?.taskId, (await c.sessionRow(holder.id))?.taskId ?? (await archivedRow(c, holder.id))?.taskId], [old.task.id, old.task.id]);
      await c.bootAfter(holder.id, before[holder.id], { timeoutMs: 60000 });
      const failedEvent = await waitFor(async () => (await events(c, req, "fleet_resume_failed"))[0] ?? null, { what: "the fleet_resume_failed event of the boot", timeoutMs: 70000 });
      c.eq("the one failure the boot filed names the third worker only, not the exited worker held back by the claim", (failedEvent.detail?.failed ?? []).map((x) => x.sessionId), [broken.id]);
      c.eq("the held-back worker is not live, has no new engine, and no entry failure was filed for it", [await stateOf(c, old.id) !== "live", c.bootCount(old.id), (await events(c, req, "fleet_resume_entry_failed")).filter((e) => e.workerSessionId === old.id).length], [true, before[old.id], 0]);
      c.eq("the worker that held the task is live again", await stateOf(c, holder.id), "live");
    }),

  own("db-task-claim-crash-recovery-skips-a-worker-whose-task-another-recovered-worker-holds-and-counts-it-neither-recovered-nor-failed", "after a hard kill the crash recovery resumes one of two workers of the same task and skips the other, and the manager's crash note counts the pair as one recovered worker and only the worker that truly failed as 'could not be resumed'",
    ["boot reconcile of crash-orphaned workers", "recoverCrashOrphanedWorkers"], async (c) => {
      const mgr = await c.manager();
      await c.idle(mgr.sess.id);
      const w1 = await c.worker(mgr, { title: "feat(judge): crash claim holder" });
      const w2 = await c.worker(mgr, { title: "feat(judge): crash claim held back" });
      const w3 = await c.worker(mgr, { title: "feat(judge): crash claim real failure" });
      for (const w of [w1, w2, w3]) await c.idle(w.id);
      const crashNotes = () => notesOf(c.promptsOf(mgr.sess.id), "[loom:crash-recovered]");
      const bootsBefore = Object.fromEntries([w1, w2, w3].map((w) => [w.id, c.bootCount(w.id)]));
      c.eq("(setup) the manager has been told nothing about a crash yet", crashNotes().length, 0);
      await c.daemon.killEditStart((db) => {
        db.prepare("UPDATE sessions SET task_id = ? WHERE id = ?").run(w1.task.id, w2.id);
        db.prepare("UPDATE sessions SET engine_session_id = 'bogus-id-no-transcript-12345' WHERE id = ?").run(w3.id);
      });
      c.eq("(setup) PLANTED, not a product route: the second worker's row now names the first worker's task", (await c.sessionRow(w2.id) ?? await archivedRow(c, w2.id))?.taskId, w1.task.id);
      const note = await waitFor(() => crashNotes().find((n) => /in-flight worker\(s\)/.test(n)) ?? null, { what: "the manager's crash-recovery summary note", timeoutMs: 90000 });
      const m = /(\d+) of your (\d+) in-flight worker\(s\) were recovered/.exec(note);
      const failedCount = /(\d+) could not be resumed/.exec(note);
      c.eq("the note counts one worker recovered of the three and one failed to resume", [m?.slice(1, 3), failedCount?.[1]], [["1", "3"], "1"]);
      const live = [w1, w2].filter((w) => c.bootCount(w.id) > bootsBefore[w.id]);
      c.eq("exactly one of the two workers of the shared task got a new engine", live.length, 1);
      const held = [w1, w2].find((w) => !live.includes(w));
      c.eq("the other one is not live and was never told it was recovered", [await stateOf(c, held.id) !== "live", notesOf(c.promptsOf(held.id), "[loom:crash-recovered]").length], [true, 0]);
      c.eq("the recovered one was told it was recovered", notesOf(c.promptsOf(live[0].id), "[loom:crash-recovered]").length, 1);
    }),
];
