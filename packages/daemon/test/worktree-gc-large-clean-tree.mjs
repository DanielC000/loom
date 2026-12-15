import "./_guard.mjs";
// Card 69b631b8, round 2 — a big CLEAN source tree must not read as an INCONCLUSIVE nested-repo scan.
// Real specimen: 156 boot-log lines "nested-repo scan ... INCONCLUSIVE (truncated ...) ... Worktree RETAINED" for secondary-repo
// worktrees, because findNestedGitRepos spent its 20k budget on every FILE (a source tree with tens of thousands of tracked
// files exhausts it with no nested clone anywhere), so the reclaim guard blocked the whole backlog.
//
// Proves: (1) 30k files in 30 dirs scan clean (not truncated); (2) a nested clone is still found; (3) a genuinely over-budget
// DIRECTORY count still fails safe (truncated); (4) a junction loop and a junction OUT to a directory holding a clone are never
// followed; (5) `target` and `node_modules` are skipped; (6) end to end, a retired taskless secondary-repo worktree holding
// 30k files + pnpm-shaped node_modules is removed by the retire-time reclaim, and a nested-repo block is NAMED, not silent.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wgl-home-");
requireHermeticEnv();

const { findNestedGitRepos } = await import("../dist/git/worktrees.js");
const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const base = mkdtempManaged("loom-wgl-fx-");
function manyFiles(root, dirs, perDir) {
  for (let d = 0; d < dirs; d++) {
    const dir = path.join(root, `d${d}`); fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perDir; f++) fs.writeFileSync(path.join(dir, `f${f}.txt`), "x");
  }
}

// (1)-(5) the scan itself
const wt = path.join(base, "scan-wt");
manyFiles(path.join(wt, "src"), 21, 1000); // 21,000 files: past the old 20,000-ENTRY cap, nowhere near 20,000 DIRECTORIES
const clean = await findNestedGitRepos(wt);
check("(1) 21,000 files in 21 dirs scan CLEAN: not truncated, no repo", clean.truncated === false && clean.repos.length === 0);

const outside = path.join(base, "outside-with-clone"); fs.mkdirSync(path.join(outside, "clone", ".git"), { recursive: true });
fs.symlinkSync(path.join(wt, "src"), path.join(wt, "src", "d0", "loop"), "junction"); // loops back up
fs.symlinkSync(outside, path.join(wt, "src", "d1", "out"), "junction"); // points OUT at a dir containing a clone
fs.mkdirSync(path.join(wt, "target", "deep", "clone", ".git"), { recursive: true });
fs.mkdirSync(path.join(wt, "node_modules", "pkg", "clone", ".git"), { recursive: true });
const linked = await findNestedGitRepos(wt);
check("(4)/(5) junction loop, junction OUT, `target` and `node_modules` are never followed or counted: still clean", linked.truncated === false && linked.repos.length === 0);

fs.mkdirSync(path.join(wt, "src", "d2", "vendored", ".git"), { recursive: true });
const found = await findNestedGitRepos(wt);
check("(2) a real nested clone is still FOUND", found.repos.length === 1 && found.repos[0].endsWith(path.join("d2", "vendored")));

const wide = path.join(base, "wide-wt"); fs.mkdirSync(wide, { recursive: true });
for (let i = 0; i < 20_050; i++) fs.mkdirSync(path.join(wide, `w${i}`));
const over = await findNestedGitRepos(wide);
check("(3) a genuinely over-budget DIRECTORY count still fails safe (truncated)", over.truncated === true);

