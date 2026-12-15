import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card daaf7fc9 — boot-reconcile Pass A's own early-out (`if (alreadyFinalized && !worktreeOnDisk)
// continue`) is a CONJUNCTION: a worker that already has a recorded `merge_done` event but whose worktree
// is STILL ON DISK does NOT skip. ORIGINALLY (pre-e34d475c) it fell through to squash detection and
// called `finalizeMerge` again, which fired `fireCodescapeReingest` UNCONDITIONALLY on every call — this
// REPLAY refired a full-repo codescape reingest with ZERO new commits behind it, observed as a burst of
// near-simultaneous reingest-main calls on a real boot log.
//
// Card e34d475c (see its own record for the full incident) replaced the fall-through MECHANISM: an
// own-row retry like this now takes a lean cleanup-only path (retry the worktree/branch removal, call
// NEITHER `retireWorkerSession` NOR `finalizeMerge`) rather than re-running the full finalize. This test's
// REPLAY case below now proves BOTH fixes at once — zero reingests (daaf7fc9's original fix target, still
// true under the new mechanism) AND zero duplicate `merge_done` (e34d475c's fix — `finalizeMerge`'s own
// unconditional append can no longer fire at all for this case, closing the gap daaf7fc9 explicitly left
// as its own documented, unaudited LEAD).
//
// REAL git on a temp repo (a real `Loom-Worker-Branch` squash trailer, exactly like production), a spy
// CodescapeSupervisor duck-type (network-free, mirrors codescape-lifecycle-hooks.mjs), NO claude and NO
// live daemon — drives `reconcileOrchestrationOnBoot()` directly. Proves:
//   (POSITIVE CONTROL) a worker landed via squash but NEVER YET finalized by Loom (no merge_done at all —
//       the crash-before-finalize shape boot-reconcile-batch-lookup.mjs's scenario (B) also covers) is
//       discovered for the FIRST time by Pass A and fires EXACTLY ONE reingest — proves the instrument
//       (fake.calls.reingest.length) can actually observe a reingest firing, so the replay case's zero
//       below isn't a vacuously-passing check.
//   (REPLAY) a worker that ALREADY has a recorded merge_done AND whose worktree is STILL ON DISK (both
//       conjuncts of the `:` fall-through) is reconciled again by Pass A — the lean cleanup-only retry
//       runs a second time (proven: the worktree is actually removed + branch actually deleted on THIS
//       call, so the fall-through branch was genuinely taken, not skipped) — but fires ZERO additional
//       reingests AND appends ZERO additional merge_done events (card e34d475c).
//   (IDEMPOTENT) a third reconcile over the now-fully-reconciled worker fires zero more reingests either
//       (the ordinary `alreadyFinalized && !worktreeOnDisk` early-out, unaffected by this card).
// Run: 1) build daemon, 2) node test/codescape-reingest-replay-guard.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { commitAll } from "./_git-commit.mjs";

