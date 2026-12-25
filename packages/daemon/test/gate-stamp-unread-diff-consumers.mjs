import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A gate stamp whose diff could not be read is never "current", and still knows the HEAD it read (card
// 7080d68c): a RED self-check keeps its tip (the interval skip stays refused), a GREEN one on such a stamp
// clears nothing, and a batch refusal says "uncommitted changes", not "HEAD unreadable". REAL git on temp
// repos, an injected `runGate`, and the test-only output limit to make the diff unreadable.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/gate-stamp-unread-diff-consumers.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";
import { awaitTrackedSettle } from "./_settle-tracked-monotonic.mjs";
import { STAMPED_STALENESS } from "./_deploy-staleness-fixture.mjs";

useOwnLoomHome("unread-stamp-home-");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { runBatchedMerge } = await import("../dist/git/batch-merge.js");
const B = await import("../dist/git/bounded.js");
const { nonInteractiveEnv } = await import("../dist/git/writer.js");

let failed = 0;
async function scenario(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack ?? e).split("\n").slice(0, 8).join("\n     ")}`); }
  finally { B.setGitOutputBoundsForTest(); }
}

const now = new Date().toISOString();
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const big = (word) => Array.from({ length: 4000 }, (_, i) => `${word} line ${i}`).join("\n") + "\n";
const unreadableDiffs = () => B.setGitOutputBoundsForTest({ limitBytes: 20_000, logBytes: 1e9 });
function makeRepo() {
  const repo = mkdtempManaged("unread-stamp-repo-");
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "init");
  return repo;
}
async function branchWith(repo, projId, taskId, file) {
  const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, file), "one\n");
  git(worktreePath, "add", file);
  git(worktreePath, "commit", "-qm", `feat(x): add ${file}`);
  return { worktreePath, branch };
}

/** An interval project with one worker; the injected gate is red when `gate.failNext` is set. */
async function fixture(tag) {
  const ids = { projId: `us-${tag}-p`, agentId: `us-${tag}-a`, mgrId: `us-${tag}-m`, workerId: `us-${tag}-w`, taskId: `us-${tag}-t` };
  const repo = makeRepo();
  const db = new Db();
  db.insertProject({ id: ids.projId, name: tag, repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate", mergeGate: "off", mergeGateInterval: 3 } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: ids.agentId, projectId: ids.projId, name: "t", startupPrompt: "", position: 0 });
  const session = (o) => db.insertSession({ projectId: ids.projId, agentId: ids.agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, ...o });
  session({ id: ids.mgrId, cwd: repo, role: "manager" });
  db.insertTask({ id: ids.taskId, projectId: ids.projId, title: `feat(x): ${tag}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const w = await branchWith(repo, ids.projId, ids.taskId, "w.txt");
  session({ id: ids.workerId, cwd: w.worktreePath, role: "worker", parentSessionId: ids.mgrId, taskId: ids.taskId, worktreePath: w.worktreePath, branch: w.branch });
  const gate = { calls: 0, failNext: false, during: null };
  const pty = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
  const sessions = new SessionService(db, pty, new OrchestrationControl(), {
    syncAttachBudgetMs: 60_000, gateOpRetainMs: 0, deployStaleness: STAMPED_STALENESS, reapWorktreeProcesses: async () => ({ killedPids: [] }),
    runGate: async () => {
      gate.calls++;
      gate.during?.(); // runs INSIDE the gate window
      gate.during = null;
      if (gate.failNext) { gate.failNext = false; return { passed: false, failedStep: "test", failedStatus: 1, steps: [] }; }
      return { passed: true, steps: [] };
    },
  });
  const selfCheck = async (red) => {
    gate.failNext = red;
    const r = await sessions.runWorkerGate(ids.workerId);
    assert.ok(r.settled && r.ok, JSON.stringify(r));
    assert.equal(r.value.passed, !red);
    return r.value;
  };
  const confirm = async () => {
    const r = await awaitTrackedSettle(() => sessions.confirmWorkerMergeTracked(ids.mgrId, ids.workerId), { label: "confirm", timeoutMs: 180_000, pendingOps: sessions.pendingOps });
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
  };
  const rows = () => db.listEventsForBranch(w.branch, "worker_gate");
  return { ...w, repo, db, gate, selfCheck, confirm, rows, tip: git(repo, "rev-parse", w.branch) };
}