// (6) end to end
const GIT_ID = "-c user.email=wgl@loom -c user.name=wgl";
const repoS = path.join(base, "secondary"), repoP = path.join(base, "primary"), store = path.join(base, "store");
for (const repo of [repoP, repoS]) {
  fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "x"); fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\nvendored/\n");
  // the 30k files are TRACKED (a real source tree), so the work check sees a clean tree and only the nested-repo scan decides
  if (repo === repoS) manyFiles(path.join(repo, "src"), 21, 1000);
  execSync("git init -q && git config user.email wgl@loom && git config user.name wgl", { cwd: repo }); commitAll(repo, "init", GIT_ID);
}
fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(path.join(store, "precious.txt"), "x");
const { Db: _Db } = { Db };
class SeamHost extends createSeamHost(PtyHost) { isAlive() { return false; } }
const db = new _Db();
const sessions = new SessionService(db, new SeamHost({
  onEngineSessionId(id, e) { db.setEngineSessionId(id, e); }, onBusy(id, b) { db.setBusy(id, b); }, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
}), new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), worktreeGcSweepIntervalMs: 0 });
const now = new Date().toISOString();
const projId = `wgl-${Math.random().toString(36).slice(2, 7)}`;
db.insertProject({ id: projId, name: "WGL", repoPath: repoP, vaultPath: repoP, config: { orchestration: { maxConcurrentWorkers: 20 } }, createdAt: now, archivedAt: null, reserved: false, repos: [{ key: "secondary", path: repoS }] });
db.insertAgent({ id: "m", projectId: projId, name: "M", startupPrompt: "", position: 0, profileId: null });
db.insertAgent({ id: "w", projectId: projId, name: "W", startupPrompt: "", position: 1, profileId: null });
const reviewed = `wgl-t-${projId}`;
db.insertTask({ id: reviewed, projectId: projId, title: reviewed, body: "", columnKey: "backlog", position: 1, priority: "p2", repoKey: "secondary", createdAt: now, updatedAt: now });
const mgr = sessions.startManager("m");
const rv = await sessions.spawnWorker(mgr.id, { taskId: reviewed, agentId: "w", kickoffPrompt: "GO" });
fs.writeFileSync(path.join(rv.worktreePath, "x.txt"), "c"); commitAll(rv.worktreePath, "c", GIT_ID); db.setProcessState(rv.id, "exited");
sessions.startWorktreeGcSweeper();

async function reviewSpawn(prep) {
  const r = await sessions.spawnWorker(mgr.id, { agentId: "w", kickoffPrompt: "review", reviewOfTaskId: reviewed });
  const d = path.join(r.worktreePath, "node_modules", ".pnpm", "a@1", "node_modules", "a"); fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(store, path.join(r.worktreePath, "node_modules", ".pnpm", "a@1", "node_modules", "store-link"), "junction");
  prep(r.worktreePath);
  return r;
}
const big = await reviewSpawn(() => {});
await sessions.workerReport(big.id, { status: "done", summary: "r", noChanges: true });
for (let i = 0; i < 300 && fs.existsSync(big.worktreePath); i++) await new Promise((res) => setTimeout(res, 100));
check("(6) a retired taskless secondary-repo worktree with 21k tracked files + pnpm node_modules is REMOVED at retirement", !fs.existsSync(big.worktreePath));
check("(6) the junction target (pnpm store) is untouched", fs.existsSync(path.join(store, "precious.txt")));

const withClone = await reviewSpawn((p) => fs.mkdirSync(path.join(p, "vendored", ".git"), { recursive: true }));
await sessions.workerReport(withClone.id, { status: "done", summary: "r", noChanges: true });
let res; for (let i = 0; i < 300 && !res; i++) { await new Promise((r2) => setTimeout(r2, 100)); res = await sessions.reclaimRetiredTasklessWorktree(withClone.id, { waitMs: 0 }); }
check("(6) a worktree with a gitignored nested clone is RETAINED...", fs.existsSync(withClone.worktreePath));
// (the retained-worktrees VIEW lists only worktrees that still hold work; a clean nested-repo-blocked one is named here and in the log line)
check("(6) ...NAMED as nested-repo-blocked:nested-clone-found in the pass result", (res?.skipped["nested-repo-blocked:nested-clone-found"] ?? 0) === 1);

sessions.stopWorktreeGcSweeper();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
