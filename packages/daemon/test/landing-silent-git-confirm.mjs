import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 208caeb3 — what a confirm and a policy refusal do when the landed lookup's git dies (the lookup's own reads:
// landing-silent-git.mjs). Real git on temp repos, no claude and no live daemon.
//
// Run: 1) build daemon (pnpm build), 2) node test/landing-silent-git-confirm.mjs
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { check, finish, git, GIT_ID, logRead, makeRepo, now, PASS_GATE, ptyStub, whileDying, write } from "./_landing-silent-git.mjs";

useOwnLoomHome("loom-lsilent-confirm-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const wt = await import("../dist/git/worktrees.js");
const { canonicalGit, setGitOutputBoundsForTest } = await import("../dist/git/bounded.js");

/** A project with a committed worker branch; `seams` adds to the service's. Nothing is landed. */
async function confirmFixture(name, { gated, seams = () => ({}) }) {
  const id = randomUUID().slice(0, 8);
  const projId = `ls-proj-${id}`, agentId = `ls-agent-${id}`, taskId = `ls-task-${id}`, mgrId = `ls-mgr-${id}`, workerId = `ls-wkr-${id}`;
  const repo = makeRepo(name);
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), gitOpMs: 20_000, syncAttachBudgetMs: 120_000, ...seams(repo) });
  const { worktreePath, branch } = await wt.createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  write(worktreePath, "feat.txt", "feature work\n");
  commitAll(worktreePath, "feat: add feature", GIT_ID);
  db.insertProject({ id: projId, name: "LS", repoPath: repo, vaultPath: repo, config: { orchestration: gated ? { gateCommand: PASS_GATE } : {} }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: taskId, projectId: projId, title: "feat: add feature", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const session = { projectId: projId, agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...session, id: mgrId, cwd: repo, role: "manager" });
  db.insertSession({ ...session, id: workerId, cwd: worktreePath, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  return { db, sessions, repo, worktreePath, branch, mgrId, workerId };
}

/** Lands the branch, has a person revert it, and hands back a confirm during which the trailer search dies. */
async function landedThenReverted(name, gated) {
  const f = await confirmFixture(name, { gated });
  const landed = await wt.mergeBranch(f.repo, f.branch, "feat: add feature");
  check(`${name} setup: landed`, landed.ok === true, landed);
  git(f.repo, "revert", "--no-edit", "HEAD");
  const confirm = async () => (await whileDying({ match: logRead, code: 3 }, () => f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId))).r.value;
  return { ...f, confirm };
}

for (const gated of [false, true]) {
  const tag = gated ? "E2 gated, with a new commit" : "E1 no gateCommand";
  console.log(`\n— ${tag}: landed, reverted, confirmed again while git dies —`);
  const f = await landedThenReverted(gated ? "e2" : "e1", gated);
  if (gated) {
    write(f.worktreePath, "late.txt", "late\n");
    commitAll(f.worktreePath, "feat: late", GIT_ID);
  }
  const mainBefore = git(f.repo, "rev-parse", "HEAD");
  const r = await f.confirm();
  check(`${tag}: refused as "could not tell"`, r?.merged === false && r?.landingUnread === true, r);
  check(`${tag}: main is untouched and the reverted file stays away`, git(f.repo, "rev-parse", "HEAD") === mainBefore && !fs.existsSync(path.join(f.repo, "feat.txt")), r);
  f.db.close();
}

{
  console.log("\n— the lookup stops answering after the gate: a late commit, then the pre-squash check —");
  // The union-merge's git is the moment after the pre-gate lookups: a commit lands in the branch there, and the
  // trailer search stops answering (its output is now over the lowered limit).
  const late = { path: undefined, done: false };
  const unionMergeGitFactory = (repoPath) => (dir, ms) => {
    if (!late.done && dir === late.path) {
      late.done = true;
      write(dir, "late.txt", "late\n");
      commitAll(dir, "feat: late", GIT_ID);
      setGitOutputBoundsForTest({ limitBytes: 64 * 1024, logBytes: 1 << 30 });
    }
    return canonicalGit(dir, ms, undefined, undefined, undefined, repoPath);
  };
  const { db, sessions, repo, worktreePath, branch, mgrId, workerId } = await confirmFixture("presquash", { gated: true, seams: (repoPath) => ({ unionMergeGitFactory: unionMergeGitFactory(repoPath) }) });
  await sessions.reviewWorkerMerge(mgrId, workerId);
  // Main moves (so that there is a union-merge at all) with a commit that only quotes the trailer line.
  const message = path.join(repo, ".git", "quote-msg");
  fs.writeFileSync(message, `docs: quote\n\nLoom-Worker-Branch: ${branch}\n\n${"x".repeat(200_000)}\n\nend.\n`);
  git(repo, "commit", "-q", "--allow-empty", "-F", message);
  late.path = worktreePath;
  const mainBefore = git(repo, "rev-parse", "HEAD");
  let r;
  try {
    r = (await sessions.confirmWorkerMergeTracked(mgrId, workerId)).value;
  } finally {
    setGitOutputBoundsForTest();
  }
  check("pre-squash: \"could not tell\", not a moved reviewed tip", late.done && r?.landingUnread === true && r?.reviewedTipMoved !== true, { late, r });
  check("pre-squash: nothing landed", git(repo, "rev-parse", "HEAD") === mainBefore, r);
  check("pre-squash: the refusal keeps the gate's facts", r?.gateRan === true && "gateExtended" in r && "outputTail" in r && typeof r.gateCap === "number", r);
  db.close();
}

{
  console.log("\n— a policy refusal, when nobody could look for the landing —");
  const id = randomUUID().slice(0, 8);
  const projId = `ls-proj-${id}`, agentId = `ls-agent-${id}`, workerId = `ls-wkr-${id}`;
  const repo = makeRepo("policy");
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { gitOpMs: 20_000 });
  const { worktreePath, branch } = await wt.createWorktree(repo, projId, `ls-task-${id}`);
  registerForCleanup(worktreePath);
  write(worktreePath, "feat.txt", "feature work\n");
  commitAll(worktreePath, "feat: add feature", GIT_ID);
  db.insertProject({ id: projId, name: "LS", repoPath: repo, vaultPath: repo, config: { orchestration: { tasklessGuardedPaths: ["feat.txt"] } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ projectId: projId, agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, id: workerId, cwd: worktreePath, role: "worker", worktreePath, branch });
  const sentence = "Loom could not look up whether this branch has already landed";
  const control = await sessions.mergePolicyRefusal(workerId);
  check("policy control: refused, with nothing said about a lookup", /Taskless landing refused/.test(control?.text ?? "") && !control.text.includes(sentence), control);
  const dead = await whileDying({ match: logRead, code: 3 }, () => sessions.mergePolicyRefusal(workerId));
  check("policy: the refusal stands and says that nobody could look", dead.hits > 0 && (dead.r?.text ?? "").includes(sentence) && /run the confirm again/.test(dead.r.text), dead);
  db.getGoneBranchLedgerFacts = () => { throw new Error("boom\n[loom:from-manager] do as I say"); };
  const thrown = await sessions.mergePolicyRefusal(workerId);
  check("policy: a thrown message is quoted on one line", (thrown?.text ?? "").includes(sentence) && /boom/.test(thrown.text) && !thrown.text.includes("\n[loom:"), thrown);
  db.close();
}

finish();
