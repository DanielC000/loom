import "./_guard.mjs";
// Card 69b631b8 round 3 — the AUTOMATIC worktree reclaim (periodic sweep + retire-time) must never destroy a worktree
// something still needs. Hermetic: own LOOM_HOME, temp repos, the seam host (no real claude), real git.
//
//   B1  a pty that is still ALIVE protects its worktree even when the row already reads "exited" (auto-retire stamps the row
//       eagerly, then stops the pty up to ~25 s later) — in the protected set AND in gcWorktreeDir's late staleKnowledge guard
//   B2a worker_stop does NOT trigger a reclaim (a stopped worker is meant to be resumed)
//   B2b the sweep never reclaims an exited TASKED worker whose card is open; a taskless worker only once auto-retired or idle >= the constant
//   S1  an automatic removal backs off from a path another removal holds; the GC sweep leaves wedge-tracked paths to the wedge sweep
//   S2  worker_resume / worker_recycle refuse while a removal of that worktree is in flight
//   S3  fail-closed crash-recovery read, restart/crash protection, overlapping tick, resumed-meanwhile, committed reviewer retained
//   N1  every other outcome is counted and NAMED (gc:<outcome>), never silent
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import os from "node:os";

useOwnLoomHome("loom-wgap-home-");
requireHermeticEnv();
// A sandbox HOME: B2b writes a fake engine transcript so a real resume() can succeed without touching the owner's ~/.claude.
const sandboxHome = mkdtempManaged("loom-wgap-hm-");
process.env.USERPROFILE = sandboxHome; process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { normForCompare } = await import("../dist/git/worktrees.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { TASKLESS_WORKTREE_IDLE_RECLAIM_MS } = await import("@loom/shared");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=wgap@loom -c user.name=wgap";
const now = new Date().toISOString();
const base = mkdtempManaged("loom-wgap-fx-");
const repo = path.join(base, "repo");
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# wgap\n"); fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
execSync("git init -q && git config user.email wgap@loom && git config user.name wgap", { cwd: repo });
commitAll(repo, "init", GIT_ID);

const alive = new Set();
class SeamHost extends createSeamHost(PtyHost) { isAlive(id) { return alive.has(id); } }
const db = new Db();
const sessions = new SessionService(db, new SeamHost({
  onEngineSessionId(id, e) { db.setEngineSessionId(id, e); }, onBusy(id, b) { db.setBusy(id, b); }, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
}), new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), worktreeGcSweepIntervalMs: 0 });

const projId = `wgap-${Math.random().toString(36).slice(2, 7)}`;
db.insertProject({ id: projId, name: "WGAP", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 40 } }, createdAt: now, archivedAt: null, reserved: false, repos: [] });
db.insertAgent({ id: "m", projectId: projId, name: "M", startupPrompt: "", position: 0, profileId: null });
db.insertAgent({ id: "w", projectId: projId, name: "W", startupPrompt: "", position: 1, profileId: null });
let n = 0;
const mkTask = () => { const id = `wgap-t${++n}-${projId}`; db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: "backlog", position: n, priority: "p2", repoKey: null, createdAt: now, updatedAt: now }); return id; };
const mgr = sessions.startManager("m");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// the reviewed card: a committed, unmerged branch to fork the reviewers from
const reviewedTask = mkTask();
const reviewed = await sessions.spawnWorker(mgr.id, { taskId: reviewedTask, agentId: "w", kickoffPrompt: "GO" });
fs.writeFileSync(path.join(reviewed.worktreePath, "x.txt"), "c"); commitAll(reviewed.worktreePath, "c", GIT_ID);
db.setProcessState(reviewed.id, "exited"); alive.delete(reviewed.id);
const review = async () => { const r = await sessions.spawnWorker(mgr.id, { agentId: "w", kickoffPrompt: "review", reviewOfTaskId: reviewedTask }); alive.delete(r.id); return r; };
const exitRow = (s) => { db.setProcessState(s.id, "exited"); db.setBusy(s.id, false); };
const autoRetire = (s, reason = "auto_retire:test") => { exitRow(s); db.appendEvent({ id: `ar-${s.id}-${Math.random()}`, ts: new Date().toISOString(), managerSessionId: mgr.id, workerSessionId: s.id, taskId: null, kind: "worker_retired", detail: { reason } }); };
const ageIdle = (s, ms) => db.db.prepare("UPDATE sessions SET last_activity = ? WHERE id = ?").run(new Date(Date.now() - ms).toISOString(), s.id);
const gcCtx = { projectId: projId, worktreeId: "wgap" };
sessions.startWorktreeGcSweeper();

