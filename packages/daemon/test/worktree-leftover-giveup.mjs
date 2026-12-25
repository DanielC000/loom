import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5e7ad920: batch folders, giving up, parked entries, force, and what else a later try reads (doctrine files, the
// time it compares with, the moved copy, masked names). Setup: _worktree-leftover-fixture.mjs. Siblings:
// worktree-leftover-look.mjs, worktree-leftover-tries.mjs.
// Run: 1) build the daemon, 2) node test/worktree-leftover-giveup.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import {
  OrchestrationControl, SessionService, branchThere, check, clockPast, createWorktree, db,done, duringReap, finish, fixture, git,
  held, LOOM_HOME, land, movesOf, moves, nextId, notesFor, onNextMove, pty, put, quiet, retry, sessions, sleep, sleepSync, sweep, told,
} from "./_worktree-leftover-fixture.mjs";

requireHermeticEnv(); // this file calls createWorktree itself: the fixture's temp LOOM_HOME must be in force
const { lookBeforeRetry } = await import("../dist/git/worktrees.js");
const { listWorktreeTrash } = await import("../dist/git/worktree-trash.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");

// (24) A batch folder that cannot be moved is listed like any other, and a later try removes it.
{
  const id = nextId();
  const repo = path.join(LOOM_HOME, `${id}-repo`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "wll");
  git(repo, "config", "user.email", "wll@loom");
  put(repo, "a.txt", "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const now = new Date().toISOString();
  db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "node -e 0" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${id}-ag`, projectId: id, name: "t", startupPrompt: "", position: 0 });
  const row = { projectId: id, agentId: `${id}-ag`, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...row, id: `${id}-mgr`, cwd: repo, role: "manager", processState: "live" });
  const workers = [];
  for (const x of ["x", "y"]) {
    db.insertTask({ id: `${id}-${x}`, projectId: id, title: `feat(daemon): ${x}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const w = await createWorktree(repo, id, `${id}-${x}`);
    put(w.worktreePath, `${x}.txt`, "w\n");
    git(w.worktreePath, "add", "-A");
    git(w.worktreePath, "commit", "-qm", `feat(daemon): ${x}`);
    db.insertSession({ ...row, id: `${id}-${x}-wkr`, cwd: w.worktreePath, role: "worker", parentSessionId: `${id}-mgr`, taskId: `${id}-${x}`, worktreePath: w.worktreePath, branch: w.branch });
    workers.push(w);
  }
  let letGo = false;
  const batch = new SessionService(db, pty, new OrchestrationControl(), {
    syncAttachBudgetMs: 120_000,
    runGate: async () => ({ passed: true, steps: [] }),
    moveDir: (from, to) => {
      if (!letGo && !workers.some((w) => w.worktreePath === from)) throw new Error("EBUSY (stand-in for a held batch folder)");
      fs.renameSync(from, to);
    },
    moveRetryDelaysMs: [1, 1, 1, 1],
    wedgeSweepIntervalMs: 200,
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
  });
  const res = (await quiet(() => batch.mergeBatchTracked(`${id}-mgr`, [`${id}-x-wkr`, `${id}-y-wkr`]))).value;
  const listed = db.listWedgedWorktrees().filter((e) => e.repoPath === repo);
  check("(24) the batch landed", res.settled === true && res.value?.landed?.length === 2);
  check("(24) its held folder is listed, whole", listed.length === 1 && listed[0].whole === true && fs.existsSync(listed[0].worktreePath));
  letGo = true;
  // No sweep is called here: the timer the batch armed for the held folder has to do it.
  await quiet(async () => { for (let i = 0; i < 500 && listed.length === 1 && db.getWedgedWorktree(listed[0].worktreePath); i++) await sleep(20); });
  check("(24) a later try removes it, on the timer Loom armed for it", listed.length === 1 && !fs.existsSync(listed[0].worktreePath) && db.getWedgedWorktree(listed[0].worktreePath) === undefined);
  clearInterval(batch.wedgeSweepTimer);
}

