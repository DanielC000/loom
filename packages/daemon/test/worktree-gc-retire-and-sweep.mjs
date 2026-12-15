import "./_guard.mjs";
// Card 69b631b8 — retired/orphaned worktrees in ANY registered repo are reclaimed at retirement and by a periodic
// sweep (boot was the only trigger before), never by following a junction, and never when they hold work.
// Hermetic: own LOOM_HOME, temp primary + secondary repos, the seam host (no real claude), real git, and a pnpm-style
// node_modules (an intra-tree junction + a junction OUT to a fake "store") in every worktree.
//
// Proves (secondary AND primary repo):
//   (1) a taskless review spawn that auto-retires (declared no-op) clean -> removed at retirement; the store is untouched
//   (2) a taskless review spawn retired by worker_stop with an UNCOMMITTED file -> kept AND listed in the retained view
//   (3) a TASKED worker stopped clean is NOT touched by the retire-time reclaim (merge/recycle own it)
//   (4) the periodic sweep removes a clean retired backlog that boot never saw, names what it left (protected:live, protected:parked-open-card)
//   (5) a parked worker whose card is TERMINAL and clean is reclaimed; parked with an OPEN card stays protected (e6277d9c amendment)
//   (6) nothing happens before startWorktreeGcSweeper() armed it (never races boot Pass A/B)
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wgc-home-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=wgc@loom -c user.name=wgc";
const now = new Date().toISOString();
const base = mkdtempManaged("loom-wgc-fx-");
const repoP = path.join(base, "primary"), repoS = path.join(base, "secondary"), store = path.join(base, "pnpm-store");
for (const repo of [repoP, repoS]) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# wgc\n"); fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  execSync("git init -q && git config user.email wgc@loom && git config user.name wgc", { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}
fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(path.join(store, "precious.txt"), "do not delete");
const storeIntact = () => fs.existsSync(path.join(store, "precious.txt"));

class SeamHost extends createSeamHost(PtyHost) { isAlive() { return false; } }
const db = new Db();
const sessions = new SessionService(db, new SeamHost({
  onEngineSessionId(id, e) { db.setEngineSessionId(id, e); }, onBusy(id, b) { db.setBusy(id, b); }, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
}), new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), worktreeGcSweepIntervalMs: 0 });

const projId = `wgc-${Math.random().toString(36).slice(2, 7)}`;
db.insertProject({ id: projId, name: "WGC", repoPath: repoP, vaultPath: repoP, config: { orchestration: { maxConcurrentWorkers: 40 } }, createdAt: now, archivedAt: null, reserved: false, repos: [{ key: "secondary", path: repoS }] });
db.insertAgent({ id: "m", projectId: projId, name: "M", startupPrompt: "", position: 0, profileId: null });
db.insertAgent({ id: "w", projectId: projId, name: "W", startupPrompt: "", position: 1, profileId: null });
let n = 0;
const mkTask = (repoKey) => { const id = `wgc-t${++n}-${projId}`; db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: "backlog", position: n, priority: "p2", repoKey, createdAt: now, updatedAt: now }); return id; };
const mgr = sessions.startManager("m");
function plantNodeModules(wt) {
  const d = path.join(wt, "node_modules", ".pnpm", "a@1", "node_modules", "a"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "index.js"), "x");
  fs.symlinkSync(store, path.join(wt, "node_modules", ".pnpm", "a@1", "node_modules", "store-link"), "junction"); // OUT of the worktree
  fs.symlinkSync(d, path.join(wt, "node_modules", "a"), "junction"); // intra-tree, pnpm shape
}
const retained = async () => (await sessions.getRetainedWorktrees()).entries.map((e) => e.worktreePath);

