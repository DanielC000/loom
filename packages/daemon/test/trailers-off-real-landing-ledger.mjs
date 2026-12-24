import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 9635c3de — the WRITER side of the trailers-off ledger fallback, through a REAL landing.
// task-defer-until.mjs case (8) seeds `mainline_landed_commits` by hand (db.recordMainlineLandedCommit), so it
// proves only the READER (getLandedCommitByWorkerBranch); commit-trailers-solo-merge.mjs / -batch-merge.mjs
// prove the landed message has no trailers but never ask whether a card deferred behind that blocker clears.
// This test closes the gap: on a project with orchestration.commitTrailers "off", land a blocker card's
// worker for real (confirmWorkerMergeTracked / mergeBatchTracked — never a hand-written ledger row or a bare
// `git commit`), then assert the landing left a branch-keyed ledger fact AND that a card deferred behind the
// blocker auto-clears through getProjectTask and listProjectTasks.
//
// Scenarios (each its own repo/project):
//   (S1) solo landing, watermark seeded (the stored watermark names the branch; no per-branch trust record is
//        seeded, so this is NOT a trust-established case).
//   (S2) solo landing, FIRST landing on the project: no watermark / trust record exists yet (first sight). Also
//        pins the row's branch ("main"), base (the pre-landing HEAD) and the boundary it seeds.
//   (B1) merge_batch landing of two branches, watermark seeded.
//   (B2) merge_batch landing, first landing (first sight).
//   (N1)/(N2) first-sight solo landing whose HEAD read-back (the one `mergeBranchLocked` does after the squash)
//        shows a DETACHED HEAD / a HEAD moved off the landed sha, injected via the `soloMergeGitFactory` seam:
//        the landing still succeeds but NO row is written, NO boundary is seeded, and the skip is logged —
//        a branch is never invented.
// REAL git, a REAL Db/SessionService, NO claude and NO live daemon.
//
// Run: 1) build (pnpm --filter @loom/daemon build), 2) node packages/daemon/test/trailers-off-real-landing-ledger.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commitAll } from "./_git-commit.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { registerForCleanup, useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { awaitTrackedSettle } from "./_settle-tracked-monotonic.mjs";
process.env.LOOM_CODEX_BIN = path.join(os.tmpdir(), `loom-no-such-codex-bin-${process.pid}`);
useOwnLoomHome("loom-tolg-home-");

requireHermeticEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distUrl = (p) => pathToFileURL(path.join(__dirname, "..", "dist", p)).href;
const { Db } = await import(distUrl("db.js"));
const { SessionService } = await import(distUrl("sessions/service.js"));
const { OrchestrationControl } = await import(distUrl("orchestration/control.js"));
const { createWorktree } = await import(distUrl("git/worktrees.js"));
const { mainlineWatermarkKey } = await import(distUrl("git/mainline-watch.js"));
const { getProjectTask, listProjectTasks, createProjectTask, updateProjectTask } = await import(distUrl("mcp/tasks.js"));

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  -- ${detail}` : ""}`); if (!cond) failures++; };
const IDENT = { GIT_AUTHOR_NAME: "tolg", GIT_AUTHOR_EMAIL: "tolg@loom", GIT_COMMITTER_NAME: "tolg", GIT_COMMITTER_EMAIL: "tolg@loom" };
// The N1/N2 landings run under the `soloMergeGitFactory` seam, which makes the squash commit take its identity
// from the AMBIENT environment (a clean CI runner has none), so provide one for the whole process.
Object.assign(process.env, IDENT);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENT }, stdio: ["ignore", "pipe", "pipe"] }).trim();
const GIT_ID = "-c user.email=tolg@loom -c user.name=tolg";
const now = new Date().toISOString();
const noReap = async () => ({ killedPids: [] });
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };
const GATE_OK = async () => ({ passed: true, steps: [{ step: "gate", durationMs: 1, status: 0 }] });