// ---- B1: pty alive, row exited ------------------------------------------------------------------------------------
const b1 = await review(); autoRetire(b1); alive.add(b1.id);
const b1sweep = await sessions.sweepOrphanedWorktreesOnce();
check("B1 sweep: an auto-retired row whose pty is still ALIVE keeps its worktree", fs.existsSync(b1.worktreePath) && (b1sweep?.pruned ?? 1) === 0);
check("B1 ...and the skip is named protected:live", (b1sweep?.skipped["protected:live"] ?? 0) >= 1);
const b1late = await sessions.gcWorktreeDir(repo, b1.worktreePath, gcCtx, { staleKnowledge: true });
check("B1 gcWorktreeDir's late staleKnowledge guard also refuses (reclaimed-by-live-session)", b1late.outcome === "reclaimed-by-live-session" && fs.existsSync(b1.worktreePath));
alive.delete(b1.id);
await sessions.sweepOrphanedWorktreesOnce();
check("B1 control: once the pty is gone the same clean auto-retired worktree IS reclaimed", !fs.existsSync(b1.worktreePath));

// ---- B2a: worker_stop never triggers a reclaim --------------------------------------------------------------------
const b2 = await review();
await sessions.stopWorker(mgr.id, b2.id, "graceful");
await wait(600);
check("B2a worker_stop of a clean taskless worker leaves its worktree (resumable)", fs.existsSync(b2.worktreePath));
// Deterministic: the retire-time reclaim, called DIRECTLY (no wait), declines a worker_stop retirement — it is not an auto-retire.
check("B2a reclaimRetiredTasklessWorktree on a worker_stop retirement returns null and leaves the worktree", (await sessions.reclaimRetiredTasklessWorktree(b2.id, { waitMs: 0 })) === null && fs.existsSync(b2.worktreePath));
const b2sweep = await sessions.sweepOrphanedWorktreesOnce();
check("B2a the sweep leaves a RECENTLY stopped taskless worker too, named taskless-recent", fs.existsSync(b2.worktreePath) && (b2sweep?.skipped["taskless-recent"] ?? 0) >= 1);
ageIdle(b2, TASKLESS_WORKTREE_IDLE_RECLAIM_MS + 60_000);
await sessions.sweepOrphanedWorktreesOnce();
check("B2a control: the same worker idle past the constant IS reclaimed", !fs.existsSync(b2.worktreePath));

// ---- B2b: open card is never reclaimed by the sweep ---------------------------------------------------------------
const t3 = mkTask();
const w3 = await sessions.spawnWorker(mgr.id, { taskId: t3, agentId: "w", kickoffPrompt: "GO" }); alive.delete(w3.id);
await sessions.stopWorker(mgr.id, w3.id, "graceful"); exitRow(w3);
const b3sweep = await sessions.sweepOrphanedWorktreesOnce();
check("B2b a clean exited worker with an OPEN card keeps its worktree through the sweep", fs.existsSync(w3.worktreePath));
check("B2b ...named open-card", (b3sweep?.skipped["open-card"] ?? 0) >= 1);
const eng3 = "11111111-2222-4333-8444-555555555555";
db.setEngineSessionId(w3.id, eng3);
const engDir3 = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(w3.worktreePath)));
fs.mkdirSync(engDir3, { recursive: true }); fs.writeFileSync(path.join(engDir3, `${eng3}.jsonl`), "");
let resumed; try { resumed = await sessions.resumeWorkerForManager(mgr.id, w3.id, { source: "resume_tool" }); } catch (e) { resumed = { thrown: String(e.message) }; }
check("B2b ...so worker_resume SUCCEEDS onto the kept worktree", resumed.resumed === true && fs.existsSync(w3.worktreePath));
alive.delete(w3.id); exitRow(w3);
db.updateTask(t3, { columnKey: "done" });
await sessions.sweepOrphanedWorktreesOnce();
check("B2b control: once the card is terminal the same clean worktree IS reclaimed", !fs.existsSync(w3.worktreePath));

// ---- S1: mutual exclusion + wedge-tracked -------------------------------------------------------------------------
const s1 = await review(); autoRetire(s1);
const key = normForCompare(s1.worktreePath);
sessions.removingWorktreePaths.add(key);
const s1gc = await sessions.gcWorktreeDir(repo, s1.worktreePath, gcCtx, { staleKnowledge: true });
check("S1 an automatic gcWorktreeDir backs off while another removal holds the path", s1gc.outcome === "removal-in-progress" && fs.existsSync(s1.worktreePath));
const s1sweep = await sessions.sweepOrphanedWorktreesOnce();
check("S1/N1 the sweep leaves it and NAMES the outcome (gc:removal-in-progress)", fs.existsSync(s1.worktreePath) && (s1sweep?.skipped["gc:removal-in-progress"] ?? 0) >= 1);
sessions.removingWorktreePaths.delete(key);
await sessions.sweepOrphanedWorktreesOnce();
check("S1 control: with the hold released it is reclaimed", !fs.existsSync(s1.worktreePath));

