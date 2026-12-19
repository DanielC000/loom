import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 6f5a5505 — the SOLO twin of batch-merge-quarantine-raiser-verdict-recall.mjs. A worker_merge_confirm
// whose OWN squash step latches the canonical repo into quarantine (an unconfirmed kill on the squash) and
// settles while no caller is inside `attach` must hand its own verdict to a same-args RE-CALL while that
// latch still stands. Before the fix `"quarantined"` is never cached, so the re-call mints a second op that
// is refused at the entry backstop with a fresh opId — the raising op's verdict is lost to the caller.
//
// The unconfirmed kill is reached through the `soloMergeGitFactory` seam: the factory throws the exact
// unconfirmed-tree message `treeDeathUnconfirmed` recognises on the squash call, so `mergeBranchLocked`'s
// REAL raise path runs (and stamps its own opId on the entry).
//   A  re-call (same worker) carries the RAISER's opId, runs no gate, is a cache-style answer.
//   B  a DIFFERENT worker's confirm on the still-quarantined repo is refused with its OWN op.
//   C  after the human clears + resets the residue, the same re-call runs FRESH and merges.
//
// Run: 1) build daemon (pnpm build), 2) node test/merge-confirm-quarantine-raiser-verdict-recall.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
useOwnLoomHome("loom-mcqrv-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { clearMergeQuarantine, activeMergeQuarantineFor } = await import("../dist/git/merge-quarantine.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mcqrv@loom -c user.name=mcqrv";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };

const repo = path.join(os.tmpdir(), `loom-mcqrv-repo-${sfx}`);
fs.mkdirSync(repo, { recursive: true }); registerForCleanup(repo);
fs.writeFileSync(path.join(repo, "README.md"), "# mcqrv\n");
execSync("git init -q && git config user.email mcqrv@loom && git config user.name mcqrv && git config core.autocrlf false", { cwd: repo });
commitAll(repo, "init", GIT_ID);

const db = new Db();
const projId = `mcqrv-p-${sfx}`, agentId = `mcqrv-a-${sfx}`, mgrId = `mcqrv-m-${sfx}`;
db.insertProject({ id: projId, name: "MCQRV", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
async function addWorker(tag) {
  const taskId = `mcqrv-t-${tag}-${sfx}`, workerId = `mcqrv-w-${tag}-${sfx}`;
  db.insertTask({ id: taskId, projectId: projId, title: `MCQRV-${tag}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, `${tag}.txt`), `${tag}\n`);
  commitAll(worktreePath, `${tag}.txt`, GIT_ID);
  db.insertSession({ id: workerId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  return { taskId, workerId, worktreePath, branch };
}

let gateCalls = 0;
let killOnSquash = true;
let releaseGate;
const gateParked = new Promise((r) => { releaseGate = r; });
const soloMergeGitFactory = (repoPath) => ({
  raw: async (args) => {
    const rawArgs = Array.isArray(args[0]) ? args[0] : args;
    if (killOnSquash && rawArgs[0] === "merge" && rawArgs[1] === "--squash") {
      throw new Error("git merge --squash timed out (git child killed): Abort signal received (process tree not fully confirmed dead)");
    }
    return execFileSync("git", rawArgs, { cwd: repoPath, encoding: "utf8" });
  },
});
const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
  syncAttachBudgetMs: 150,
  runGate: async () => { gateCalls++; if (gateCalls === 1) await gateParked; return { passed: true, steps: [] }; },
  soloMergeGitFactory,
});

async function verdictOf(r) {
  if (r.settled) return r.ok ? r.value : { __error: r.error };
  const s = await sessions.pendingOps.awaitSettleByOpId(r.op.opId, 240_000);
  if (!s) return { __unsettled: true };
  return s.ok ? s.value : { __error: s.error };
}

try {
  const w1 = await addWorker("a"), w2 = await addWorker("b");

  const r1 = await sessions.confirmWorkerMergeTracked(mgrId, w1.workerId);
  check("call #1 degraded to a pending handle (no caller is inside attach when the op settles)", r1.settled === false && !!r1.op?.opId);
  const op1 = r1.op.opId;
  releaseGate();
  const settled1 = await sessions.pendingOps.awaitSettleByOpId(op1, 240_000);
  check("the raising op settled (read by opId, not attach) with the typed quarantined refusal", settled1?.ok === true && settled1.value.quarantined === true && settled1.value.merged === false);
  check("precondition: the repo is quarantined, and the latch records THIS op as its raiser", activeMergeQuarantineFor(repo)?.opId === op1);
  check("precondition: the gate ran exactly once", gateCalls === 1);

  const r2 = await sessions.confirmWorkerMergeTracked(mgrId, w1.workerId);
  const v2 = await verdictOf(r2);
  check("(A) the re-call was answered from the raiser's record, not a freshly minted op", r2.settled === true && !r2.freshMint);
  check("(A) the re-call carries the RAISING op's opId", v2.opId === op1);
  check("(A) the re-call is the raiser's typed quarantined verdict, not a thrown error", v2.merged === false && v2.quarantined === true && !v2.__error);
  check("(A) the re-call ran no gate", gateCalls === 1);

  const rB = await sessions.confirmWorkerMergeTracked(mgrId, w2.workerId);
  const vB = await verdictOf(rB);
  check("(B) a DIFFERENT worker's confirm is still refused for the quarantine", vB.merged === false && vB.quarantined === true);
  check("(B) …with its own op, never the raiser's verdict", vB.opId !== op1 && gateCalls === 1);

  // (E) a FOREIGN-lineage manager's same-args re-call is never handed the raiser's verdict.
  const mgr2 = `mcqrv-m2-${sfx}`;
  db.insertSession({ id: mgr2, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  let vE;
  try { const rE = await sessions.confirmWorkerMergeTracked(mgr2, w1.workerId); vE = await verdictOf(rE); vE.__cacheHit = !!rE.cacheHit; }
  catch (e) { vE = { __error: e }; }
  check("(E) a foreign-lineage manager's re-call is refused, never the raiser's verdict", vE.opId !== op1 && !vE.__cacheHit && !(vE.quarantined === true && vE.merged === false && vE.opId === op1));

  clearMergeQuarantine(repo);
  killOnSquash = false;
  execFileSync("git", ["reset", "--hard", "HEAD"], { cwd: repo });
  const rC = await sessions.confirmWorkerMergeTracked(mgrId, w1.workerId);
  const vC = await verdictOf(rC);
  check("(C) after the clear, the same re-call ran a REAL gate (no stale replay)", gateCalls === 2 && rC.cacheHit === undefined);
  check("(C) …and merged", vC.merged === true);

} finally {
  db.close();
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a re-call of a quarantine-raising worker_merge_confirm gets the raiser's own verdict while the latch stands."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