// (25) Giving up: somebody is told once, a forced confirm tries once more, a cleared folder is tidied.
const giveUp = new SessionService(db, pty, new OrchestrationControl(), {
  moveDir: (from, to) => { moves.push(from); if (held.has(from)) throw new Error("EBUSY (stand-in)"); fs.renameSync(from, to); },
  moveRetryDelaysMs: [1, 1, 1, 1],
  wedgeGiveUpAttempts: 1,
  reapWorktreeProcesses: async () => ({ killedPids: [] }),
});
const gaveUpNotes = (f) => told.filter((t) => t.text.includes(f.wt) && /stopped trying/.test(t.text));
{
  const f = await fixture({ land: false });
  const first = await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  check("(25) gave up: parked, and the manager is told once", db.getWedgedWorktree(f.wt)?.needsHuman === true && gaveUpNotes(f).length === 1);
  check("(25) neither the log, the note nor the warning says to delete", ![...first.lines, ...gaveUpNotes(f).map((t) => t.text), first.value.warning ?? ""].some((l) => /delete (it|the)|remove the folder/i.test(l)));
  await quiet(() => giveUp.sweepWedgedWorktreesOnce());
  check("(25) a later pass does not tell again", gaveUpNotes(f).length === 1);
  const before = movesOf(f.wt);
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  check("(25) an unforced confirm makes one real try, and the folder stays held", movesOf(f.wt) === before + 5 && fs.existsSync(f.wt) && gaveUpNotes(f).length === 1);
  held.delete(f.wt);
  const forced = await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr, undefined, true));
  check("(25) forceRemoveWorktree:true tries again, and the folder goes", !fs.existsSync(f.wt) && movesOf(f.wt) === before + 6 && db.getWedgedWorktree(f.wt) === undefined && !/GIVEN UP/.test(forced.value.warning ?? ""));
}
{
  const f = await fixture({ land: false, manager: false });
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  check("(25) nobody live: not stored as told", db.getWedgedWorktree(f.wt)?.told === undefined && gaveUpNotes(f).length === 0);
  db.insertSession({ ...f.row, id: `${f.id}-mgr2`, cwd: f.repo, role: "manager", processState: "live" });
  await quiet(() => giveUp.sweepWedgedWorktreesOnce());
  await quiet(() => giveUp.sweepWedgedWorktreesOnce());
  check("(25) ... the next manager is told, once", gaveUpNotes(f).length === 1 && gaveUpNotes(f)[0].id === `${f.id}-mgr2`);
  held.delete(f.wt);
  fs.rmSync(f.wt, { recursive: true, force: true });
  await quiet(() => giveUp.sweepWedgedWorktreesOnce());
  check("(25) folder cleared by hand: the entry and the landed branch go", db.getWedgedWorktree(f.wt) === undefined && !branchThere(f));
}

// (25b) Given up, with a git operation open: forcing keeps it and says how to end it; ended, forcing works.
{
  const f = await fixture({ land: false });
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  held.delete(f.wt);
  git(f.wt, "bisect", "start");
  const kept = await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr, undefined, true));
  const w = kept.value.warning ?? "";
  check("(25) forced with an operation open: kept, the answer names it and says to force again after", fs.existsSync(path.join(f.wt, "f.txt")) && /bisect/.test(w) && /bisect reset/.test(w) && /worker_merge_confirm makes one more try/.test(w));
  git(f.wt, "bisect", "reset");
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr, undefined, true));
  check("(25) ... and after it is ended, forcing removes the folder", !fs.existsSync(f.wt));
}

// (44) A given-up entry keeps the sweep armed, so a folder cleared by hand is tidied without a restart.
{
  const armed = new SessionService(db, pty, new OrchestrationControl(), {
    moveDir: (from, to) => { if (held.has(from)) throw new Error("EBUSY (stand-in)"); fs.renameSync(from, to); },
    moveRetryDelaysMs: [1],
    wedgeGiveUpAttempts: 2,
    wedgeSweepIntervalMs: 100,
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
  });
  const f = await fixture({ land: false });
  check("(44) premise: nothing else is listed that would keep the sweep armed", db.listWedgedWorktrees().length === 0);
  const until = async (done) => { for (let i = 0; i < 500 && !done(); i++) await sleep(20); return done(); };
  let gaveUp = false;
  let tidied = false;
  await quiet(async () => {
    await armed.confirmWorkerMerge(f.mgr, f.wkr); // first failed try: listed, the sweep is armed
    gaveUp = await until(() => db.getWedgedWorktree(f.wt)?.gaveUp === true); // the timer's try is the second
    await sleep(300); // that pass is over
    held.delete(f.wt);
    fs.rmSync(f.wt, { recursive: true, force: true });
    tidied = await until(() => db.getWedgedWorktree(f.wt) === undefined);
  });
  check("(44) the timer's own try gave up", gaveUp);
  check("(44) ... and the sweep stayed armed: the cleared folder's entry and landed branch go", tidied && !branchThere(f));
  clearInterval(armed.wedgeSweepTimer);
  done(f);
}

