import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 6f5a5505 — pins that the raise sites OTHER than the squash/fast-forward ones stamp the raising op's id
// on the quarantine entry, by driving each through the real service layer and then re-calling:
//   U  worker_merge_confirm's pre-gate UNION MERGE (`mergeMainIntoWorktree`, via `unionMergeGitFactory`)
//   L  merge_batch's ASSEMBLY (`landBranchCommitsIndividually`' cherry-pick, via `batchFfGitFactory`)
// Each: the unconfirmed-kill message makes the real raise path run; the entry must name the op, and a
// same-args re-call must carry the raiser's opId (no second op). Dropping `raisingOpId` from the matching
// service.ts deps object leaves the entry's opId unset and the re-call a fresh refusal — i.e. this goes red.
// Not covered: the two later re-union sites (post-gate re-union, admission re-union) — no seam reaches them
// cheaply; they share the same one-line `raisingOpId` threading as U.
//
// Run: 1) build daemon (pnpm build), 2) node test/merge-quarantine-raise-sites-stamp-opid.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
useOwnLoomHome("loom-mqrs-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { clearMergeQuarantine, activeMergeQuarantineFor } = await import("../dist/git/merge-quarantine.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mqrs@loom -c user.name=mqrs";
const now = new Date().toISOString();
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };
const KILL_MSG = (what) => `${what} timed out (git child killed): Abort signal received (process tree not fully confirmed dead)`;

async function setup(tag) {
  const sfx = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const repo = path.join(os.tmpdir(), `loom-mqrs-${sfx}`);
  fs.mkdirSync(repo, { recursive: true }); registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# mqrs\n");
  execSync("git init -q && git config user.email mqrs@loom && git config user.name mqrs && git config core.autocrlf false", { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  const db = new Db();
  const projId = `mqrs-p-${sfx}`, agentId = `mqrs-a-${sfx}`, mgrId = `mqrs-m-${sfx}`;
  db.insertProject({ id: projId, name: "MQRS", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const addWorker = async (name) => {
    const taskId = `mqrs-t-${name}-${sfx}`, workerId = `mqrs-w-${name}-${sfx}`;
    db.insertTask({ id: taskId, projectId: projId, title: `MQRS-${name}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
    registerForCleanup(worktreePath);
    fs.writeFileSync(path.join(worktreePath, `${name}.txt`), `${name}\n`);
    commitAll(worktreePath, `${name}.txt`, GIT_ID);
    db.insertSession({ id: workerId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
    return { workerId, worktreePath, branch };
  };
  return { db, repo, mgrId, addWorker };
}
const passthrough = (repoPath, rawArgs) => execFileSync("git", rawArgs, { cwd: repoPath, encoding: "utf8" });
const argsOf = (args) => (Array.isArray(args[0]) ? args[0] : args);

// ── U: the union-merge raise site ─────────────────────────────────────────────────────────────────────
{
  const { db, repo, mgrId, addWorker } = await setup("u");
  try {
    const w = await addWorker("u");
    // main moves AFTER the cut so the worker's pre-gate union merge really runs `git merge --no-edit`.
    fs.writeFileSync(path.join(repo, "main-moved.txt"), "moved\n");
    commitAll(repo, "main-moved.txt", GIT_ID);
    let gateCalls = 0, merges = 0;
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
      syncAttachBudgetMs: 60_000,
      runGate: async () => { gateCalls++; return { passed: true, steps: [] }; },
      unionMergeGitFactory: (repoPath) => ({
        raw: async (args) => {
          const a = argsOf(args);
          if (a.includes("merge") && a.includes("--no-edit")) { merges++; throw new Error(KILL_MSG("git merge main into worktree")); }
          return passthrough(repoPath, a);
        },
      }),
    });
    const r1 = await sessions.confirmWorkerMergeTracked(mgrId, w.workerId);
    check("(U) the union merge hit the unconfirmed kill and the confirm settled quarantined, before any gate", r1.settled && r1.ok && r1.value.quarantined === true && r1.value.merged === false && gateCalls === 0 && merges === 1);
    check("(U) the latch names THIS confirm's op as its raiser", r1.ok && activeMergeQuarantineFor(repo)?.opId === r1.value.opId && !!r1.value.opId);
    const r2 = await sessions.confirmWorkerMergeTracked(mgrId, w.workerId);
    check("(U) a same-args re-call is answered with the raiser's verdict (same op), not a second union-merge attempt", r2.settled && r2.ok && r2.value.opId === r1.value.opId && merges === 1 && !!r2.cacheHit);
    clearMergeQuarantine(repo);
  } finally { db.close(); }
}

// ── L: the batch ASSEMBLY (landBranchCommitsIndividually) raise site ───────────────────────────────────
{
  const { db, repo, mgrId, addWorker } = await setup("l");
  try {
    const w1 = await addWorker("l1"), w2 = await addWorker("l2");
    let gateCalls = 0, picks = 0;
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
      syncAttachBudgetMs: 60_000, reapWorktreeProcesses: async () => ({ killedPids: [] }),
      runGate: async () => { gateCalls++; return { passed: true, steps: [] }; },
      batchFfGitFactory: (repoPath) => ({
        raw: async (args) => {
          const a = argsOf(args);
          if (a[0] === "cherry-pick" && !a.includes("--abort")) { picks++; throw new Error(KILL_MSG("git cherry-pick")); }
          return passthrough(repoPath, a);
        },
      }),
    });
    const r1 = await sessions.mergeBatchTracked(mgrId, [w1.workerId, w2.workerId]);
    check("(L) the assembly cherry-pick hit the unconfirmed kill: the batch settled quarantined, no gate", r1.settled && r1.ok && r1.value.quarantined === true && gateCalls === 0 && picks >= 1);
    check("(L) the latch names THIS batch op as its raiser", r1.ok && !!r1.value.opId && activeMergeQuarantineFor(repo)?.opId === r1.value.opId);
    const picksBefore = picks;
    const r2 = await sessions.mergeBatchTracked(mgrId, [w1.workerId, w2.workerId]);
    check("(L) a same-args re-call carries the raiser's opId and ran nothing", r2.settled && r2.ok && r2.value.opId === r1.value.opId && picks === picksBefore && !!r2.cacheHit);
    clearMergeQuarantine(repo);
  } finally { db.close(); }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the union-merge and batch-assembly raise sites stamp the raising op's id and a re-call gets its verdict."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