function makeRepo(tag) {
  const repo = mkdtempManaged(`loom-tolg-repo-${tag}-`);
  fs.writeFileSync(path.join(repo, "README.md"), "# tolg\n");
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "user.email", "tolg@loom"); git(repo, "config", "user.name", "tolg");
  commitAll(repo, "init", GIT_ID);
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return repo;
}

let seq = 0;
function newProject(tag, repo, { seedTrust }) {
  const sfx = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const projId = `tolg-proj-${sfx}`, agentId = `tolg-agent-${sfx}`, mgrId = `tolg-mgr-${sfx}`;
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { syncAttachBudgetMs: 60_000, gateOpRetainMs: 0, reapWorktreeProcesses: noReap, runGate: GATE_OK });
  db.insertProject({ id: projId, name: `TOLG-${tag}`, repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate", commitTrailers: "off" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  // seedTrust:false leaves the project at "first sight" (no mainline watermark/trust record at all); true seeds
  // ONLY the stored watermark (see the header: it is not a per-branch trust record).
  if (seedTrust) db.setMeta(mainlineWatermarkKey(projId, "primary"), JSON.stringify({ branch: "main", sha: git(repo, "rev-parse", "HEAD") }));
  return { db, sessions, projId, agentId, mgrId, repo };
}

async function addWorker(ctx, tag, content) {
  const n = `${tag}${++seq}`;
  const taskId = `tolg-${n}-task`, workerId = `tolg-${n}-wkr`;
  ctx.db.insertTask({ id: taskId, projectId: ctx.projId, title: `feat(test): ${n}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(ctx.repo, ctx.projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, `${n}.ts`), content);
  commitAll(worktreePath, `feat(test): ${n} work`, GIT_ID);
  ctx.db.insertSession({ id: workerId, projectId: ctx.projId, agentId: ctx.agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: ctx.mgrId, taskId, worktreePath, branch });
  return { taskId, workerId, branch };
}

// A card deferred behind `blockerTaskId`; returns its id.
async function deferBehind(ctx, blockerTaskId, label) {
  const dep = createProjectTask(ctx.db, ctx.projId, { title: `feat(test): dependent ${label}` });
  await updateProjectTask(ctx.db, ctx.projId, dep.id, { deferred: true, deferredUntilTaskId: blockerTaskId });
  return dep.id;
}

const trailerFree = (sha, repo) => !/^Loom-[A-Za-z-]+: /m.test(git(repo, "log", "-1", "--format=%B", sha));

// Assertions shared by every scenario, for ONE landed blocker.
async function assertLanded(ctx, label, w, depId, landedSha) {
  check(`${label}: setup control: the landed commit carries NO reserved Loom-* trailer`, trailerFree(landedSha, ctx.repo));
  check(`${label}: the real landing left a branch-keyed ledger fact resolving to the landed sha`,
    ctx.db.getLandedCommitByWorkerBranch(ctx.projId, "primary", w.branch) === landedSha,
    String(ctx.db.getLandedCommitByWorkerBranch(ctx.projId, "primary", w.branch)));
  const got = await getProjectTask(ctx.db, ctx.projId, depId);
  check(`${label}: getProjectTask auto-clears the card deferred behind the landed blocker`, got.deferred === false, JSON.stringify([got.deferred, got.deferredUntilTaskId]));
  const row = (await listProjectTasks(ctx.db, ctx.projId, { includeBody: true })).find((t) => t.id === depId);
  check(`${label}: listProjectTasks reads it cleared too`, row?.deferred === false);
  check(`${label}: the raw row is persisted deferred=false`, ctx.db.getTask(depId).deferred === false);
}

const confirm = (ctx, workerId) => awaitTrackedSettle(() => ctx.sessions.confirmWorkerMergeTracked(ctx.mgrId, workerId, false), { label: "confirmWorkerMergeTracked", timeoutMs: 240_000, pendingOps: ctx.sessions.pendingOps });

// ======================= (S1)/(S2) solo =======================
for (const [tag, seedTrust] of [["S1", true], ["S2", false]]) {
  const repo = makeRepo(tag);
  const ctx = newProject(tag, repo, { seedTrust });
  const w = await addWorker(ctx, tag, `export const ${tag.toLowerCase()} = 1;\n`);
  const depId = await deferBehind(ctx, w.taskId, tag);
  check(`${tag}: POSITIVE CONTROL: the dependent is deferred before the blocker lands`, (await getProjectTask(ctx.db, ctx.projId, depId)).deferred === true);
  const preLandingHead = git(repo, "rev-parse", "HEAD");
  const workerTip = git(repo, "rev-parse", w.branch);
  const r = await confirm(ctx, w.workerId);
  check(`${tag}: setup control: the real confirm settled and landed`, r.settled === true && r.ok && r.value.merged === true, JSON.stringify(r.ok ? r.value : r).slice(0, 300));
  const landedSha = git(repo, "log", "-1", "--format=%H");
  await assertLanded(ctx, tag, w, depId, landedSha);
  // The row itself, not just the branch-keyed lookup (which ignores the `branch` and `base` columns).
  const rows = ctx.db.db.prepare("SELECT branch, base, tip, worker_branch, worker_landed_tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ?").all(ctx.projId, "primary");
  check(`${tag}: exactly one ledger row was written`, rows.length === 1, String(rows.length));
  check(`${tag}: the row is on branch "main", tip = the landed sha, base = the pre-landing HEAD`, rows[0]?.branch === "main" && rows[0]?.tip === landedSha && rows[0]?.base === preLandingHead, JSON.stringify(rows[0]));
  check(`${tag}: the row carries the worker's own branch and landed tip`, rows[0]?.worker_branch === w.branch && rows[0]?.worker_landed_tip === workerTip, JSON.stringify(rows[0]));
  if (!seedTrust) check(`${tag}: the first-sight row seeded the gone-branch boundary at the pre-landing HEAD`, ctx.db.resolveGoneBranchLedgerBoundary(ctx.projId, "primary") === preLandingHead);
  ctx.db.close();
}

// ======================= (B1)/(B2) merge_batch =======================
for (const [tag, seedTrust] of [["B1", true], ["B2", false]]) {
  const repo = makeRepo(tag);
  const ctx = newProject(tag, repo, { seedTrust });
  const wA = await addWorker(ctx, `${tag}a`, `export const ${tag.toLowerCase()}a = 1;\n`);
  const wB = await addWorker(ctx, `${tag}b`, `export const ${tag.toLowerCase()}b = 2;\n`);
  const depA = await deferBehind(ctx, wA.taskId, `${tag}a`);
  const depB = await deferBehind(ctx, wB.taskId, `${tag}b`);
  check(`${tag}: POSITIVE CONTROL: both dependents are deferred before the batch lands`, (await getProjectTask(ctx.db, ctx.projId, depA)).deferred === true && (await getProjectTask(ctx.db, ctx.projId, depB)).deferred === true);
  const r = await awaitTrackedSettle(() => ctx.sessions.mergeBatchTracked(ctx.mgrId, [wA.workerId, wB.workerId]), { label: `mergeBatchTracked (${tag})`, timeoutMs: 240_000, pendingOps: ctx.sessions.pendingOps });
  check(`${tag}: setup control: the real batch landed both branches`, r.settled === true && r.ok && r.value.ok === true && r.value.landed.length === 2, JSON.stringify(r.ok ? r.value : r).slice(0, 300));
  // A batch lands each branch's own commit; the per-branch ledger answer is the commit that branch landed as.
  for (const [w, depId, label] of [[wA, depA, `${tag}a`], [wB, depB, `${tag}b`]]) {
    // The expected sha comes from the batch's own result (never from the ledger being checked, which would be
    // a tautology) and is cross-checked against git: that commit really is on main.
    const landedSha = r.value.landed.find((l) => l.branch === w.branch)?.sha;
    check(`${label}: the batch result names the commit this branch landed as, and it is on main`, typeof landedSha === "string" && landedSha.length > 0 && git(ctx.repo, "merge-base", "--is-ancestor", landedSha, "HEAD") === "");
    if (typeof landedSha === "string") await assertLanded(ctx, label, w, depId, landedSha);
  }
  ctx.db.close();
}

// ======================= (N1)/(N2) first-sight solo, HEAD read-back not vouching for a branch =======================
// `soloMergeGitFactory` wrapper: once the squash `commit` has run, the FIRST `rev-parse HEAD --symbolic-full-name
// HEAD` read (the first-sight branch read-back) is answered with a forged reading; everything else is real git.
const forgeHeadReadback = (mode, state) => {
  let committed = false;
  return (repoPath, blockTimeoutMs) => ({
    raw: async (args) => {
      const { boundedSimpleGit } = await import(distUrl("git/bounded.js"));
      const { nonInteractiveEnv } = await import(distUrl("git/writer.js"));
      const real = boundedSimpleGit(repoPath, blockTimeoutMs, nonInteractiveEnv());
      const out = await real.raw(args);
      if (Array.isArray(args) && args[0] === "commit") committed = true;
      if (committed && !state.forged && Array.isArray(args) && args[0] === "rev-parse" && args[1] === "HEAD" && args[2] === "--symbolic-full-name") {
        state.forged = true;
        const sha = out.split("\n")[0].trim();
        // detached: git's own answer for a detached HEAD is the literal "HEAD"; moved: a named branch, but a different sha.
        return mode === "detached" ? `${sha}\nHEAD\n` : `${"1".repeat(40)}\nrefs/heads/main\n`;
      }
      return out;
    },
  });
};

for (const [tag, mode] of [["N1", "detached"], ["N2", "moved"]]) {
  const repo = makeRepo(tag);
  const ctx = newProject(tag, repo, { seedTrust: false });
  const w = await addWorker(ctx, tag, `export const ${tag.toLowerCase()} = 1;\n`);
  const depId = await deferBehind(ctx, w.taskId, tag);
  const state = { forged: false };
  ctx.sessions.soloMergeGitFactory = forgeHeadReadback(mode, state);
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.map(String).join(" ")); };
  let r;
  try { r = await confirm(ctx, w.workerId); } finally { console.warn = origWarn; ctx.sessions.soloMergeGitFactory = undefined; }
  check(`${tag}: setup control: the seam served its forged HEAD reading`, state.forged === true);
  check(`${tag}: the landing itself still succeeded (the read-back only withholds a row, it never refuses)`, r.settled === true && r.ok && r.value.merged === true, JSON.stringify(r.ok ? r.value : r).slice(0, 300));
  const landedSha = git(repo, "log", "-1", "--format=%H");
  check(`${tag}: the commit really landed on main`, git(repo, "rev-list", "--count", "main") === "2" && git(repo, "log", "-1", "--format=%s", landedSha).includes(tag));
  check(`${tag}: NO ledger row was written (a branch is never invented)`, ctx.db.getGoneBranchLedgerMaxRowId(ctx.projId, "primary") === null && ctx.db.getLandedCommitByWorkerBranch(ctx.projId, "primary", w.branch) === null);
  check(`${tag}: NO gone-branch boundary was seeded`, ctx.db.resolveGoneBranchLedgerBoundary(ctx.projId, "primary") === null);
  check(`${tag}: the skip was logged`, warns.some((l) => /ledger record skipped: no mainline watermark and no verified landed branch/.test(l)), JSON.stringify(warns.slice(0, 3)).slice(0, 300));
  check(`${tag}: so the card deferred behind it does NOT clear (the documented cost of no row)`, (await getProjectTask(ctx.db, ctx.projId, depId)).deferred === true);
  ctx.db.close();
}

console.log(failures === 0
  ? "\n✅ ALL PASS — on a commitTrailers \"off\" project a REAL solo and a REAL batch landing (watermark seeded or first-sight) leave a branch-keyed ledger fact, and a card deferred behind the blocker auto-clears."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
