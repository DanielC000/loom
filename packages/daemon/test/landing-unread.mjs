import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 208caeb3 — a landed lookup that could not be read is not "not landed". Real git on temp repos, no
// claude and no live daemon. The failure in (A) and (B) is real: a later commit on main quotes the branch's
// trailer line in a long body, so `git log --grep` prints more than the (lowered) output limit.
//
//   (A) gated: a card lands, a person reverts it on main, the worker is confirmed again and the lookup fails.
//   (B) the same with no gateCommand.
//   (C) solo and batch: a branch with nothing to land and a failing lookup is "could not tell".
//   (D) the content check itself: a non-ASCII name, and a branch with very many files.
//
// Run: 1) build daemon (pnpm build), 2) node test/landing-unread.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-lunread-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const wt = await import("../dist/git/worktrees.js");
const { assembleBatchBranches } = await import("../dist/git/batch-merge.js");
const { canonicalGit, setGitOutputBoundsForTest } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || got === undefined ? "" : `  got: ${JSON.stringify(got).slice(0, 600)}`}`);
  if (!cond) failures++;
};
const GIT_ID = "-c user.email=lu@loom -c user.name=lu";
const git = (cwd, ...args) => execFileSync("git", [...GIT_ID.split(" "), ...args], { cwd, encoding: "utf8" }).trim();
const now = new Date().toISOString();
const PASS_GATE = process.platform === "win32" ? "node -e \"process.exit(0)\"" : "true";
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {}, getPid() { return undefined; } };
const tmp = (name) => {
  const dir = path.join(os.tmpdir(), `loom-lunread-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  registerForCleanup(dir);
  return dir;
};
const SMALL_LIMIT = { limitBytes: 64 * 1024, logBytes: 1 << 30 };
/** The real git, except that the trailer search fails. */
const trailerSearchFails = (repoPath, ms) => {
  const real = canonicalGit(repoPath, ms);
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "raw") {
        return (args) => args.some((a) => String(a).startsWith("--grep=Loom-Worker-Branch"))
          ? Promise.reject(new Error("injected: the trailer search failed"))
          : target.raw(args);
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
};

function makeRepo(name) {
  const repo = tmp(name);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "lu@loom");
  git(repo, "config", "user.name", "lu");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "# lu\n");
  commitAll(repo, "init", GIT_ID);
  return repo;
}

async function fixture(name, { gated, commit = true, seams = {}, reported = false, title = "feat: add feature" }) {
  const id = randomUUID().slice(0, 8);
  const projId = `lu-proj-${id}`, agentId = `lu-agent-${id}`, taskId = `lu-task-${id}`, mgrId = `lu-mgr-${id}`, workerId = `lu-wkr-${id}`;
  const repo = makeRepo(name);
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
    reapWorktreeProcesses: async () => ({ killedPids: [] }), gitOpMs: 20_000, syncAttachBudgetMs: 120_000, ...seams,
  });
  const { worktreePath, branch } = await wt.createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  if (commit) {
    fs.writeFileSync(path.join(worktreePath, "feat.txt"), "feature work\n");
    commitAll(worktreePath, "feat: add feature", GIT_ID);
  }
  db.insertProject({ id: projId, name: "LU", repoPath: repo, vaultPath: repo, config: { orchestration: gated ? { gateCommand: PASS_GATE } : {} }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: taskId, projectId: projId, title, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const session = { projectId: projId, agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...session, id: mgrId, cwd: repo, role: "manager" });
  db.insertSession({ ...session, id: workerId, cwd: worktreePath, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  if (reported) db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId, kind: "worker_report", detail: { status: "done" } });
  const confirm = async () => {
    const attached = await sessions.confirmWorkerMergeTracked(mgrId, workerId);
    if (!attached.settled || !attached.ok) throw new Error(`the confirm did not settle: ${JSON.stringify(attached)}`);
    return { ...attached.value, opId: attached.value.opId, cacheHit: attached.cacheHit };
  };
  const rejections = () => db.listEventsForWorker(workerId).filter((e) => e.kind === "merge_rejected").map((e) => e.detail?.reason);
  const review = () => sessions.reviewWorkerMerge(mgrId, workerId);
  return { db, repo, worktreePath, branch, confirm, rejections, review };
}

/** Makes the branch's landed lookup unreadable while `act` runs (see the file header). */
async function withUnreadableLookup(f, act) {
  const message = path.join(f.repo, ".git", "quote-msg");
  fs.writeFileSync(message, `docs: quote\n\nLoom-Worker-Branch: ${f.branch}\n\n${"x".repeat(200_000)}\n\nend.\n`);
  git(f.repo, "commit", "-q", "--allow-empty", "-F", message);
  setGitOutputBoundsForTest(SMALL_LIMIT);
  try {
    return await act();
  } finally {
    setGitOutputBoundsForTest();
  }
}