/** Run `selfCheck` over an uncommitted edit whose diff cannot be read, then throw the edit away. */
async function overUnreadableEdit(f, red) {
  const file = path.join(f.worktreePath, "w.txt");
  fs.writeFileSync(file, big("edit"));
  unreadableDiffs();
  const result = await f.selfCheck(red);
  B.setGitOutputBoundsForTest();
  assert.equal(result.headCurrent, false, "an unread stamp is never current");
  git(f.worktreePath, "checkout", "--", "w.txt");
}

await scenario("a red self-check over an unread diff keeps its tip: the interval skip is refused", async () => {
  const f = await fixture("red");
  await overUnreadableEdit(f, true);
  const red = f.db.listEventsSince(0, 100000).find((e) => e.kind === "worker_gate" && e.detail?.passed === false && e.workerSessionId === "us-red-w");
  assert.equal(red?.detail?.settleHead, f.tip, JSON.stringify(red?.detail));
  assert.equal(red.detail.branch, f.branch);
  const before = f.gate.calls;
  const v = await f.confirm();
  assert.equal(f.gate.calls, before + 1, `the gate ran: ${JSON.stringify(v)}`);
  assert.match(v.redSelfCheckNote ?? "", /REFUSED/);
  f.db.close();
});

await scenario("a green self-check over an unread diff clears no red", async () => {
  const f = await fixture("green");
  await f.selfCheck(true);
  await overUnreadableEdit(f, false);
  const before = f.gate.calls;
  const v = await f.confirm();
  assert.equal(f.gate.calls, before + 1, `the gate ran: ${JSON.stringify(v)}`);
  assert.match(v.redSelfCheckNote ?? "", /REFUSED/);
  f.db.close();
});

await scenario("a green admitted over an unread diff clears no red on the tip it settled on", async () => {
  const f = await fixture("moved");
  await f.selfCheck(true); // red on the tip
  fs.writeFileSync(path.join(f.worktreePath, "later.txt"), "later\n");
  git(f.worktreePath, "add", "later.txt");
  git(f.worktreePath, "commit", "-qm", "feat(x): later");
  fs.writeFileSync(path.join(f.worktreePath, "w.txt"), big("edit"));
  unreadableDiffs();
  // Back to the red tip, clean, while the gate runs: it was admitted on another HEAD.
  f.gate.during = () => { B.setGitOutputBoundsForTest(); git(f.worktreePath, "reset", "--hard", "-q", f.tip); };
  const green = await f.selfCheck(false);
  assert.equal(green.headCurrent, false);
  const before = f.gate.calls;
  const v = await f.confirm();
  assert.equal(f.gate.calls, before + 1, `the gate ran: ${JSON.stringify(v)}`);
  assert.match(v.redSelfCheckNote ?? "", /REFUSED/);
  f.db.close();
});

for (const leg of ["before the gate", "during the gate"]) {
  await scenario(`a batch worktree dirtied ${leg} with an unread diff is refused as uncommitted changes, HEAD verified`, async () => {
    const repo = makeRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const tag = leg.startsWith("before") ? "pre" : "post";
    const c = await branchWith(repo, "us-batch-p", `us-batch-${tag}-c`, "f.txt");
    const batch = await createWorktree(repo, "us-batch-p", `us-batch-${tag}-b`);
    registerForCleanup(batch.worktreePath);
    const dirty = () => { fs.writeFileSync(path.join(batch.worktreePath, "f.txt"), big("dirty")); unreadableDiffs(); };
    let done = false;
    const gitFactory = (p, ms) => {
      const real = B.boundedSimpleGit(p, ms, nonInteractiveEnv());
      return { raw: async (args) => { const out = await real.raw(args); if (leg === "before the gate" && !done && args[0] === "merge-tree") { done = true; dirty(); } return out; } };
    };
    const r = await runBatchedMerge(repo, batch.worktreePath, base, [{ workerSessionId: "w", taskId: "t", branch: c.branch, cutBaseSha: null }],
      async () => { if (leg === "during the gate") dirty(); return { passed: true }; }, { gitFactory });
    assert.equal(r.ok, false);
    assert.equal(r.batchHeadMoved, true, JSON.stringify(r));
    assert.equal(r.headVerified, true, JSON.stringify(r));
    assert.ok(r.reason.includes("[ M] f.txt"), r.reason);
    assert.doesNotMatch(r.reason, /unreadable/);
    if (leg === "before the gate") assert.match(r.reason, /carries uncommitted changes/);
    assert.equal(git(repo, "rev-parse", "HEAD"), base);
  });
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