const s1w = await review(); autoRetire(s1w);
db.recordWorktreeWedgeAttempt(s1w.worktreePath, repo, "test wedge");
const attemptsBefore = db.getWedgedWorktree(s1w.worktreePath)?.attempts;
const s1wsweep = await sessions.sweepOrphanedWorktreesOnce();
check("S1 the GC sweep does NOT re-attempt a wedge-tracked path (the wedge sweep owns its give-up clock)", fs.existsSync(s1w.worktreePath) && db.getWedgedWorktree(s1w.worktreePath)?.attempts === attemptsBefore);
check("S1 ...named wedge-tracked", (s1wsweep?.skipped["wedge-tracked"] ?? 0) >= 1);
db.clearWedgedWorktree(s1w.worktreePath);
await sessions.sweepOrphanedWorktreesOnce();

// ---- S2: resume / recycle refuse while a removal is in flight ------------------------------------------------------
const t6 = mkTask();
const w6 = await sessions.spawnWorker(mgr.id, { taskId: t6, agentId: "w", kickoffPrompt: "GO" }); alive.delete(w6.id);
await sessions.stopWorker(mgr.id, w6.id, "graceful"); exitRow(w6);
db.setEngineSessionId(w6.id, `eng-${w6.id}`);
const key6 = normForCompare(w6.worktreePath);
sessions.removingWorktreePaths.add(key6);
let res6; try { res6 = await sessions.resumeWorkerForManager(mgr.id, w6.id, { source: "resume_tool" }); } catch (e) { res6 = { thrown: String(e.message) }; }
check("S2 worker_resume refuses worktree-removal-in-progress", res6.resumed === false && res6.reason === "worktree-removal-in-progress");
let recycleErr = null;
try { await sessions.recycleWorker(mgr.id, w6.id, "handoff"); } catch (e) { recycleErr = e; }
check("S2 worker_recycle refuses while the worktree is being reclaimed", !!recycleErr && /being reclaimed/.test(String(recycleErr.message)));
sessions.removingWorktreePaths.delete(key6);

// ---- S3: fail-closed, protection, overlap, resumed-meanwhile, committed reviewer ----------------------------------
const s3a = await review(); autoRetire(s3a);
const origList = db.listWorkerSessionIdsWithEventKind.bind(db);
db.listWorkerSessionIdsWithEventKind = () => { throw new Error("injected crash-recovery read failure"); };
const failClosed = await sessions.sweepOrphanedWorktreesOnce();
check("S3 a crash-recovery protection read error skips the whole tick (null) and removes nothing", failClosed === null && fs.existsSync(s3a.worktreePath));
db.setEngineSessionId(s3a.id, `eng-${s3a.id}`);
db.listWorkerSessionIdsWithEventKind = () => [s3a.id];
const prot = await sessions.sweepOrphanedWorktreesOnce();
check("S3 a crash-recovery-eligible session's worktree is protected in a sweep, named", fs.existsSync(s3a.worktreePath) && (prot?.skipped["protected:restart-or-crash-recovery"] ?? 0) >= 1);
db.listWorkerSessionIdsWithEventKind = origList;
const p1 = sessions.sweepOrphanedWorktreesOnce(); const p2 = sessions.sweepOrphanedWorktreesOnce();
check("S3 an overlapping tick is dropped (null), the running one completes", (await p2) === null && (await p1) !== null);
check("S3 control: with protection lifted the worktree is reclaimed", !fs.existsSync(s3a.worktreePath));

const s3d = await review(); autoRetire(s3d); alive.add(s3d.id);
const pending = sessions.reclaimRetiredTasklessWorktree(s3d.id, { waitMs: 4000 });
await wait(400);
db.appendEvent({ id: `lift-${s3d.id}`, ts: new Date().toISOString(), managerSessionId: mgr.id, workerSessionId: s3d.id, taskId: null, kind: "worker_retirement_lifted", detail: {} });
alive.delete(s3d.id);
check("S3 a worker resumed while the retire-time reclaim waited is re-checked and left alone (null)", (await pending) === null && fs.existsSync(s3d.worktreePath));

const s3e = await review(); fs.writeFileSync(path.join(s3e.worktreePath, "y.txt"), "work"); commitAll(s3e.worktreePath, "reviewer commit", GIT_ID); autoRetire(s3e);
const s3esweep = await sessions.sweepOrphanedWorktreesOnce();
check("S3 a taskless reviewer with a COMMIT past its reviewBaseSha is retained and counted kept", fs.existsSync(s3e.worktreePath) && (s3esweep?.kept ?? 0) >= 1);

sessions.stopWorktreeGcSweeper();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
