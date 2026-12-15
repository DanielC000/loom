import "./_guard.mjs";
// Card 69b631b8 round 4 — boot Pass B applies the SAME open-card / taskless-recent policy as the sweep, a landed worktree is
// reclaimed from Loom's OWN landing record, two automatic removals never overlap, and resume/recycle never spawn into a worktree
// that is being removed. Hermetic: own LOOM_HOME, temp repo, the seam host (no real claude), real git.
//
//   BOOT   an exited worker with an OPEN card, and a taskless worker active recently, keep their worktree through a boot reconcile;
//          once the card is terminal / the worker has been idle >= the constant, the same worktree IS reclaimed
//   OVERLAP two concurrent staleKnowledge gcWorktreeDir callers on one path (slow nested-repo scan): exactly one removes,
//          the other backs off `removal-in-progress`
//   INFLIGHT resume() and recycleWorker() throw DURING a real in-flight removal (held removeDir); resume() of an already-gone
//          worktree is refused and marks the row dead
//   Q1     terminal task + branch tip == a recorded landed tip (solo ledger row, or batch row) => reclaimed (counted
//          landedByRecordReclaimed); a dirty tree, a tip that moved past the record, a legacy/no record => KEPT
//   SEQ    the newest worker_retired reason is decided by seq, never ts
//   CHAIN  a recycle chain's path is judged by its CURRENT row: a predecessor's old auto-retire does not reclaim a live successor
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wgbl-home-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { TASKLESS_WORKTREE_IDLE_RECLAIM_MS } = await import("@loom/shared");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=wgbl@loom -c user.name=wgbl";
const now = new Date().toISOString();
const base = mkdtempManaged("loom-wgbl-fx-");
const repo = path.join(base, "repo");
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# wgbl\n"); fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
execSync("git init -q && git config user.email wgbl@loom && git config user.name wgbl", { cwd: repo });
commitAll(repo, "init", GIT_ID);

const alive = new Set();
class SeamHost extends createSeamHost(PtyHost) { isAlive(id) { return alive.has(id); } }
const mkHost = () => new SeamHost({
  onEngineSessionId(id, e) { db.setEngineSessionId(id, e); }, onBusy(id, b) { db.setBusy(id, b); }, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const db = new Db();
const sessions = new SessionService(db, mkHost(), new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), worktreeGcSweepIntervalMs: 0 });

// A SECOND service over the same db whose nested-repo scan is slow and whose directory removal can be HELD — the only way to hold
// a removal genuinely in flight (the `removingWorktreePaths` mark lives on the instance doing the removing).
let scanDelayMs = 0;
let removeGate = null; // a promise: while set, removeDir waits on it, so the removal stays in flight
const slow = new SessionService(db, mkHost(), new OrchestrationControl(), {
  reapWorktreeProcesses: async () => ({ killedPids: [] }), worktreeGcSweepIntervalMs: 0,
  findNestedGitRepos: async () => { if (scanDelayMs) await new Promise((r) => setTimeout(r, scanDelayMs)); return { repos: [], truncated: false }; },
  removeDir: async (target) => { if (removeGate) await removeGate; fs.rmSync(target, { recursive: true, force: true }); return { removed: !fs.existsSync(target), killed: false }; },
});

const projId = `wgbl-${Math.random().toString(36).slice(2, 7)}`;
db.insertProject({ id: projId, name: "WGBL", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 40 } }, createdAt: now, archivedAt: null, reserved: false, repos: [] });
db.insertAgent({ id: "m", projectId: projId, name: "M", startupPrompt: "", position: 0, profileId: null });
db.insertAgent({ id: "w", projectId: projId, name: "W", startupPrompt: "", position: 1, profileId: null });
let n = 0;
const mkTask = () => { const id = `wgbl-t${++n}-${projId}`; db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: "backlog", position: n, priority: "p2", repoKey: null, createdAt: now, updatedAt: now }); return id; };
const mgr = sessions.startManager("m");
const exitRow = (s) => { alive.delete(s.id); db.setProcessState(s.id, "exited"); db.setBusy(s.id, false); };
const ageIdle = (s, ms) => db.db.prepare("UPDATE sessions SET last_activity = ? WHERE id = ?").run(new Date(Date.now() - ms).toISOString(), s.id);
const tasked = async () => { const t = mkTask(); const w = await sessions.spawnWorker(mgr.id, { taskId: t, agentId: "w", kickoffPrompt: "GO" }); exitRow(w); return { t, w }; };
const review = async (of) => { const r = await sessions.spawnWorker(mgr.id, { agentId: "w", kickoffPrompt: "review", reviewOfTaskId: of }); exitRow(r); return r; };
const retiredEvent = (s, reason, ts) => db.appendEvent({ id: `rt-${s.id}-${Math.random()}`, ts, managerSessionId: mgr.id, workerSessionId: s.id, taskId: null, kind: "worker_retired", detail: { reason } });
const gcCtx = { projectId: projId, worktreeId: "wgbl" };

