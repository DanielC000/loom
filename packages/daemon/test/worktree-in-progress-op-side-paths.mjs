import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card fba7a773 — the SIDE PATHS of "never touch a git operation Loom did not start": a respawn on a wedge-listed
// worktree, the branch-ref delete after a removal that did not happen, the wedge retry, the gone-git-dir rule, and
// the removal callers (periodic sweep, retire-time reclaim, worker_revive, merge_batch, boot, wedge retry) with an
// open operation. Real git on temp repos, no claude, no daemon.
// Run: 1) pnpm build, 2) node packages/daemon/test/worktree-in-progress-op-side-paths.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { settleTracked } from "./_settle-tracked.mjs";

const home = useOwnLoomHome("lm-ipd-");
// worker_revive reads the engine transcript under the claude config home: sandbox it.
process.env.HOME = process.env.USERPROFILE = path.join(home, "h");
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.CLAUDE_CONFIG_DIR;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { readInProgressGitOp } = await import("../dist/git/worktrees.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { inProgressOpRemedy } = await import("../dist/git/in-progress-op.js");
const {
  check, failureCount, git, tryGit, put, commit, gitDirOf, cleanRepo,
  pauseRebaseWithCommit, survived, now, db, register, service, confirm,
} = await import("./_in-progress-fixture.mjs");

const marker = (wt, name) => fs.existsSync(path.join(gitDirOf(wt), name));
const branchExists = (s) => tryGit(s.repo, `rev-parse -q --verify refs/heads/${s.branch}`) !== undefined;
const wedge = (s, needsHuman) => {
  db.recordWorktreeWedgeAttempt(s.wt, s.repo, "test");
  if (needsHuman) db.markWorktreeNeedsHuman(s.wt);
};
/** A service whose manager-bound notices are captured. */
function watched(over) {
  const notices = [];
  const sessions = service(over);
  const real = sessions.enqueueDurableMessage.bind(sessions);
  sessions.enqueueDurableMessage = (to, text, ctx) => { notices.push({ to, text }); return real(to, text, ctx); };
  return { sessions, notices };
}
/** A real SessionService over the seam host, for spawn paths. */
function spawner() {
  class Host extends createSeamHost(PtyHost) {}
  const host = new Host({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); }, onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {}, onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  return new SessionService(db, host, new OrchestrationControl());
}
const attempt = async (fn) => { try { return await fn(); } catch (e) { return { threw: e.message }; } };

// Operations that leave a CLEAN `git status`, so only the operation check can hold the worktree back.
function side(repo, name) {
  git(repo, `checkout -qb ${name} main`); commit(repo, "a.txt", `${name}-1\n`, `${name}1`); commit(repo, "a.txt", `${name}-2\n`, `${name}2`); git(repo, "checkout -q main");
}
function openMerge(s) {
  side(s.repo, "om");
  tryGit(s.wt, "merge -q -s ours --no-commit om");
  return "MERGE_HEAD";
}
function openCherryPick(s) {
  side(s.repo, "oc");
  put(s.wt, "a.txt", "mine\n"); git(s.wt, "commit -qam mine");
  tryGit(s.wt, "cherry-pick oc~1");
  git(s.wt, "checkout -q HEAD -- a.txt");
  return "CHERRY_PICK_HEAD";
}
function openSequencer(s) {
  side(s.repo, "os");
  put(s.wt, "a.txt", "mine\n"); git(s.wt, "commit -qam mine");
  tryGit(s.wt, "cherry-pick os~1 os");
  git(s.wt, "checkout -q HEAD -- a.txt");
  git(s.wt, "commit -q --allow-empty -m kept");
  return "sequencer";
}

// ── 1. a respawn on a WEDGE-LISTED worktree never renames an open operation aside ──
for (const needsHuman of [false, true]) {
  const pid = `p-wr-${needsHuman}`;
  const [s] = await cleanRepo(["w.txt"], pid);
  const ids = register(s, {}, {}, pid);
  const kept = pauseRebaseWithCommit(s.wt);
  wedge(s, needsHuman);
  const r = await attempt(() => spawner().spawnWorker(ids.mgr, { taskId: s.task, agentId: db.getSession(ids.worker).agentId, kickoffPrompt: "GO" }));
  const label = `(wedged respawn${needsHuman ? ", needsHuman" : ""})`;
  check(`${label} spawned (${r.threw ?? "ok"})`, r.threw === undefined && r.worktreePath !== undefined);
  check(`${label} the paused rebase and its commit survive at the same path`, survived(s.wt, kept));
  check(`${label} the spawn reports the operation`, r.inProgress?.ops?.includes("rebase") === true);
  check(`${label} the wedge entry is cleared`, !db.getWedgedWorktree(s.wt));
}
{ // control: with no operation a wedge-listed worktree is still set aside and re-cut
  const [s] = await cleanRepo(["w.txt"], "p-wr-none");
  const ids = register(s, {}, {}, "p-wr-none");
  put(s.wt, "stray.txt", "leftover\n");
  wedge(s, false);
  const r = await attempt(() => spawner().spawnWorker(ids.mgr, { taskId: s.task, agentId: db.getSession(ids.worker).agentId, kickoffPrompt: "GO" }));
  check("(wedged respawn, no operation) set aside and re-cut", r.threw === undefined && !fs.existsSync(path.join(s.wt, "stray.txt")) && !db.getWedgedWorktree(s.wt));
}

// ── 2. a worktree that was NOT removed keeps its branch ref while an operation is open ──
for (const force of [false, true]) {
  const [s] = await cleanRepo(["w.txt"]);
  const ids = register(s, {});
  const kept = pauseRebaseWithCommit(s.wt);
  wedge(s, true);
  const r = await confirm(service({}), ids, force);
  const label = `(needsHuman wedge${force ? ", forced" : ""})`;
  check(`${label} landed`, r?.merged === true);
  check(`${label} the worktree and the rebase are kept`, survived(s.wt, kept));
  check(`${label} the branch ref is kept`, branchExists(s));
  check(`${label} the warning names the rebase`, /rebase in progress/.test(r?.warning ?? ""));
  check(`${label} the warning does not say to delete the directory`, !/then delete /.test(r?.warning ?? ""));
  if (force) check(`${label} still parked for a human`, db.getWedgedWorktree(s.wt)?.needsHuman === true);
  git(s.wt, "add -A");
  check(`${label} git rebase --continue still works`, tryGit(s.wt, "rebase --continue") !== undefined && !marker(s.wt, "rebase-merge"));
}
{ // path-refused: a worktree outside the worktrees root
  const [s] = await cleanRepo(["w.txt"]);
  const outside = path.join(mkdtempManaged("lm-ipx-"), "wt");
  git(s.repo, `worktree remove --force "${s.wt}"`);
  git(s.repo, `worktree add -q "${outside}" ${s.branch}`);
  const o = { ...s, wt: outside };
  const ids = register(o, {});
  const kept = pauseRebaseWithCommit(outside);
  const r = await confirm(service({}), ids);
  check("(path-refused) landed, worktree and rebase kept", r?.merged === true && survived(outside, kept));
  check("(path-refused) the branch ref is kept", branchExists(o));
  check("(path-refused) the warning names the rebase", /rebase in progress/.test(r?.warning ?? ""));
}
{ // control: the same needsHuman entry with NO operation still deletes nothing it did not before
  const [s] = await cleanRepo(["w.txt"]);
  const ids = register(s, {});
  wedge(s, true);
  // Held: a confirm now makes one real try at a parked folder, and this one fails.
  const r = await confirm(service({ moveDir: () => { throw new Error("EBUSY (stand-in)"); }, moveRetryDelaysMs: [1, 1, 1, 1] }), ids);
  check("(needsHuman wedge, no operation) still reports the give-up", /GIVEN UP/.test(r?.warning ?? "") && db.getWedgedWorktree(s.wt)?.needsHuman === true);
}

// ── 3. a wedge entry retained for an operation is cleared once, then removed when the operation is finished ──
for (const [name, open] of [["merge", openMerge], ["sequencer", openSequencer]]) {
  for (const route of ["sweep", "boot"]) {
    const [s] = await cleanRepo(["w.txt"]);
    const ids = register(s, {});
    const mark = open(s);
    git(s.repo, `merge -q --ff-only ${s.branch}`);
    db.updateTask(s.task, { columnKey: "done" });
    wedge(s, false);
    const { sessions, notices } = watched({});
    const run = () => (route === "sweep" ? sessions.sweepWedgedWorktreesOnce() : sessions.reconcileOrchestrationOnBoot());
    await run();
    const label = `(wedge ${route}, ${name})`;
    check(`${label} the worktree and ${mark} are kept`, fs.existsSync(s.wt) && marker(s.wt, mark));
    check(`${label} the wedge entry is cleared, not parked`, !db.getWedgedWorktree(s.wt));
    await run();
    const mine = notices.filter((n) => n.to === ids.mgr && n.text.includes(s.wt));
    check(`${label} exactly one notice to the manager, naming the operation`, mine.length === 1 && /in progress/.test(mine[0].text));
    git(s.wt, name === "merge" ? "merge --abort" : "cherry-pick --quit");
    await sessions.reconcileOrchestrationOnBoot();
    check(`${label} a later boot removes it once the operation is finished`, !fs.existsSync(s.wt));
  }
}

// ── 4. the gone-git-dir rule ──
{ // the .git file names a missing id while this worktree's OWN entry still points back
  const [a] = await cleanRepo(["wa.txt", "wb.txt"]);
  pauseRebaseWithCommit(a.wt);
  const link = path.join(a.wt, ".git");
  fs.rmSync(link, { force: true });
  fs.writeFileSync(link, `gitdir: ${path.join(a.repo, ".git", "worktrees", "nope")}\n`);
  check("(another entry points back) unreadable, not gone", (await readInProgressGitOp(a.repo, a.wt))?.state === "unreadable");
  const gc = await service({}).gcWorktreeDir(a.repo, a.wt);
  check("(another entry points back) the worktree is retained", gc.outcome === "dirty-retained" && fs.existsSync(a.wt));
}
{ // a missing id under ANOTHER repository's worktrees folder, with no entry here pointing back
  const [a] = await cleanRepo(["wa.txt", "wb.txt"]);
  const [other] = await cleanRepo(["o.txt"]);
  const link = path.join(a.wt, ".git");
  fs.rmSync(gitDirOf(a.wt), { recursive: true, force: true });
  fs.rmSync(link, { force: true });
  fs.writeFileSync(link, `gitdir: ${path.join(other.repo, ".git", "worktrees", "nope")}\n`);
  check("(other repo's missing id) unreadable", (await readInProgressGitOp(a.repo, a.wt))?.state === "unreadable");
}
{ // an entry that cannot be read could be the one pointing back
  const [a, b] = await cleanRepo(["wa.txt", "wb.txt"]);
  const broken = path.join(gitDirOf(b.wt), "gitdir");
  fs.rmSync(gitDirOf(a.wt), { recursive: true, force: true });
  check("(control) provably gone", (await readInProgressGitOp(a.repo, a.wt)) === undefined);
  fs.rmSync(broken, { force: true });
  check("(an entry cannot be read) unreadable", (await readInProgressGitOp(a.repo, a.wt))?.state === "unreadable");
}

// ── 5. the remedy names continue first and never an abort; `--quit` is only for when nothing is left to continue ──
for (const op of ["merge", "rebase", "cherry-pick", "revert", "sequencer"]) {
  const text = inProgressOpRemedy({ state: "in-progress", ops: [op] });
  const quit = text.indexOf("--quit");
  const before = text.slice(0, quit);
  check(`(remedy, ${op}) continue/commit comes before --quit, and no --abort anywhere`, quit > 0 && /--continue|git commit/.test(before) && !/--abort/.test(text) && /copy every changed tracked file/.test(text));
  check(`(remedy, ${op}) --quit is limited to nothing left to continue`, /--quit` only when `git status` shows nothing left to continue/.test(text));
}
{ // why: `git rebase --quit` leaves the new commits on a detached HEAD only
  const [s] = await cleanRepo(["w.txt"]);
  const kept = pauseRebaseWithCommit(s.wt);
  git(s.wt, "rebase --quit");
  // argv, not the string helper: /bin/sh rejects the parentheses in `%(refname)`.
  const holders = execFileSync("git", ["branch", "--contains", kept.head, "--format=%(refname)"], { cwd: s.wt, encoding: "utf8" });
  check("(remedy, rebase) after --quit no branch holds the new commit", holders.split("\n").every((l) => !l.startsWith("refs/heads/")));
}

// ── 7. the other removal callers, with an open operation ──
{ // periodic sweep
  const [s] = await cleanRepo(["w.txt"]);
  register(s, {});
  openMerge(s);
  git(s.repo, `merge -q --ff-only ${s.branch}`);
  db.updateTask(s.task, { columnKey: "done" });
  const sessions = service({ worktreeGcSweepIntervalMs: 0 });
  sessions.startWorktreeGcSweeper();
  await sessions.sweepOrphanedWorktreesOnce();
  check("(periodic sweep) the open merge survives", fs.existsSync(s.wt) && marker(s.wt, "MERGE_HEAD"));
  git(s.wt, "merge --abort");
  await sessions.sweepOrphanedWorktreesOnce();
  check("(periodic sweep, control) removed once finished", !fs.existsSync(s.wt));
}
{ // retire-time reclaim of a taskless worker
  const [s] = await cleanRepo(["w.txt"]);
  const ids = register(s, {}, { taskId: null });
  openCherryPick(s);
  const head = git(s.wt, "rev-parse HEAD");
  git(s.repo, `merge -q --ff-only ${s.branch}`);
  const sessions = service({ worktreeGcSweepIntervalMs: 0 });
  sessions.startWorktreeGcSweeper();
  sessions.retireWorkerSession(ids.worker, "auto_retire:test");
  const r = await sessions.reclaimRetiredTasklessWorktree(ids.worker);
  check("(retire-time) it ran", r !== null);
  check("(retire-time) the open cherry-pick survives", fs.existsSync(s.wt) && marker(s.wt, "CHERRY_PICK_HEAD") && git(s.wt, "rev-parse HEAD") === head);
  git(s.wt, "cherry-pick --abort");
  await sessions.reclaimRetiredTasklessWorktree(ids.worker);
  check("(retire-time, control) removed once finished", !fs.existsSync(s.wt));
}
{ // worker_revive onto a follow-up card whose worktree holds a paused rebase
  const [s] = await cleanRepo(["w.txt"], "p-revive");
  const ids = register(s, {}, {}, "p-revive");
  const kept = pauseRebaseWithCommit(s.wt);
  const orig = `orig-${s.task}`;
  db.insertTask({ id: orig, projectId: ids.project, title: "feat(x): landed", body: "", columnKey: "done", position: 9, createdAt: now, updatedAt: now });
  const gone = path.join(home, "gone-worktree");
  const eng = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const tpath = engineTranscriptPath(gone, eng);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, `${JSON.stringify({ type: "user", message: { content: "x" } })}\n`);
  const src = `src-${ids.worker}`;
  db.insertSession({ id: src, projectId: ids.project, agentId: db.getSession(ids.worker).agentId, engineSessionId: eng, title: null, cwd: gone, processState: "exited", resumability: "dead", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: ids.mgr, taskId: orig, worktreePath: gone, branch: "loom/old" });
  db.appendEvent({ id: `ev-${src}`, ts: now, managerSessionId: ids.mgr, workerSessionId: src, taskId: orig, kind: "merge_done", detail: { branch: "loom/old" } });
  const r = await attempt(() => spawner().reviveWorker(ids.mgr, { workerSessionId: src, taskId: s.task }));
  check(`(worker_revive) revived (${r.threw ?? "ok"})`, r.threw === undefined);
  check("(worker_revive) the paused rebase survives and is reported", survived(s.wt, kept) && r.inProgress?.ops?.includes("rebase") === true);
}
for (const [name, open] of [["merge", openMerge], ["cherry-pick", openCherryPick]]) { // merge_batch
  const [a, b] = await cleanRepo(["wa.txt", "wb.txt"]);
  const ids = register(a, { gateCommand: "pnpm gate" });
  const second = `${ids.worker}-b`;
  db.insertTask({ id: b.task, projectId: ids.project, title: "test(git): ipo b", body: "", columnKey: "in_progress", position: 2, createdAt: now, updatedAt: now });
  db.insertSession({ id: second, projectId: ids.project, agentId: db.getSession(ids.worker).agentId, engineSessionId: null, title: null, cwd: b.wt, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: ids.mgr, taskId: b.task, worktreePath: b.wt, branch: b.branch });
  const mark = open(a);
  const sessions = service({ runGate: async () => ({ passed: true, steps: [] }) });
  const r = (await settleTracked(() => sessions.mergeBatchTracked(ids.mgr, [ids.worker, second]), { label: "batch" })).value;
  check(`(merge_batch, ${name}) the open operation and its worktree survive`, fs.existsSync(a.wt) && marker(a.wt, mark));
  check(`(merge_batch, ${name}) the branch ref is kept`, branchExists(a));
  check(`(merge_batch, ${name}) both settled (${JSON.stringify(r?.reason ?? r?.ok)})`, r?.ok === true);
}

db.close();
console.log(failureCount() === 0 ? "\nALL PASS" : `\n${failureCount()} FAILURE(S)`);
process.exit(failureCount() === 0 ? 0 : 1);
