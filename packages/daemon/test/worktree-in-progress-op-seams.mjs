import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card fba7a773 — the edges of "never touch a git operation Loom did not start": worktree REMOVAL (already-landed and
// no-gate confirms, merge_batch, boot Pass B), a respawn that is not behind main, the windows between a check and the
// git write after it, and the codex auto-commit. The operation matrix is worktree-in-progress-op.mjs.
// Run: 1) pnpm build, 2) node packages/daemon/test/worktree-in-progress-op-seams.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { settleTracked } from "./_settle-tracked.mjs";

useOwnLoomHome("lm-ips-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { createWorktree, mergeMainIntoWorktree, attemptCodexAutoCommit, readInProgressGitOp } = await import("../dist/git/worktrees.js");
const {
  check, finish, env, git, tryGit, put, commit, noProvision, promptFor, gitDirOf, snapshot, resolveA, setup, cleanRepo,
  pauseRebaseWithCommit, survived, now, db, register, service, confirm,
} = await import("./_in-progress-fixture.mjs");

/** Run `fn` while lstat of the named marker fails with something other than ENOENT. */
async function withUnreadableMarker(marker, fn) {
  const real = fs.promises.lstat;
  fs.promises.lstat = async (p, ...rest) => {
    if (String(p).endsWith(marker)) throw Object.assign(new Error(`EPERM: lstat '${p}'`), { code: "EPERM" });
    return real(p, ...rest);
  };
  try { return await fn(); } finally { fs.promises.lstat = real; }
}
/** A delegating `gitFactory` over real git that runs `before` ahead of the union `git merge`. Its preview
 *  (`merge-tree`) reports no conflict: a conflict would stop before `git merge` (card 6e50f704), and these
 *  scenarios are about what happens to a merge that does run, on a tree that changed after the preview. */
const hookMerge = (before) => (cwd) => ({
  raw: async (args) => {
    if (args.includes("merge") && args.includes("--no-edit")) before(cwd);
    try { return execFileSync("git", args, { cwd, env: { ...env, LC_ALL: "C", LANGUAGE: "C" }, stdio: "pipe" }).toString(); }
    catch (e) {
      if (args[0] === "merge-tree" && e.status === 1) return `${String(e.stdout).split("\n")[0]}\n`;
      throw new Error(String(e.stderr || e.stdout || e.message)); // simple-git's rejection carries git's own text
    }
  },
});

// ── worktree REMOVAL: a clean tree with a paused rebase holds commits only its detached HEAD reaches ──
{ // confirm of a branch that already landed
  const [s] = await cleanRepo(["w.txt"]);
  git(s.repo, `merge --squash ${s.branch}`);
  git(s.repo, `commit -qm "test(git): ipo" -m "Loom-Worker-Branch: ${s.branch}"`);
  const ids = register(s, { gateCommand: "pnpm gate" });
  const kept = pauseRebaseWithCommit(s.wt);
  const r = await confirm(service({ runGate: async () => ({ passed: true, steps: [] }) }), ids);
  check("(removal, already-landed) confirm reports merged", r?.merged === true);
  check("(removal, already-landed) the paused rebase and its commit survive", survived(s.wt, kept));
  check("(removal, already-landed) the warning names the operation", /RETAINED/.test(r?.warning ?? "") && /rebase/.test(r?.warning ?? ""));
}

for (const force of [false, true]) { // confirm with no gate command; a forced removal keeps working
  const [s] = await cleanRepo(["w.txt"]);
  const ids = register(s, {});
  const kept = pauseRebaseWithCommit(s.wt);
  const r = await confirm(service({}), ids, force);
  const label = `(removal, no gate command${force ? ", forced" : ""})`;
  check(`${label} landed`, r?.merged === true && fs.existsSync(path.join(s.repo, "w.txt")));
  if (force) check(`${label} the forced removal removed the worktree`, !fs.existsSync(s.wt));
  else {
    check(`${label} the paused rebase and its commit survive`, survived(s.wt, kept));
    check(`${label} the warning names the operation`, /RETAINED/.test(r?.warning ?? "") && /rebase/.test(r?.warning ?? ""));
  }
}

{ // merge_batch
  const [a, b] = await cleanRepo(["wa.txt", "wb.txt"]);
  const ids = register(a, { gateCommand: "pnpm gate" });
  const second = { ...ids, worker: `${ids.worker}-b` };
  db.insertTask({ id: b.task, projectId: ids.project, title: "test(git): ipo b", body: "", columnKey: "in_progress", position: 2, createdAt: now, updatedAt: now });
  db.insertSession({ id: second.worker, projectId: ids.project, agentId: db.getSession(ids.worker).agentId, engineSessionId: null, title: null, cwd: b.wt, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: ids.mgr, taskId: b.task, worktreePath: b.wt, branch: b.branch });
  const kept = pauseRebaseWithCommit(a.wt);
  const sessions = service({ runGate: async () => ({ passed: true, steps: [] }) });
  const r = (await settleTracked(() => sessions.mergeBatchTracked(ids.mgr, [ids.worker, second.worker]), { label: "batch" })).value;
  const row = r?.landed?.find((l) => l.branch === a.branch);
  check("(removal, merge_batch) both landed", r?.ok === true && r.landed.length === 2);
  check("(removal, merge_batch) the paused rebase and its commit survive", survived(a.wt, kept));
  check("(removal, merge_batch) the landed row names the operation", row?.worktreeRetainedDirty?.operation?.ops?.includes("rebase") === true);
}

{ // boot Pass B: a 0-ahead branch of a done card, so the work check says "disposable"
  const [s] = await cleanRepo(["w.txt"]);
  git(s.repo, `merge -q --ff-only ${s.branch}`);
  const ids = register(s, {});
  db.updateTask(s.task, { columnKey: "done" });
  const kept = pauseRebaseWithCommit(s.wt);
  const sessions = service({});
  await sessions.reconcileOrchestrationOnBoot();
  check("(removal, boot Pass B) the paused rebase and its commit survive", survived(s.wt, kept));
  const retained = (await sessions.getRetainedWorktrees()).entries.find((e) => e.sessionId === ids.worker);
  check("(removal, boot Pass B) it is listed as retained, naming the operation", retained?.gitOperation !== undefined && /rebase/.test(retained.gitOperation));
}

{ // a refused taskless spawn's discard names the operation it was kept for
  const [s] = await cleanRepo(["w.txt"]);
  const tip = git(s.repo, `rev-parse ${s.branch}`);
  fs.writeFileSync(path.join(gitDirOf(s.wt), "REVERT_HEAD"), `${tip}\n`);
  const clause = await service({}).discardRefusedTasklessCut(s.repo, s.wt, s.branch, tip);
  check("(taskless discard) kept, naming the operation", fs.existsSync(s.wt) && /are kept \(removal did not happen: it has a revert in progress\)/.test(clause));
}

// ── a `.git` naming a git dir that is GONE holds no operation; anything less certain is "unreadable" ──
{ // provably gone: the wedge retry finishes (a second worktree keeps `.git/worktrees` in place)
  const [a] = await cleanRepo(["wa.txt", "wb.txt"]);
  fs.rmSync(gitDirOf(a.wt), { recursive: true, force: true });
  check("(admin gone) no operation", (await readInProgressGitOp(a.repo, a.wt)) === undefined);
  const sessions = service({});
  const merge = await sessions.gcWorktreeDir(a.repo, a.wt, undefined, { retainIfUncommitted: true });
  check("(admin gone) the uncommitted-files check still retains it, naming no operation", merge.outcome === "dirty-retained" && merge.dirtyWorktree?.unverified === true && merge.dirtyWorktree.operation === undefined && fs.existsSync(a.wt));
  db.recordWorktreeWedgeAttempt(a.wt, a.repo, "test");
  await sessions.sweepWedgedWorktreesOnce();
  check("(admin gone) the wedge retry removes it and clears the entry", !fs.existsSync(a.wt) && !db.getWedgedWorktree(a.wt));
}
{ // everything else stays unreadable
  const [a] = await cleanRepo(["wa.txt", "wb.txt"]);
  const entry = path.resolve(gitDirOf(a.wt));
  const link = path.join(a.wt, ".git");
  const pointer = fs.readFileSync(link, "utf8");
  const common = path.join(a.repo, ".git");
  const stateNow = async () => (await readInProgressGitOp(a.repo, a.wt))?.state;
  const moved = async (from, fn) => { fs.renameSync(from, `${from}.moved`); try { return await fn(); } finally { fs.renameSync(`${from}.moved`, from); } };

  const relink = (body) => { fs.rmSync(link, { force: true }); fs.writeFileSync(link, body); }; // a hidden .git cannot be overwritten on win32
  relink(`gitdir: ${path.join(a.repo, "elsewhere", "gone")}\n`);
  check("(not provably gone) a pointer outside <common>/worktrees", (await stateNow()) === "unreadable");
  relink("not a gitdir line\n");
  check("(not provably gone) a .git file that names nothing", (await stateNow()) === "unreadable");
  relink(pointer);

  await moved(entry, async () => {
    const real = fs.promises.lstat;
    fs.promises.lstat = async (p, ...rest) => {
      if (path.resolve(String(p)) === entry) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return real(p, ...rest);
    };
    try { check("(not provably gone) the entry fails with something other than ENOENT", (await stateNow()) === "unreadable"); }
    finally { fs.promises.lstat = real; }
  });
  await moved(path.join(common, "worktrees"), async () => check("(not provably gone) no worktrees folder", (await stateNow()) === "unreadable"));
  await moved(common, async () => {
    check("(not provably gone) no common dir", (await stateNow()) === "unreadable");
    const gc = await service({}).gcWorktreeDir(a.repo, a.wt);
    check("(not provably gone) no common dir: the worktree is retained", gc.outcome === "dirty-retained" && fs.existsSync(a.wt));
  });
}

// ── a respawn is told, behind main or not ─────────────────────────────────────────────────────────
{
  const [s] = await cleanRepo(["w.txt"]);
  pauseRebaseWithCommit(s.wt);
  put(s.wt, "w.txt", "edited while paused\n");
  const r = await createWorktree(s.repo, "pIPO", s.task, noProvision);
  check("(not behind) no staleBase, but inProgress is set", r.staleBase === undefined && r.inProgress?.ops?.includes("rebase") === true);
  const prompt = promptFor(s, r);
  check("(not behind) the kickoff names the rebase and how to finish it", /rebase in progress/.test(prompt) && /git rebase --continue/.test(prompt) && /Loom did not\s+touch it/.test(prompt));
  check("(not behind) the leftover-files text suggests no revert or clean", /w\.txt/.test(prompt) && !/git checkout \.|git clean/.test(prompt));
}
{ // an UNREADABLE state on a 0-ahead respawn: no recut over edits that may be an operation's resolutions
  const s = await setup({ ahead: false });
  resolveA(s.wt);
  const r = await withUnreadableMarker("BISECT_LOG", () => createWorktree(s.repo, "pIPO", s.task, noProvision));
  check("(0-ahead unreadable) the edit survives", fs.readFileSync(path.join(s.wt, "a.txt"), "utf8") === "RESOLVED-a\n");
  check("(0-ahead unreadable) reported unreadable, nothing discarded", r.inProgress?.state === "unreadable" && r.discardedOnRecut === undefined && r.cutBaseAdvanced === false);
  const prompt = promptFor(s, r);
  check("(0-ahead unreadable) the kickoff says Loom left it alone and suggests no revert", /could not be read/.test(prompt) && /Loom did not\s+touch it/.test(prompt) && !/git checkout \.|git clean/.test(prompt));
}

// ── the windows between Loom's check and the git write after it ───────────────────────────────────
{ // the worker starts a merge of the SAME main between the check and `git merge`
  const s = await setup();
  let before;
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {
    gitFactory: hookMerge(() => { tryGit(s.wt, "merge --no-commit --no-ff main"); resolveA(s.wt); put(s.wt, "b.txt", "RESOLVED-b\n"); git(s.wt, "add a.txt b.txt"); before = snapshot(s.wt); }),
  }, undefined, s.branch);
  check("(race, same main) setup: the worker's merge is open", /MERGE_HEAD/.test(before ?? ""));
  check("(race, same main) git's refusal leaves the worker's merge alone", r.ok === false && r.operationInProgress !== undefined && snapshot(s.wt) === before);
}
{ // the worker starts a merge of ANOTHER commit, and Loom's merge then fails for an unrelated reason
  const s = await setup();
  let before;
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {
    gitFactory: hookMerge(() => { tryGit(s.wt, "merge --no-commit --no-ff side"); resolveA(s.wt); git(s.wt, "add a.txt"); before = snapshot(s.wt); throw new Error("fatal: Unable to write index."); }),
  }, undefined, s.branch);
  check("(race, other merge) a MERGE_HEAD that is not this call's main is never aborted", r.ok === false && /MERGE_HEAD/.test(before ?? "") && snapshot(s.wt) === before);
}
{ // one failed MERGE_HEAD read is retried, so Loom's own conflicted merge is still aborted
  const s = await setup();
  const before = snapshot(s.wt);
  let probes = 0;
  const probe = (cwd) => ({ raw: async (args) => {
    if (++probes === 3) throw new Error("probe failed once"); // 1 entry check, 2 pre-merge check, 3 the MERGE_HEAD read
    return execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
  } });
  const r = await mergeMainIntoWorktree(s.repo, s.wt, { inProgressGitFactory: probe, gitFactory: hookMerge(() => {}) }, undefined, s.branch);
  check("(MERGE_HEAD retry) setup: the read ran twice", probes === 4);
  check("(MERGE_HEAD retry) Loom's own merge is aborted back to the start", r.conflict === true && snapshot(s.wt) === before);
}
{ // an lstat failure other than ENOENT is never "absent"
  const s = await setup();
  const before = snapshot(s.wt);
  const r = await withUnreadableMarker("BISECT_LOG", () => mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch));
  check("(lstat EPERM) refused as unreadable, nothing merged", r.ok === false && r.operationInProgress?.state === "unreadable" && snapshot(s.wt) === before);
}
{ // owed landing: a rebase paused after the entry check must not have its HEAD fast-forwarded
  const [s] = await cleanRepo(["w.txt"]);
  const base = git(s.repo, "rev-parse main");
  commit(s.repo, "m.txt", "main\n", "mm");
  let head;
  const identityProbeGitFactory = () => ({ raw: async () => {
    if (head === undefined) { tryGit(s.wt, "rebase --exec false HEAD~1"); head = git(s.wt, "rev-parse HEAD"); }
    return "Stub <stub@example>\n";
  } });
  const r = await mergeMainIntoWorktree(s.repo, s.wt, { identityProbeGitFactory }, base, s.branch);
  check("(owed landing) setup: the rebase is paused", fs.existsSync(path.join(gitDirOf(s.wt), "rebase-merge")));
  check("(owed landing) refused, HEAD not moved", r.ok === false && r.operationInProgress !== undefined && git(s.wt, "rev-parse HEAD") === head);
}
{ // the gate-admission re-union: main moves and the worker starts a merge while the op waits for a gate slot
  const s = await setup({ ahead: false });
  commit(s.wt, "w.txt", "worker\n", "w");
  const ids = register(s, { gateCommand: "pnpm gate" });
  let gateCalls = 0, before, mainAfterMove;
  const sessions = service({ runGate: async () => { gateCalls++; return { passed: true, steps: [] }; } });
  const run = sessions.gateSemaphore.runExclusive.bind(sessions.gateSemaphore);
  sessions.gateSemaphore.runExclusive = async (...args) => {
    if (before === undefined) {
      commit(s.repo, "c.txt", "later\n", "mc");
      mainAfterMove = git(s.repo, "rev-parse main");
      git(s.wt, "merge --no-commit --no-ff main");
      put(s.wt, "a.txt", "RESOLVED-a\n");
      before = snapshot(s.wt);
    }
    return run(...args);
  };
  const r = await confirm(sessions, ids);
  check("(admission) setup: the merge was opened at admission", /MERGE_HEAD/.test(before ?? ""));
  check("(admission) the open merge survives byte for byte", snapshot(s.wt) === before);
  check("(admission) refused as worktree-dirty, gate not run, nothing landed", r?.merged === false && r.gateWorktreeDirty !== undefined && gateCalls === 0 && git(s.repo, "rev-parse main") === mainAfterMove);
}

// ── codex auto-commit ─────────────────────────────────────────────────────────────────────────────
{
  const s = await setup();
  tryGit(s.wt, "merge --no-edit main"); // conflict markers left in the files
  const before = snapshot(s.wt);
  const ac = await attemptCodexAutoCommit(s.wt, s.branch, { summary: "done" }, { trustedMainRoot: s.repo });
  check("(codex) nothing committed over an open merge", ac.committed === false && snapshot(s.wt) === before);
  check("(codex) the skip says why", /merge in progress/.test(ac.skippedReason ?? ""));
}
{ // through the done report
  const s = await setup();
  tryGit(s.wt, "merge --no-edit main");
  const ids = register(s, {}, { harness: "codex" });
  const before = snapshot(s.wt);
  const r = await service({}).workerReport(ids.worker, { status: "done", summary: "done" });
  check("(codex report) nothing committed", snapshot(s.wt) === before);
  check("(codex report) refused, naming the open merge", r.refused === true && /automatic commit for this codex worker was skipped/.test(r.error ?? "") && /merge in progress/.test(r.error ?? ""));
}

finish();