// (26) A doctrine file a person wrote is time-checked like an ignored one: status work never lists it.
{
  const f = await fixture();
  put(f.wt, "AGENTS.md", "a person's\n");
  check("(26) a later AGENTS.md: the retry keeps the folder and names it", (await retry(f)) && notesFor(f).some((t) => t.text.includes("AGENTS.md")));
  done(f);
}
{
  const f = await fixture({ land: false });
  put(f.wt, "AGENTS.md", "injected\n");
  await clockPast(path.join(f.wt, "AGENTS.md"));
  await land(f);
  check("(26) one from before the first try does not keep it", (await retry(f)) === false);
}

// (27) The time a later try compares with is the START of the first try: what is written during it is new.
{
  const f = await fixture({ land: false });
  const atMove = (k) => onNextMove.set(f.wt, () => (k > 1 ? atMove(k - 1) : (sleepSync(40), put(f.wt, ".env", "second\n"), sleepSync(40))));
  atMove(5); // the last try: no look comes after it
  await land(f);
  check("(27) written during the first try, after its last look: a later try keeps the folder", await retry(f));
  done(f);
}

// (28) Force means no look, also at a later try.
{
  const f = await fixture();
  put(f.wt, "person.md", "mine\n");
  held.delete(f.wt);
  await land(f, true);
  check("(28) forced, on a listed folder with a new file inside: removed, as asked", !fs.existsSync(f.wt));
}

// (29) A look that stopped at its bound is not a clean one.
{
  const dir = path.join(WORKTREES_DIR, "bound", "x");
  put(dir, "a.txt", "a\n");
  const look = await lookBeforeRetry(path.join(LOOM_HOME, "no-repo"), dir, Date.now() + 60_000, { timeoutMs: -1 });
  check("(29) a look that ran out of its bound keeps the folder", look.keep === true && look.truncated === true);
  const f = await fixture();
  if (look.keep) await quiet(() => sessions.noteKeptWorktree(f.repo, f.wt, Date.now(), look));
  check("(29) ... and the note says Loom did not finish looking", notesFor(f).some((t) => /did not finish looking/.test(t.text)));
  done(f);
}

// (30) The moved copy holds no `.git` link: that name belongs to the next cut of the same card.
{
  const stuck = new SessionService(db, pty, new OrchestrationControl(), {
    removeDir: async () => ({ removed: false, killed: false }),
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
  });
  for (const left of listWorktreeTrash(WORKTREES_DIR)) fs.rmSync(left, { recursive: true, force: true });
  const f = await fixture({ land: false, holdIt: false });
  await quiet(() => stuck.gcWorktreeDir(f.repo, f.wt, undefined, {}));
  const copies = listWorktreeTrash(WORKTREES_DIR);
  check("(30) moved, its copy still there, and without the .git link", !fs.existsSync(f.wt) && copies.length === 1 && fs.existsSync(path.join(copies[0], "f.txt")) && !fs.existsSync(path.join(copies[0], ".git")));
  const again = await createWorktree(f.repo, f.id, `${f.id}-card`);
  await quiet(() => sessions.sweepWorktreeTrashOnce());
  check("(30) the same card cut again: deleting the copy touches nothing of it", listWorktreeTrash(WORKTREES_DIR).length === 0 && again.worktreePath === f.wt && fs.existsSync(path.join(f.wt, ".git")) && git(f.wt, "status", "--porcelain", "--untracked-files=no") === "" && git(f.repo, "worktree", "list", "--porcelain").includes(f.branch));
}

// (31) A credential in a file name is masked before it reaches a prompt.
{
  const f = await fixture();
  put(f.wt, "x;token=INVENTEDSECRET.md", "x\n");
  held.delete(f.wt);
  await sweep();
  const text = notesFor(f)[0]?.text ?? "";
  check("(31) the note names the file with its token masked", text.includes("token=***") && !text.includes("INVENTEDSECRET"));
  done(f);
}

// (38) After a give-up an unforced confirm makes one real try, with the look.
{
  const f = await fixture({ land: false });
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  held.delete(f.wt);
  await sleep(40);
  put(f.wt, ".env", "second\n"); // ignored: only the later look sees it
  const kept = (await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr))).value;
  check("(38) unforced after a give-up: a changed ignored file keeps the folder and is named", fs.existsSync(path.join(f.wt, "f.txt")) && /\.env/.test(kept.warning ?? ""));
  const forced = (await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr, undefined, true))).value;
  check("(38) forced after a give-up: the folder goes, and the answer names what was in it", !fs.existsSync(f.wt) && /\.env/.test(forced.warning ?? ""));
}
{
  const f = await fixture({ land: false });
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  held.delete(f.wt);
  await quiet(() => giveUp.confirmWorkerMerge(f.mgr, f.wkr));
  check("(38) unforced after a give-up, nothing new: the folder goes", !fs.existsSync(f.wt) && !branchThere(f));
}