{
  console.log("\n— the reviewed tip moved, and the lookup fails —");
  const f = await fixture("tip", { gated: true });
  await f.review();
  fs.writeFileSync(path.join(f.worktreePath, "late.txt"), "late\n");
  commitAll(f.worktreePath, "feat: late", GIT_ID);
  const r = await withUnreadableLookup(f, f.confirm);
  check("(tip) \"could not tell\", not a verdict that the branch moved past its review", r.landingUnread === true && r.reviewedTipMoved !== true, r);
  const after = await f.confirm();
  check("(tip) control: with the lookup answering, it is refused as a moved reviewed tip", after.reviewedTipMoved === true, after);
  f.db.close();
}

{
  console.log("\n— a title the merge would refuse, and the lookup fails —");
  const f = await fixture("title", { gated: false, title: "feat: add a &amp; b" });
  const r = await withUnreadableLookup(f, f.confirm);
  check("(title) \"could not tell\", not \"retitle the card\" for a branch that may be landed", r.landingUnread === true && !/MERGE-SUBJECT/.test(r.detailText ?? ""), r);
  const after = await f.confirm();
  check("(title) control: with the lookup answering, the title is refused", /MERGE-SUBJECT/.test(after.detailText ?? ""), after);
  f.db.close();
}

for (const gated of [true, false]) {
  const tag = gated ? "(A) gated" : "(B) no gateCommand";
  console.log(`\n— ${tag}: landed, reverted by a person, confirmed again while the lookup fails —`);
  const f = await fixture(gated ? "a" : "b", { gated });
  const landed = await wt.mergeBranch(f.repo, f.branch, "feat: add feature");
  check(`${tag} setup: landed`, landed.ok === true && fs.existsSync(path.join(f.repo, "feat.txt")), landed);
  git(f.repo, "revert", "--no-edit", "HEAD");
  // A commit that only quotes the trailer line: it matches the search and makes its answer long.
  fs.writeFileSync(path.join(f.repo, "notes.txt"), "n\n");
  fs.writeFileSync(path.join(f.repo, ".git", "quote-msg"), `docs: quote\n\nLoom-Worker-Branch: ${f.branch}\n\n${"x".repeat(200_000)}\n\nend.\n`);
  git(f.repo, "add", "notes.txt");
  git(f.repo, "commit", "-q", "-F", path.join(f.repo, ".git", "quote-msg"));
  const mainBefore = git(f.repo, "rev-parse", "HEAD");
  const branchBefore = git(f.repo, "rev-parse", `refs/heads/${f.branch}`);

  setGitOutputBoundsForTest(SMALL_LIMIT);
  let first, second;
  try {
    first = await f.confirm();
    second = await f.confirm();
  } finally {
    setGitOutputBoundsForTest();
  }
  check(`${tag}: main stays as the person left it`, git(f.repo, "rev-parse", "HEAD") === mainBefore && !fs.existsSync(path.join(f.repo, "feat.txt")), { first, head: git(f.repo, "log", "--oneline", "-4") });
  // `for-each-ref`, not `rev-parse`: a confirm that wrongly lands also deletes the branch, and that must be a FAIL row, not a throw.
  check(`${tag}: the branch is not touched (no merge of main into it)`, git(f.repo, "for-each-ref", "--format=%(objectname)", `refs/heads/${f.branch}`) === branchBefore);
  check(`${tag}: refused as "could not tell"`, first.merged === false && first.landingUnread === true, first);
  check(`${tag}: says what could not be read, that nothing was landed, and whom to ask`,
    /could not tell whether/.test(first.detailText ?? "") && /output larger than/.test(first.detailText ?? "") && /landed nothing/.test(first.detailText ?? "") && /ask the owner/.test(first.detailText ?? ""), first.detailText);
  check(`${tag}: recorded as landing_unread`, f.rejections().includes("landing_unread"), f.rejections());
  check(`${tag}: not cached, a re-confirm looks again`, second.cacheHit !== true && second.opId !== first.opId && second.landingUnread === true, second);
  const third = await f.confirm();
  // Today's answers, unchanged by this card: the gated shortcut finishes on the landing commit it finds (it does not
  // ask whether main still holds it); the gateless path squashes and refuses because main no longer does.
  check(`${tag}: with the lookup answering, the confirm answers as before`, third.landingUnread !== true && (gated
    ? third.merged === true && third.emptyKind === "ALREADY_MERGED"
    : third.merged === false && /no longer on main/.test(`${third.reason} ${third.detailText}`)), third);
  check(`${tag}: and the person's revert still stands`, !fs.existsSync(path.join(f.repo, "feat.txt")), third);
  f.db.close();
}