// the reviewed card (committed, unmerged branch) that taskless review spawns fork from
const reviewedTask = mkTask();
const reviewed = await sessions.spawnWorker(mgr.id, { taskId: reviewedTask, agentId: "w", kickoffPrompt: "GO" });
fs.writeFileSync(path.join(reviewed.worktreePath, "x.txt"), "c"); commitAll(reviewed.worktreePath, "c", GIT_ID);
exitRow(reviewed);
db.updateTask(reviewedTask, { columnKey: "done" });
// ...its OWN worktree is reclaimed first so it does not muddy the boot counts below
fs.rmSync(reviewed.worktreePath, { recursive: true, force: true }); execSync("git worktree prune", { cwd: repo });

// ---- BOOT: open card kept, then terminal reclaimed ----------------------------------------------------------------------------
const oc = await tasked();
const bootOpen = await sessions.reconcileOrchestrationOnBoot();
check("BOOT an exited worker with an OPEN card keeps its worktree through a boot reconcile", fs.existsSync(oc.w.worktreePath));
check("BOOT ...and prunes nothing for it (worktreesPruned 0)", bootOpen.worktreesPruned === 0);
db.updateTask(oc.t, { columnKey: "done" });
const bootDone = await sessions.reconcileOrchestrationOnBoot();
check("BOOT control: once the card is terminal the same clean worktree IS reclaimed at boot", !fs.existsSync(oc.w.worktreePath) && bootDone.worktreesPruned === 1);

// ---- BOOT: taskless-recent kept, then aged reclaimed --------------------------------------------------------------------------
const tl = await review(reviewedTask);
await sessions.reconcileOrchestrationOnBoot();
check("BOOT a taskless worker active recently keeps its worktree through a boot reconcile", fs.existsSync(tl.worktreePath));
ageIdle(tl, TASKLESS_WORKTREE_IDLE_RECLAIM_MS + 60_000);
const bootAged = await sessions.reconcileOrchestrationOnBoot();
check("BOOT control: the same taskless worker idle past the constant IS reclaimed at boot", !fs.existsSync(tl.worktreePath) && bootAged.worktreesPruned === 1);

sessions.startWorktreeGcSweeper();
slow.startWorktreeGcSweeper();

// ---- OVERLAP: two concurrent staleKnowledge removals of one path ---------------------------------------------------------------
const ov = await review(reviewedTask);
scanDelayMs = 150;
let releaseOv; removeGate = new Promise((r) => { releaseOv = r; });
const callA = slow.gcWorktreeDir(repo, ov.worktreePath, gcCtx, { staleKnowledge: true });
const callB = slow.gcWorktreeDir(repo, ov.worktreePath, gcCtx, { staleKnowledge: true });
// Whichever caller reaches the removal first holds it (removeDir is gated); the other must back off while it is held.
const first = await Promise.race([callA.then((r) => ({ who: "A", r })), callB.then((r) => ({ who: "B", r }))]);
check("OVERLAP the caller that did NOT win the path backs off removal-in-progress while the winner's removal is held", first.r.outcome === "removal-in-progress");
releaseOv(); removeGate = null;
const outcomes = [(await callA).outcome, (await callB).outcome].sort();
check("OVERLAP exactly one caller removed, the other reported removal-in-progress", outcomes.join(",") === "removal-in-progress,removed");
check("OVERLAP the worktree is gone", !fs.existsSync(ov.worktreePath));
scanDelayMs = 0;