const tmpHome = path.join(os.tmpdir(), `loom-crrg-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
process.env.LOOM_DEV = "1";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.LOOM_CODESCAPE_BIN = path.join(__dirname, "fixtures", "fake-codescape-cli.mjs");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { resolveCodescapeProjectId } = await import("../dist/codescape/manifest.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=crrg@loom -c user.name=crrg";
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function initRepo(repo, readme) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), readme);
  execSync(`git init -q && git config user.email crrg@loom && git config user.name crrg`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}

// ADDITIVE (both fixtures below share ONE homeDir/manifest, mirroring a real codescape install that has
// ingested more than one project) — a naive overwrite would silently drop an earlier call's entry.
function seedManifest(homeDir, repo, codescapeId) {
  const p = path.join(homeDir, ".codescape", "projects", "index.json");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const existing = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) : { version: 1, projects: [] };
  existing.projects.push({ id: codescapeId, name: "t", path: repo, lastIngested: now, graphPath: "/x/graph.json" });
  fs.writeFileSync(p, JSON.stringify(existing));
}

// A spy CodescapeSupervisor duck-type — only reingestMain is exercised by this test's paths (Pass A never
// registers/drops a worktree), but the other two are stubbed so the duck-type stays complete.
function makeFakeCodescape(homeDir) {
  const calls = { register: [], reingest: [], drop: [] };
  return {
    calls,
    getHomeDir: () => homeDir,
    resolveProjectId: (repoPath) => resolveCodescapeProjectId(repoPath, homeDir),
    async registerWorktree(projectId, info) { calls.register.push({ projectId, ...info }); return { ok: true }; },
    async reingestMain(projectId) { calls.reingest.push({ projectId }); return { ok: true }; },
    async dropWorktree(projectId, worktreeId) { calls.drop.push({ projectId, worktreeId }); return { ok: true }; },
  };
}

function seedProjectAndTask(db, p) {
  db.insertProject({ id: p.projId, name: "CRRG", repoPath: p.repo, vaultPath: p.repo, config: { codescape: { enabled: true } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: p.taskId, projectId: p.projId, title: "CRRG-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: p.mgrId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
}

function seedWorker(db, p) {
  db.insertSession({ id: p.workerId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: p.mgrId, taskId: p.taskId, worktreePath: p.worktreePath, branch: p.branch });
}

// Lands a REAL squash commit carrying the deterministic `Loom-Worker-Branch:` trailer — the exact marker
// Pass A's findLandedSquashCommit(ViaMap) key on — without ever routing through Loom's own mergeBranch/
// finalizeMerge (mirrors boot-reconcile-batch-lookup.mjs's scenario (B): this is what "landed but Loom
// hasn't finalized it yet" looks like on disk).
async function landSquashWithoutFinalizing(p) {
  initRepo(p.repo, "# crrg\n");
  const { worktreePath, branch } = await createWorktree(p.repo, p.projId, p.taskId);
  fs.writeFileSync(path.join(worktreePath, "feat.txt"), "landed work\n");
  commitAll(worktreePath, "feat", GIT_ID);
  execSync(`git ${GIT_ID} merge --squash ${branch} && git ${GIT_ID} commit -q -m "CRRG-TASK" -m "Loom-Worker-Branch: ${branch}"`, { cwd: p.repo });
  p.worktreePath = worktreePath;
  p.branch = branch;
}

const homeDir = path.join(tmpHome, `crrg-home-${sfx}`);
const codescapeId = `crrg-codescape-${sfx}`;
const fake = makeFakeCodescape(homeDir);
const db = new Db();
const sessions = new SessionService(db, { isAlive: () => false }, new OrchestrationControl(), { codescape: fake });

const F = { projId: `crrg-fresh-proj-${sfx}`, agentId: `crrg-fresh-top-${sfx}`, taskId: `crrg-fresh-task-${sfx}`, mgrId: `crrg-fresh-mgr-${sfx}`, workerId: `crrg-fresh-wkr-${sfx}`, repo: path.join(os.tmpdir(), `loom-crrg-fresh-${sfx}`) };
const R = { projId: `crrg-replay-proj-${sfx}`, agentId: `crrg-replay-top-${sfx}`, taskId: `crrg-replay-task-${sfx}`, mgrId: `crrg-replay-mgr-${sfx}`, workerId: `crrg-replay-wkr-${sfx}`, repo: path.join(os.tmpdir(), `loom-crrg-replay-${sfx}`) };

try {
  seedManifest(homeDir, F.repo, `${codescapeId}-fresh`);
  seedManifest(homeDir, R.repo, `${codescapeId}-replay`);

  // ===================== POSITIVE CONTROL: a genuinely never-finalized landed worker fires ONE reingest =====================
  await landSquashWithoutFinalizing(F);
  seedProjectAndTask(db, F);
  seedWorker(db, F);
  check("(fresh-pre) landed HEAD carries the Loom-Worker-Branch trailer", git(F.repo, "log -1 --format=%b").includes(`Loom-Worker-Branch: ${F.branch}`));
  check("(fresh-pre) worktree present", fs.existsSync(F.worktreePath));
  check("(fresh-pre) no merge_done recorded yet", db.listEventsForWorker(F.workerId).filter((e) => e.kind === "merge_done").length === 0);

  const rFresh = await sessions.reconcileOrchestrationOnBoot();
  check("(fresh) Pass A finalized the never-before-seen landed worker", rFresh.mergesFinished === 1);
  check("(fresh) POSITIVE CONTROL: exactly ONE reingest fired for genuinely new work", fake.calls.reingest.length === 1);
  check("(fresh) merge_done recorded exactly once", db.listEventsForWorker(F.workerId).filter((e) => e.kind === "merge_done").length === 1);
  check("(fresh) worktree removed", !fs.existsSync(F.worktreePath));
  check("(fresh) branch deleted", git(F.repo, `branch --list ${F.branch}`) === "");

  // ===================== REPLAY: already-finalized (merge_done recorded) + worktree STILL ON DISK =====================
  // Both conjuncts of the `:` fall-through: `alreadyFinalized` true AND worktree on disk — the ONE
  // combination that does NOT hit Pass A's `alreadyFinalized && !worktreeOnDisk` early-out `continue`, so
  // it falls through to the lean cleanup-only retry (card e34d475c) instead of the early-out.
  await landSquashWithoutFinalizing(R);
  seedProjectAndTask(db, R);
  seedWorker(db, R);
  // A fresh timestamp (not the module-load `now` constant, which always predates
  // landSquashWithoutFinalizing's real git commit) — `detail.branch` is what card e34d475c's scoped
  // `alreadyFinalized` check actually keys on, not the timestamp, but a real-looking event is kept
  // regardless so this fixture stays representative of a genuine prior finalize.
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: R.mgrId, workerSessionId: R.workerId, taskId: R.taskId, kind: "merge_done", detail: { branch: R.branch, repoKey: null } });
  check("(replay-pre) landed HEAD carries the Loom-Worker-Branch trailer", git(R.repo, "log -1 --format=%b").includes(`Loom-Worker-Branch: ${R.branch}`));
  check("(replay-pre) worktree STILL ON DISK (retained, not yet GC'd)", fs.existsSync(R.worktreePath));
  check("(replay-pre) merge_done ALREADY recorded (alreadyFinalized true)", db.listEventsForWorker(R.workerId).filter((e) => e.kind === "merge_done").length === 1);
  const reingestCountBeforeReplay = fake.calls.reingest.length;

  const rReplay = await sessions.reconcileOrchestrationOnBoot();
  check("(replay) Pass A took the fall-through branch, NOT the early-out (the lean cleanup-only retry genuinely ran: worktree now removed)", !fs.existsSync(R.worktreePath));
  check("(replay) branch genuinely deleted this time (proves the retry really executed, not skipped)", git(R.repo, `branch --list ${R.branch}`) === "");
  check("(replay) Pass A does NOT count a cleanup-only retry as a freshly finished merge (card e34d475c)", rReplay.mergesFinished === 0);
  check("(replay) THE FIX: ZERO additional reingests fired for a replay with zero new commits behind it", fake.calls.reingest.length === reingestCountBeforeReplay);
  // Card e34d475c closed daaf7fc9's own documented LEAD: the lean cleanup-only path calls NEITHER
  // `retireWorkerSession` NOR `finalizeMerge`, so `finalizeMerge`'s unconditional merge_done append can
  // no longer fire for this case at all — exactly 1 (the pre-seeded one), never duplicated.
  check("(replay) merge_done is NOT duplicated by the replay (still exactly 1 — card e34d475c)",
    db.listEventsForWorker(R.workerId).filter((e) => e.kind === "merge_done").length === 1);
  check("(replay) worker_retired was NOT filed by the cleanup-only retry (card e34d475c)",
    db.listEventsForWorker(R.workerId).every((e) => e.kind !== "worker_retired"));

  // ===================== IDEMPOTENT: a third reconcile (now fully reconciled) fires zero more either =====================
  const reingestCountBeforeThird = fake.calls.reingest.length;
  const rThird = await sessions.reconcileOrchestrationOnBoot();
  check("(idempotent) third reconcile finishes 0 merges (ordinary alreadyFinalized && !worktreeOnDisk early-out)", rThird.mergesFinished === 0);
  check("(idempotent) zero further reingests", fake.calls.reingest.length === reingestCountBeforeThird);
} finally {
  db.close();
  for (const p of [F, R]) {
    try { if (p.worktreePath) fs.rmSync(p.worktreePath, { recursive: true, force: true }); } catch { /* best-effort */ }
    try { fs.rmSync(p.repo, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  delete process.env.LOOM_DEV;
  delete process.env.LOOM_CODESCAPE_BIN;
}

console.log(failures === 0
  ? "\n✅ ALL PASS — card daaf7fc9: boot-reconcile Pass A's `alreadyFinalized && !worktreeOnDisk` early-out is a conjunction, so an already-finalized merge whose worktree is still on disk falls through to a cleanup-only retry (card e34d475c) instead of the early-out; a POSITIVE CONTROL proves the reingest-counting instrument can observe a real fire (exactly one, for genuinely new work), then the REPLAY case proves the retry genuinely re-ran (worktree/branch actually cleaned up on this call) while firing ZERO additional codescape reingests AND appending ZERO additional merge_done/worker_retired events (e34d475c closing daaf7fc9's own documented LEAD), and a third reconcile stays at zero (ordinary idempotent early-out, unaffected)."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