for (const [label, repoKey] of [["secondary", "secondary"], ["primary", null]]) {
  // the reviewed card: a committed, unmerged branch to fork the reviewer from
  const reviewedTask = mkTask(repoKey);
  const reviewed = await sessions.spawnWorker(mgr.id, { taskId: reviewedTask, agentId: "w", kickoffPrompt: "GO" });
  fs.writeFileSync(path.join(reviewed.worktreePath, "x.txt"), "c"); commitAll(reviewed.worktreePath, "c", GIT_ID);
  db.setProcessState(reviewed.id, "exited");
  const reviewSpawn = async () => {
    const r = await sessions.spawnWorker(mgr.id, { agentId: "w", kickoffPrompt: "review", reviewOfTaskId: reviewedTask });
    plantNodeModules(r.worktreePath);
    return r;
  };

  // (6) before arming, retirement reclaims nothing
  if (label === "secondary") { // the sweeper is armed for the rest of the file once this first iteration arms it
    const early = await reviewSpawn();
    await sessions.workerReport(early.id, { status: "done", summary: "r", noChanges: true });
    check(`[${label}] (6) before the sweeper is armed, retire-time reclaim declines (null) and the dir stays`, (await sessions.reclaimRetiredTasklessWorktree(early.id, { waitMs: 0 })) === null && fs.existsSync(early.worktreePath));
    check(`[${label}] (6) ...and a sweep tick before arming is a no-op (null)`, (await sessions.sweepOrphanedWorktreesOnce()) === null);
    sessions.startWorktreeGcSweeper();
  }

  // (1) clean taskless review spawn, auto-retired -> removed at retirement
  const r1 = await reviewSpawn();
  await sessions.workerReport(r1.id, { status: "done", summary: "r", noChanges: true });
  for (let i = 0; i < 40 && fs.existsSync(r1.worktreePath); i++) await new Promise((res) => setTimeout(res, 100));
  check(`[${label}] (1) clean taskless review spawn is removed at auto-retirement`, !fs.existsSync(r1.worktreePath));
  check(`[${label}] (1) the junction target (pnpm store) is untouched`, storeIntact());

  // (2) auto-retired with an uncommitted file -> kept + listed
  const r2 = await reviewSpawn();
  fs.writeFileSync(path.join(r2.worktreePath, "notes.txt"), "uncommitted");
  await sessions.stopWorker(mgr.id, r2.id, "graceful");
  // worker_stop never triggers the reclaim (card 69b631b8 round 3); seed the AUTO-retire marker to exercise the work check
  db.appendEvent({ id: `ar-${r2.id}`, ts: new Date().toISOString(), managerSessionId: mgr.id, workerSessionId: r2.id, taskId: null, kind: "worker_retired", detail: { reason: "auto_retire:test" } });
  const res2 = await sessions.reclaimRetiredTasklessWorktree(r2.id, { waitMs: 0 });
  check(`[${label}] (2) a retired taskless worktree with an uncommitted file is KEPT`, fs.existsSync(r2.worktreePath) && fs.existsSync(path.join(r2.worktreePath, "notes.txt")));
  check(`[${label}] (2) ...and listed in the retained-worktrees view`, (res2?.kept ?? 0) === 1 && (await retained()).some((p) => path.resolve(p) === path.resolve(r2.worktreePath)));

  // (3) tasked worker stopped clean is not touched by the retire-time reclaim
  const t3 = mkTask(repoKey);
  const w3 = await sessions.spawnWorker(mgr.id, { taskId: t3, agentId: "w", kickoffPrompt: "GO" });
  await sessions.stopWorker(mgr.id, w3.id, "graceful");
  check(`[${label}] (3) a TASKED retired worker is declined by the retire-time reclaim and its worktree stays`, (await sessions.reclaimRetiredTasklessWorktree(w3.id, { waitMs: 0 })) === null && fs.existsSync(w3.worktreePath));

  // (4)+(5) backlog the sweep must find: clean retired taskless, parked+terminal clean, parked+open clean, live
  const b1 = await reviewSpawn(); db.setProcessState(b1.id, "exited"); db.setBusy(b1.id, false);
  db.appendEvent({ id: `r-${b1.id}`, ts: now, managerSessionId: mgr.id, workerSessionId: b1.id, taskId: null, kind: "worker_retired", detail: { reason: "auto_retire:test" } });
  const tTerm = mkTask(repoKey), tOpen = mkTask(repoKey);
  const pTerm = await sessions.spawnWorker(mgr.id, { taskId: tTerm, agentId: "w", kickoffPrompt: "GO" });
  const pOpen = await sessions.spawnWorker(mgr.id, { taskId: tOpen, agentId: "w", kickoffPrompt: "GO" });
  for (const [w, t] of [[pTerm, tTerm], [pOpen, tOpen]]) {
    plantNodeModules(w.worktreePath);
    db.setProcessState(w.id, "exited"); db.setBusy(w.id, false);
    db.appendEvent({ id: `p-${w.id}`, ts: now, managerSessionId: mgr.id, workerSessionId: w.id, taskId: t, kind: "worker_parked", detail: { source: "test" } });
  }
  db.updateTask(tTerm, { columnKey: "done" });
  const live = await reviewSpawn(); // stays 'live' (seam host row), must be skipped by name
  const sweep = await sessions.sweepOrphanedWorktreesOnce();
  check(`[${label}] (4) the periodic sweep ran`, sweep !== null);
  check(`[${label}] (4) it removed the clean retired taskless backlog entry`, !fs.existsSync(b1.worktreePath));
  check(`[${label}] (5) parked + TERMINAL card + clean -> reclaimed`, !fs.existsSync(pTerm.worktreePath));
  check(`[${label}] (5) parked + OPEN card -> still protected and named`, fs.existsSync(pOpen.worktreePath) && (sweep?.skipped["protected:parked-open-card"] ?? 0) >= 1);
  check(`[${label}] (4) a live worker's worktree is untouched and named`, fs.existsSync(live.worktreePath) && (sweep?.skipped["protected:live"] ?? 0) >= 1);
  check(`[${label}] (4) the junction target (pnpm store) is still untouched after the sweep`, storeIntact());
  db.setProcessState(live.id, "exited");
}

sessions.stopWorktreeGcSweeper();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
