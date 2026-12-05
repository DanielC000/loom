import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 6f5a5505 — a merge_batch whose OWN operation latches the canonical repo into QUARANTINE and settles
// while NO caller is waiting inside `attach` (the caller was already handed {settled:false, op}) must still
// hand its own settled verdict to a same-args RE-CALL — the tool's documented "re-call to attach" move —
// while the repo is still quarantined. Before the fix, `quarantined` is in NEVER_CACHED_OUTCOMES, so the
// re-call finds nothing to attach to, mints a SECOND op, and that op is refused with the standing
// quarantine text: the raising op's verdict (opId, reason, fallback list) is lost to the caller.
//
// Scenarios (all through `mergeBatchTracked`'s own attach/verdict-cache wrapper):
//   A  raiser settles between two re-calls; re-call #2 (same ids) must carry the RAISER's opId, must not run
//      the gate again, and must not mint a second op.
//   B  a DIFFERENT op (different candidate set) on the same still-quarantined repo is refused with its OWN
//      fresh op — never handed the raiser's verdict.
//   C  once the human clears the quarantine, a same-ids re-call runs FRESH (the pre-existing "a quarantined
//      verdict is never replayed after a clear" contract of batch-merge-quarantined-not-cached.mjs).
//
// Run: 1) build daemon (pnpm build), 2) node test/batch-merge-quarantine-raiser-verdict-recall.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
process.env.LOOM_CODEX_BIN = path.join(os.tmpdir(), `loom-no-such-codex-bin-${Date.now()}-${process.pid}`);
useOwnLoomHome("loom-bmqrv-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { clearMergeQuarantine, activeMergeQuarantineFor } = await import("../dist/git/merge-quarantine.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const IDENT = { GIT_AUTHOR_NAME: "bmqrv", GIT_AUTHOR_EMAIL: "bmqrv@loom", GIT_COMMITTER_NAME: "bmqrv", GIT_COMMITTER_EMAIL: "bmqrv@loom" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENT }, stdio: ["ignore", "pipe", "pipe"] }).trim();
const GIT_ID = "-c user.email=bmqrv@loom -c user.name=bmqrv";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const noReap = async () => ({ killedPids: [] });
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };

const P = { projId: `bmqrv-proj-${sfx}`, agentId: `bmqrv-agent-${sfx}`, mgrId: `bmqrv-mgr-${sfx}`, repo: path.join(os.tmpdir(), `loom-bmqrv-repo-${sfx}`) };
fs.mkdirSync(P.repo, { recursive: true }); registerForCleanup(P.repo);
fs.writeFileSync(path.join(P.repo, "README.md"), "# bmqrv\n");
git(P.repo, "init", "-q"); git(P.repo, "config", "core.autocrlf", "false"); git(P.repo, "config", "user.email", "bmqrv@loom"); git(P.repo, "config", "user.name", "bmqrv");
commitAll(P.repo, "init", GIT_ID);