// ---- INFLIGHT: resume()/recycleWorker() during a REAL in-flight removal --------------------------------------------------------
const inf = await tasked();
db.setEngineSessionId(inf.w.id, `eng-${inf.w.id}`);
let releaseInf; removeGate = new Promise((r) => { releaseInf = r; });
const removal = slow.gcWorktreeDir(repo, inf.w.worktreePath, gcCtx, { staleKnowledge: true });
// Anchored to the observable event: the removal has marked its path in flight (it is now parked inside the gated removeDir).
for (let i = 0; i < 200 && slow.removingWorktreePaths.size === 0; i++) await new Promise((r) => setTimeout(r, 25));
check("INFLIGHT the removal is observably in flight (path marked)", slow.removingWorktreePaths.size === 1);
let resumeErr = null; try { slow.resume(inf.w.id); } catch (e) { resumeErr = e; }
check("INFLIGHT resume() throws synchronously while the worktree's removal is in flight", !!resumeErr && /being reclaimed/.test(String(resumeErr.message)));
check("INFLIGHT ...and the row is still exited (the refusal came before any spawn)", db.getSession(inf.w.id).processState === "exited");
let recycleErr = null; try { await slow.recycleWorker(mgr.id, inf.w.id, "handoff"); } catch (e) { recycleErr = e; }
check("INFLIGHT recycleWorker() refuses while the worktree's removal is in flight", !!recycleErr && /being reclaimed/.test(String(recycleErr.message)));
releaseInf(); removeGate = null;
check("INFLIGHT the held removal then completes (it was genuinely in flight)", (await removal).outcome === "removed" && !fs.existsSync(inf.w.worktreePath));
let goneErr = null; try { sessions.resume(inf.w.id); } catch (e) { goneErr = e; }
check("INFLIGHT resume() of the now-gone worktree is refused", !!goneErr && /missing|no longer/.test(String(goneErr.message)));
check("INFLIGHT ...and marks the row dead", db.getSession(inf.w.id).resumability === "dead");
let recycleGone = null; const inf2 = await tasked(); fs.rmSync(inf2.w.worktreePath, { recursive: true, force: true });
try { await sessions.recycleWorker(mgr.id, inf2.w.id, "handoff"); } catch (e) { recycleGone = e; }
check("INFLIGHT recycleWorker() refuses a worker whose worktree dir is gone", !!recycleGone && /no longer exists/.test(String(recycleGone.message)));

// ---- Q1: reclaim a landed worktree from Loom's own record ---------------------------------------------------------------------
const tipOf = (wt) => execSync("git rev-parse HEAD", { cwd: wt }).toString().trim();
const landedWorker = async (name) => {
  const x = await tasked();
  fs.writeFileSync(path.join(x.w.worktreePath, `${name}.txt`), name); commitAll(x.w.worktreePath, name, GIT_ID);
  db.updateTask(x.t, { columnKey: "done" });
  return { ...x, tip: tipOf(x.w.worktreePath) };
};
const solo = await landedWorker("solo");
db.recordMainlineLandedCommit(projId, "primary", "main", "a".repeat(40), "b".repeat(40), solo.tip, solo.w.branch);
const batch = await landedWorker("batch");
db.recordBatchLandedWorkerTip(projId, "primary", batch.w.branch, batch.tip, "c".repeat(40));
const dirty = await landedWorker("dirty");
db.recordMainlineLandedCommit(projId, "primary", "main", "d".repeat(40), "b".repeat(40), dirty.tip, dirty.w.branch);
fs.writeFileSync(path.join(dirty.w.worktreePath, "untracked.txt"), "work");
const moved = await landedWorker("moved");
db.recordMainlineLandedCommit(projId, "primary", "main", "e".repeat(40), "b".repeat(40), moved.tip, moved.w.branch);
fs.writeFileSync(path.join(moved.w.worktreePath, "after.txt"), "after"); commitAll(moved.w.worktreePath, "after-landing", GIT_ID);
const norec = await landedWorker("norec");
const legacy = await landedWorker("legacy");
db.recordMainlineLandedCommit(projId, "primary", "main", "f".repeat(40), "b".repeat(40)); // legacy row: NULL worker tip/branch — must never match
const q1Lines = [];
const origLog = console.log;
console.log = (...a) => { q1Lines.push(a.join(" ")); origLog(...a); };
let q1;
try { q1 = await sessions.sweepOrphanedWorktreesOnce(); } finally { console.log = origLog; }
const q1Sweep = q1Lines.find((l) => l.startsWith("[worktree-gc] sweep:")) ?? "";
check("Q1 the printed sweep line carries the landed-by-record count (landed-by-record 2)", /pruned 2, landed-by-record 2, kept /.test(q1Sweep));
check("Q1 a terminal task whose branch tip equals a recorded SOLO landed tip is reclaimed", !fs.existsSync(solo.w.worktreePath));
check("Q1 ...and so is one matching a BATCH landed-tip record", !fs.existsSync(batch.w.worktreePath));
check("Q1 both are counted landedByRecordReclaimed (exactly 2)", q1?.landedByRecordReclaimed === 2);
check("Q1 a landed worktree with an UNTRACKED file is KEPT (dirty tree still wins)", fs.existsSync(dirty.w.worktreePath));
check("Q1 a tip that moved PAST the recorded landed tip is KEPT (commits ahead of the record)", fs.existsSync(moved.w.worktreePath));
check("Q1 a terminal task with commits and NO landing record is KEPT", fs.existsSync(norec.w.worktreePath));
check("Q1 a legacy ledger row (NULL worker tip/branch) never matches: KEPT", fs.existsSync(legacy.w.worktreePath));