{
  console.log("\n— the worktree is gone and the lookup fails —");
  const f = await fixture("gone", { gated: true, seams: { preLandedLookupGitFactory: trailerSearchFails } });
  fs.rmSync(f.worktreePath, { recursive: true, force: true });
  const r = await f.confirm();
  check("(gone) refused as before, with nothing landed", r.merged === false && r.worktreeGoneLandingUnconfirmed === true && !fs.existsSync(path.join(f.repo, "feat.txt")), r);
  check("(gone) says Loom could not look, and why, not that it found no landing",
    /could not look for the landing/.test(r.detailText ?? "") && /injected: the trailer search failed/.test(r.detailText ?? "") && !/found no landing/.test(r.detailText ?? ""), r.detailText);
  f.db.close();

  const control = await fixture("gone-control", { gated: true });
  fs.rmSync(control.worktreePath, { recursive: true, force: true });
  const ok = await control.confirm();
  check("(gone) control: with the lookup answering, it still says it found no landing", /found no landing/.test(ok.detailText ?? ""), ok.detailText);
  control.db.close();
}

{
  console.log("\n— (C) solo: nothing to land, and the lookup fails —");
  const f = await fixture("c-solo", { gated: false, commit: false, reported: true, seams: { soloMergeGitFactory: trailerSearchFails } });
  const r = await f.confirm();
  check("(C) solo: \"could not tell\", not an orphaned-work verdict", r.merged === false && r.landingUnread === true && r.hardError !== true, r);
  check("(C) solo: no advice about committing straight to main", !/ORPHANED|straight to main/.test(`${r.reason} ${r.detailText}`), r.detailText);
  check("(C) solo: recorded as landing_unread only", f.rejections().join() === "landing_unread", f.rejections());
  f.db.close();

  const control = await fixture("c-solo-control", { gated: false, commit: false, reported: true });
  const ok = await control.confirm();
  check("(C) solo control: with the lookup answering, the empty branch is judged as before", ok.hardError === true && ok.landingUnread !== true, ok);
  control.db.close();
}

{
  console.log("\n— (C) batch: the same candidate is dropped alone, with the reason —");
  const repo = makeRepo("c-batch");
  git(repo, "branch", "loom/empty");
  git(repo, "checkout", "-q", "-b", "loom/work");
  fs.writeFileSync(path.join(repo, "work.txt"), "w\n");
  commitAll(repo, "feat: work", GIT_ID);
  git(repo, "checkout", "-q", "-");
  const batch = path.join(tmp("c-batch-wt"), "b");
  // The quoting commit makes the empty branch's search (and only one that reaches main) print too much.
  fs.writeFileSync(path.join(repo, ".git", "quote-msg"), `docs: quote\n\nLoom-Worker-Branch: loom/empty\n\n${"x".repeat(200_000)}\n\nend.\n`);
  git(repo, "commit", "-q", "--allow-empty", "-F", path.join(repo, ".git", "quote-msg"));
  git(repo, "worktree", "add", "-q", "--detach", batch, "HEAD");
  const candidates = ["empty", "work"].map((n) => ({ workerSessionId: `w-${n}`, taskId: `t-${n}`, taskTitle: `feat: ${n}`, branch: `loom/${n}` }));
  setGitOutputBoundsForTest(SMALL_LIMIT);
  let r;
  try {
    r = await assembleBatchBranches(repo, batch, candidates, {});
  } finally {
    setGitOutputBoundsForTest();
  }
  check("(C) batch: only the unread candidate is dropped", r.dropped.length === 1 && r.dropped[0].branch === "loom/empty" && r.landed.map((c) => c.branch).join() === "loom/work", r);
  check("(C) batch: it says it could not tell", /could not tell whether it is already landed/.test(r.dropped[0]?.reason ?? ""), r.dropped[0]?.reason);
}

{
  console.log("\n— (D) the content check of a landing —");
  // Old name on the pre-change build, so that these rows are red there for their behaviour.
  const find = wt.findProvenLandedSquash ?? wt.findLandedSquashCommit;
  const contentCase = async (name, names, mainText) => {
    const repo = makeRepo(name);
    const write = (text) => names.forEach((n) => fs.writeFileSync(path.join(repo, n), text));
    const main = git(repo, "branch", "--show-current");
    git(repo, "checkout", "-q", "-b", "loom/x");
    write("branch\n");
    commitAll(repo, "feat: work", GIT_ID);
    git(repo, "checkout", "-q", main);
    write(mainText);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "feat: x\n\nLoom-Worker-Branch: loom/x");
    let failed = false;
    const sha = await find(repo, "loom/x", "HEAD", { onReadFailure: () => { failed = true; } });
    return { sha, failed, head: git(repo, "rev-parse", "HEAD") };
  };
  const other = await contentCase("d-nonascii", ["é.txt"], "something else\n");
  check("(D) a non-ASCII name whose content did not land is not \"landed\"", other.sha === null && !other.failed, other);
  const same = await contentCase("d-nonascii-ok", ["é.txt"], "branch\n");
  check("(D) control: the same name with the content landed is \"landed\"", same.sha === same.head, same);
  const many = Array.from({ length: 900 }, (_, i) => `f${String(i).padStart(4, "0")}-${"n".repeat(40)}.txt`);
  const big = await contentCase("d-many", many, "branch\n");
  check("(D) 900 landed files are \"landed\", not an unread lookup", big.sha === big.head && !big.failed, big);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