let gateCalls = 0;
let killOnFastForward = true;
// call #1's gate parks here so the caller degrades to {settled:false} BEFORE the op latches
let releaseGate;
const gateParked = new Promise((r) => { releaseGate = r; });
// The batch's OWN fast-forward hits an unconfirmed kill (the exact message `treeDeathUnconfirmed` recognises),
// so `fastForwardCanonicalMain`'s REAL raise path runs and stamps its own op id on the quarantine entry.
const batchFfGitFactory = (repoPath) => ({
  raw: async (args) => {
    const rawArgs = Array.isArray(args[0]) ? args[0] : args;
    if (killOnFastForward && rawArgs[0] === "merge" && rawArgs.includes("--ff-only")) {
      throw new Error("git merge --ff-only timed out (git child killed): Abort signal received (process tree not fully confirmed dead)");
    }
    return execFileSync("git", rawArgs, { cwd: repoPath, encoding: "utf8" });
  },
});
const db = new Db();
const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
  syncAttachBudgetMs: 150, reapWorktreeProcesses: noReap, batchFfGitFactory,
  runGate: async () => {
    gateCalls++;
    if (gateCalls === 1) await gateParked;
    return { passed: true, steps: [{ step: "gate", durationMs: 1, status: 0 }] };
  },
});
db.insertProject({ id: P.projId, name: "BMQRV", repoPath: P.repo, vaultPath: P.repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: P.agentId, projectId: P.projId, name: "t", startupPrompt: "", position: 0 });
db.insertSession({ id: P.mgrId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: P.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

// A re-call that mints a fresh op may degrade to {settled:false}; read THAT op's verdict by opId (never re-call).
async function verdictOf(r) {
  if (r.settled) return r.ok ? r.value : { __error: r.error };
  const s = await sessions.pendingOps.awaitSettleByOpId(r.op.opId, 240_000);
  if (!s) return { __unsettled: true };
  return s.ok ? s.value : { __error: s.error };
}

async function addWorker(tag) {
  const taskId = `bmqrv-${tag}-task-${sfx}`, workerId = `bmqrv-${tag}-wkr-${sfx}`;
  db.insertTask({ id: taskId, projectId: P.projId, title: `feat(x): change ${tag}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(P.repo, P.projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, `${tag}.txt`), `${tag}\n`);
  commitAll(worktreePath, `feat(x): change ${tag}`, GIT_ID);
  db.insertSession({ id: workerId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: P.mgrId, taskId, worktreePath, branch });
  return { taskId, workerId, worktreePath, branch };
}

try {
  // Created BEFORE any quarantine exists: createWorktree itself refuses on a quarantined repo.
  const w1 = await addWorker("a"), w2 = await addWorker("b"), w3 = await addWorker("c"), w4 = await addWorker("d");
  const baseSha = git(P.repo, "rev-parse", "HEAD");

  // ── call #1: degrades to a pending handle while its gate is parked ────────────────────────────────────
  const r1 = await sessions.mergeBatchTracked(P.mgrId, [w1.workerId, w2.workerId]);
  check("call #1 degraded to a pending handle (the caller is NOT inside attach when the op later settles)", r1.settled === false && !!r1.op?.opId);
  const op1 = r1.op.opId;

  // The op now latches the quarantine and settles with NOBODY awaiting it. Wait for the settle through the
  // read-only by-opId record (never `attach`), so no caller consumes or re-mints anything.
  releaseGate();
  const settled1 = await sessions.pendingOps.awaitSettleByOpId(op1, 240_000);
  check("the raising op settled (read via the by-opId record, not attach)", !!settled1 && settled1.ok === true);
  check("the raising op's own verdict is the typed quarantined refusal", settled1?.ok === true && settled1.value.quarantined === true && settled1.value.opId === op1);
  check("precondition: the repo is quarantined and the latch records THIS op as its raiser", activeMergeQuarantineFor(P.repo)?.opId === op1);
  check("precondition: the gate ran exactly once", gateCalls === 1);

  // ── A: the documented re-call with the SAME args ────────────────────────────────────────────────────
  const r2 = await sessions.mergeBatchTracked(P.mgrId, [w1.workerId, w2.workerId]);
  const v2 = await verdictOf(r2);
  check("(A) the re-call was answered from the raiser's record, not a freshly minted op", r2.settled === true && !r2.freshMint);
  check("(A) the re-call carries the RAISING op's opId — its verdict, not a second op's", v2.opId === op1);
  check("(A) the re-call did not run the gate again", gateCalls === 1);
  check("(A) the re-call carries the raiser's typed quarantined verdict (not a thrown standing-text error)", v2.ok === false && v2.quarantined === true && !v2.__error);

  // ── B: a DIFFERENT op on the same quarantined repo is still refused, with its OWN op ────────────────
  const rB = await sessions.mergeBatchTracked(P.mgrId, [w3.workerId, w4.workerId]);
  const vB = await verdictOf(rB);
  const refusedForQuarantine = (v) => (v.ok === false && v.quarantined === true) || /QUARANTINED/.test(String(v.__error?.message ?? v.__error ?? ""));
  check("(B) a different candidate set is still refused for the quarantine (nothing landed)", refusedForQuarantine(vB));
  check("(B) …and is NOT handed the raiser's verdict", vB.opId !== op1);
  check("(B) the gate never ran for it", gateCalls === 1);

  // ── E: a FOREIGN-lineage manager's same-args re-call is never handed the raiser's verdict ───────────
  const mgr2 = `bmqrv-mgr2-${sfx}`;
  db.insertSession({ id: mgr2, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: P.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const rE = await sessions.mergeBatchTracked(mgr2, [w1.workerId, w2.workerId]);
  const vE = await verdictOf(rE);
  check("(E) a foreign-lineage manager's same-args re-call is refused (not its worker), never the raiser's verdict", vE.ok === false && /not your worker/.test(vE.reason ?? "") && vE.opId !== op1 && !rE.cacheHit);

  // ── C: after the human clears, a same-ids re-call runs FRESH and lands ──────────────────────────────
  clearMergeQuarantine(P.repo);
  killOnFastForward = false;
  const rC = await sessions.mergeBatchTracked(P.mgrId, [w1.workerId, w2.workerId]);
  const vC = await verdictOf(rC);
  check("(C) after the clear, the same-ids re-call ran a REAL gate", gateCalls === 2);
  check("(C) …and landed", vC.ok === true && Array.isArray(vC.landed) && vC.landed.length === 2);
  check("(C) canonical mainline advanced", git(P.repo, "rev-parse", "HEAD") !== baseSha);

} finally {
  db.close();
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a re-call of a quarantine-raising merge_batch gets the raiser's own verdict while the repo stays quarantined."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