// ---- Q1b: boot reconcile exposes the landed-by-record count the boot summary prints ----------------------------------------------
const bootLanded = await landedWorker("bootlanded");
db.recordMainlineLandedCommit(projId, "primary", "main", "9".repeat(40), "b".repeat(40), bootLanded.tip, bootLanded.w.branch);
const bootQ = await sessions.reconcileOrchestrationOnBoot();
check("Q1b boot reconcile reclaims the landed worktree and reports worktreesLandedByRecordReclaimed === 1", !fs.existsSync(bootLanded.w.worktreePath) && bootQ.worktreesLandedByRecordReclaimed === 1);
const bootIndexSrc = fs.readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
check("Q1b the boot summary prints it behind a > 0 gate (dist/index.js text, not behaviour)", /worktreesLandedByRecordReclaimed > 0\)\s*\{\s*console\.log\(`\[boot\] orchestration reconcile: reclaimed \$\{reconciled\.worktreesLandedByRecordReclaimed\}/.test(bootIndexSrc));

// ---- SEQ: the newest retire reason is the highest seq, never the latest ts ------------------------------------------------------
const seqA = await review(reviewedTask);
retiredEvent(seqA, "worker_stop", "2999-01-01T00:00:00.000Z"); // appended FIRST, absurdly late ts
retiredEvent(seqA, "auto_retire:seq", "2000-01-01T00:00:00.000Z"); // appended LAST (highest seq), early ts
check("SEQ getLatestWorkerRetiredReason returns the highest-seq reason, not the latest ts", db.getLatestWorkerRetiredReason(seqA.id) === "auto_retire:seq");
const seqRes = await sessions.reclaimRetiredTasklessWorktree(seqA.id, { waitMs: 0 });
check("SEQ ...so a worker whose NEWEST (by seq) retirement is auto_retire is reclaimed", seqRes !== null && !fs.existsSync(seqA.worktreePath));
const seqB = await review(reviewedTask);
retiredEvent(seqB, "auto_retire:seq", "2999-01-01T00:00:00.000Z");
retiredEvent(seqB, "worker_stop", "2000-01-01T00:00:00.000Z");
check("SEQ control: highest seq worker_stop (early ts) reads worker_stop", db.getLatestWorkerRetiredReason(seqB.id) === "worker_stop");
check("SEQ ...and is NOT reclaimed by the retire-time reclaim (null, worktree kept)", (await sessions.reclaimRetiredTasklessWorktree(seqB.id, { waitMs: 0 })) === null && fs.existsSync(seqB.worktreePath));

// ---- CHAIN: a predecessor's auto-retire does not reclaim a live successor's path ------------------------------------------------
const pred = await review(reviewedTask);
retiredEvent(pred, "auto_retire:chain", new Date().toISOString());
db.insertSession({
  id: `wgbl-succ-${pred.id}`, projectId: projId, agentId: "w", engineSessionId: null, title: null, cwd: pred.worktreePath, processState: "exited", resumability: "unknown",
  busy: false, createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(), lastError: null, role: "worker", parentSessionId: mgr.id, taskId: null,
  // reviewBaseSha MATCHES the predecessor's (a real recycle carries it forward), so a missing consensus can never be what keeps the path.
  worktreePath: pred.worktreePath, branch: pred.branch, reviewBaseSha: pred.reviewBaseSha ?? null, recycledFrom: pred.id,
});
const chain = await sessions.sweepOrphanedWorktreesOnce();
check("CHAIN a recently active successor sharing the path keeps it although its predecessor auto-retired", fs.existsSync(pred.worktreePath));
check("CHAIN ...named taskless-recent", (chain?.skipped["taskless-recent"] ?? 0) >= 1);

sessions.stopWorktreeGcSweeper(); slow.stopWorktreeGcSweeper();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