// (39) An entry parked for another reason is never a give-up, however old.
{
  const aged = new SessionService(db, pty, new OrchestrationControl(), { wedgeGiveUpMs: 0, reapWorktreeProcesses: async () => ({ killedPids: [] }) });
  const f = await fixture();
  db.markWorktreeNeedsHuman(f.wt);
  await quiet(() => aged.sweepWedgedWorktreesOnce());
  check("(39) parked for another reason: not told as a give-up", gaveUpNotes(f).length === 0);
  held.delete(f.wt);
  fs.rmSync(f.wt, { recursive: true, force: true });
  await quiet(() => aged.sweepWedgedWorktreesOnce());
  check("(39) ... and its entry is left for a human", db.getWedgedWorktree(f.wt) !== undefined);
  done(f);
}

// (40) An entry as main writes it (parked, no give-up mark): a confirm makes one try, with the looks.
const parkAsMain = (wt, repo) => {
  for (let i = 0; i < 51; i++) db.recordWorktreeWedgeAttempt(wt, repo, "removal wedged");
  db.markWorktreeNeedsHuman(wt);
};
{
  const f = await fixture({ land: false, holdIt: false });
  parkAsMain(f.wt, f.repo);
  const res = await land(f);
  check("(40) an old give-up: the confirm makes the try and the folder goes", res.merged === true && !fs.existsSync(f.wt) && movesOf(f.wt) === 1 && !branchThere(f));
}
{
  const f = await fixture({ land: false });
  parkAsMain(f.wt, f.repo);
  const res = await land(f);
  check("(40) ... and when the try fails it is still a give-up, now marked", movesOf(f.wt) === 5 && db.getWedgedWorktree(f.wt)?.gaveUp === true && /GIVEN UP/.test(res.warning ?? ""));
  done(f);
}

// (41) Parked for another reason: no try where the reason still holds, and no promise of one.
{
  const f = await fixture({ land: false, holdIt: false });
  const outside = path.join(LOOM_HOME, `${f.id}-outside`);
  git(f.repo, "worktree", "remove", "--force", f.wt);
  git(f.repo, "worktree", "add", "-q", outside, f.branch);
  db.insertSession({ ...f.row, id: `${f.id}-out`, cwd: outside, role: "worker", parentSessionId: f.mgr, taskId: `${f.id}-card`, worktreePath: outside, branch: f.branch });
  parkAsMain(outside, f.repo);
  const res = (await quiet(() => sessions.confirmWorkerMerge(f.mgr, `${f.id}-out`))).value;
  check("(41) a refused path: no try, and no promise of one", fs.existsSync(path.join(outside, "f.txt")) && movesOf(outside) === 0 && !/one more try/.test(res.warning ?? ""));
}
{
  const f = await fixture({ land: false, holdIt: false });
  parkAsMain(f.wt, f.repo);
  db.insertSession({ ...f.row, id: `${f.id}-inside`, cwd: path.join(f.wt, "sub"), role: "worker", worktreePath: path.join(f.wt, "sub"), processState: "live" });
  const res = await land(f);
  check("(41) another session's worktree inside it: no try, and no promise of one", fs.existsSync(path.join(f.wt, "f.txt")) && movesOf(f.wt) === 0 && /overlaps/.test(res.warning ?? "") && !/one more try/.test(res.warning ?? ""));
  db.deleteSession(`${f.id}-inside`);
  done(f);
}

// (45) Two stored entries for one folder (written by an older daemon) are read as one that loses neither mark.
// LAST: it overwrites the whole list.
{
  const wt = path.join(WORKTREES_DIR, "dup", "x");
  const entry = (at, extra) => ({ worktreePath: wt, repoPath: LOOM_HOME, attempts: 1, reason: "r", needsHuman: true, firstWedgedAt: at, lastAttemptAt: at, ...extra });
  db.setMeta("worktree_wedged", JSON.stringify([
    entry("2026-01-01T00:00:00.000Z", {}),
    entry("2026-01-02T00:00:00.000Z", { gaveUp: true, notClean: true, landed: { branch: "loom/x", tip: "abc" } }),
  ]));
  const one = db.listWedgedWorktrees();
  check("(45) one entry, from the earliest, that keeps the later one's give-up, landed and not-clean marks", one.length === 1 && one[0].firstWedgedAt.startsWith("2026-01-01") && one[0].gaveUp === true && one[0].notClean === true && one[0].landed?.branch === "loom/x");
  db.clearWedgedWorktree(wt);
}

process.exit(finish());
