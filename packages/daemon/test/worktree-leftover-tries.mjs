import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5e7ad920: the looks before the FIRST move and between the tries of one removal, a commit made meanwhile and a
// detached HEAD. Setup: _worktree-leftover-fixture.mjs. Siblings: worktree-leftover-look.mjs, worktree-leftover-giveup.mjs.
// Run: 1) build the daemon, 2) node test/worktree-leftover-tries.mjs
import fs from "node:fs";
import path from "node:path";
import {
  LOOM_HOME, OrchestrationControl, SessionService, branchThere, check, db, done, duringReap, finish, fixture, git, held,
  land, movesOf, notesFor, onNextMove, pty, put, quiet, respawnError, retry, sessions, sleepSync, sweep, told,
} from "./_worktree-leftover-fixture.mjs";

const { headReached, lookBeforeRetry, readWorktreeUncommittedState, removeWorktree } = await import("../dist/git/worktrees.js");
const { simpleGit } = await import("simple-git");

// (19) A move that fails is followed by a new LOOK before every further try: what is written between two tries stays.
const corruptIndex = (f) => {
  const adminDir = fs.readFileSync(path.join(f.wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
  fs.writeFileSync(path.join(adminDir, "index"), "not an index\n");
};
const betweenTries = {
  "a new file": (f) => put(f.wt, "person.md", "mine\n"),
  "a changed ignored file": (f) => put(f.wt, ".env", "second\n"),
  "a look that fails": (f) => corruptIndex(f),
};
for (const [label, write] of Object.entries(betweenTries)) {
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => { sleepSync(40); write(f); });
  const res = await land(f);
  const entry = db.getWedgedWorktree(f.wt);
  check(`(19) landing, ${label} between tries: merged, the folder is KEPT and not moved again`, res.merged === true && fs.existsSync(path.join(f.wt, "f.txt")) && movesOf(f.wt) === 1);
  check(`(19) landing, ${label}: listed whole with the landed branch, which still exists`, entry?.whole === true && entry?.landed?.branch === f.branch && entry?.attempts === 0 && branchThere(f));
  check(`(19) landing, ${label}: told once, and the warning says so`, notesFor(f).length === 1 && /was NOT removed/.test(res.warning ?? ""));
  const named = { "a new file": /person\.md/, "a changed ignored file": /\.env/, "a look that fails": /could not check/ }[label];
  check(`(19) landing, ${label}: the warning itself says what is there`, named.test(res.warning ?? ""));
  await sweep();
  check(`(19) landing, ${label}: a later pass still keeps it`, fs.existsSync(path.join(f.wt, "f.txt")));
  done(f);
}
{
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => {});
  await land(f);
  check("(19) landing, nothing written between tries: the second try removes the folder and the branch", !fs.existsSync(f.wt) && movesOf(f.wt) === 2 && db.getWedgedWorktree(f.wt) === undefined && !branchThere(f));
}
{
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => { sleepSync(40); put(f.wt, "person.md", "mine\n"); });
  await land(f, true);
  check("(19) a forced landing does not look between tries", !fs.existsSync(f.wt) && movesOf(f.wt) === 2);
}
// A later try by the wedge sweep: its first look passes, its move fails, and only then is something written.
{
  const f = await fixture();
  held.delete(f.wt);
  const before = movesOf(f.wt);
  onNextMove.set(f.wt, () => put(f.wt, "person.md", "mine\n"));
  await sweep();
  check("(19) sweep, a new file between tries: kept, no further move", fs.existsSync(path.join(f.wt, "person.md")) && movesOf(f.wt) === before + 1);
  check("(19) sweep: told once, no attempt counted", notesFor(f).length === 1 && db.getWedgedWorktree(f.wt)?.attempts === 1);
  done(f);
}

// (20) The same with a REAL process standing in the folder and the REAL waits (win32: that is what fails the move).
if (process.platform !== "win32") {
  console.log("SKIP  (20) win32 only: elsewhere a process standing in a folder does not stop its move");
} else {
  const { spawn } = await import("node:child_process");
  const f = await fixture({ land: false, holdIt: false });
  const child = spawn(process.execPath, ["-e", "process.stdin.once('data', () => { require('fs').writeFileSync('person.md', 'mine\\n'); process.exit(0); });"], { cwd: f.wt, stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise((r) => child.once("exit", r));
  let failed = 0;
  const real = new SessionService(db, pty, new OrchestrationControl(), {
    moveDir: (from, to) => {
      try { fs.renameSync(from, to); } catch (e) {
        // Told to save only once a try has failed, so it is certainly after the first look.
        if (from === f.wt && ++failed === 1) child.stdin.write("save\n");
        throw e;
      }
    },
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
  });
  try {
    const res = (await quiet(() => real.confirmWorkerMerge(f.mgr, f.wkr))).value;
    await exited;
    check("(20) the move did fail on the real process", failed >= 1 && res.merged === true);
    check("(20) what it saved before it ended is still there", fs.existsSync(path.join(f.wt, "person.md")) && fs.existsSync(path.join(f.wt, "f.txt")));
    check("(20) ... and it is named to the manager", notesFor(f).some((t) => t.text.includes("person.md")));
    check("(20) ... and in the landing's warning", (res.warning ?? "").includes("person.md"));
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
  done(f);
}

// (19c) A git operation opened between two tries ends them, whatever the status says.
{
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => git(f.wt, "bisect", "start"));
  const res = await land(f);
  check("(19) bisect started between tries: kept, not moved again, branch kept", res.merged === true && fs.existsSync(path.join(f.wt, "f.txt")) && movesOf(f.wt) === 1 && branchThere(f));
  check("(19) ... and the warning names the operation", /bisect/i.test(res.warning ?? ""));
  done(f);
}

// (21) A git operation opened in a LANDED folder keeps it, and does not make Loom forget that it is landed.
const releaseNotes = (f) => notesFor(f).filter((t) => /git operation|cherry-pick|bisect/i.test(t.text));
{
  const f = await fixture();
  const home = git(f.repo, "rev-parse", "--abbrev-ref", "HEAD");
  git(f.repo, "checkout", "-q", "-b", "side", "HEAD~1");
  put(f.repo, "f.txt", "other\n");
  git(f.repo, "add", "f.txt");
  git(f.repo, "commit", "-qm", "side");
  git(f.repo, "checkout", "-q", home);
  put(f.wt, "owner-notes.md", "a person's\n");
  try { git(f.wt, "cherry-pick", "side"); } catch { /* the conflict is the point */ }
  held.delete(f.wt);
  const before = movesOf(f.wt);
  await sweep(); await sweep();
  check("(21) cherry-pick open: nothing is moved, and the entry still knows the branch landed", fs.existsSync(path.join(f.wt, "owner-notes.md")) && movesOf(f.wt) === before && db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  check("(21) ... and the manager is told once", releaseNotes(f).length === 1);
  git(f.wt, "cherry-pick", "--abort");
  check("(21) cherry-pick ended: a re-spawn is refused", /LANDED run/.test(await respawnError(f)) && fs.existsSync(path.join(f.wt, "owner-notes.md")));
  await sweep();
  check("(21) ... the sweep then looks again, and keeps the person's file", fs.existsSync(path.join(f.wt, "owner-notes.md")));
  git(f.wt, "bisect", "start");
  await sweep();
  check("(21) ... a SECOND operation opened later is told again: the held mark was taken off", releaseNotes(f).length === 2);
  git(f.wt, "bisect", "reset");
  fs.renameSync(path.join(f.wt, "owner-notes.md"), path.join(LOOM_HOME, `${f.id}-moved`));
  await sweep();
  check("(21) ... and removes folder and branch once it is moved out", !fs.existsSync(f.wt) && db.getWedgedWorktree(f.wt) === undefined && !branchThere(f));
}
// The operation is opened in the LAST of a landing's tries, so that no look between tries can see it.
{
  const f = await fixture({ land: false });
  const atMove = (k) => onNextMove.set(f.wt, () => (k > 1 ? atMove(k - 1) : git(f.wt, "bisect", "start")));
  atMove(5);
  await land(f);
  check("(21) operation opened during the landing's last try: listed with the landed branch", db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  git(f.wt, "bisect", "reset");
  check("(21) ... and a re-spawn is refused once it is ended", /LANDED run/.test(await respawnError(f)));
  done(f);
}

// (22) A commit on the branch between two tries, or before a later one, stays on its branch and is reported.
const commitLate = (f) => { put(f.wt, "late.txt", "late\n"); git(f.wt, "add", "late.txt"); git(f.wt, "commit", "-qm", "late work"); };
const lateOnBranchOnly = (f) => branchThere(f) && git(f.repo, "log", "--format=%s", f.branch).includes("late work") && !git(f.repo, "log", "--format=%s").includes("late work");
const retainEvents = (f) => db.listEventsForBranch(f.branch, "merge_branch_retained").length;
{
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => commitLate(f));
  const res = await land(f);
  check("(22) commit between a landing's tries: still on its branch and not on main", res.merged === true && lateOnBranchOnly(f));
  check("(22) ... and the manager is told it did not land, and the branch is held", /advanced after this merge landed/.test(res.warning ?? "") && retainEvents(f) === 1);
}
{
  const f = await fixture();
  commitLate(f);
  held.delete(f.wt);
  await sweep(); await sweep();
  const said = told.filter((t) => t.text.includes(f.branch) && /advanced after this merge landed/.test(t.text));
  check("(22) commit before the retry removes the folder: still on its branch and not on main", !fs.existsSync(f.wt) && lateOnBranchOnly(f));
  check("(22) ... and the manager is told once, and the branch is held", said.length === 1 && retainEvents(f) === 1);
}

// (23) The FIRST move looks at uncommitted work too: what is saved after the caller's own check stays.
const removeNow = async (f, opts = {}) => (await quiet(() => sessions.gcWorktreeDir(f.repo, f.wt, undefined, opts))).value.outcome;
{
  const f = await fixture({ land: false, holdIt: false });
  duringReap.set(f.wt, () => put(f.wt, "person.md", "mine\n"));
  const out = await removeNow(f);
  check("(23) a file saved between the caller's check and the first move: kept, no move", out === "dirty-retained" && fs.existsSync(path.join(f.wt, "person.md")) && movesOf(f.wt) === 0);
  check("(23) ... and a forced removal still takes it", (await removeNow(f, { forceRemoveWorktree: true })) === "removed" && !fs.existsSync(f.wt));
}
{
  const f = await fixture({ land: false, holdIt: false });
  duringReap.set(f.wt, () => put(f.wt, ".env", "a dying helper's\n"));
  check("(23) an ignored file written then does not count at the first try", (await removeNow(f)) === "removed" && movesOf(f.wt) === 1);
}
// (23b) At a landing, a file written during the process reap is seen by the landing's own check.
{
  const f = await fixture({ land: false, holdIt: false });
  duringReap.set(f.wt, () => put(f.wt, "person.md", "mine\n"));
  const res = await land(f);
  check("(23) a landing: a file saved during the reap stays, and no move is tried", res.merged === true && fs.existsSync(path.join(f.wt, "person.md")) && movesOf(f.wt) === 0 && /person\.md/.test(res.warning ?? ""));
}

// (33) A commit made on a detached HEAD while Loom ends the processes: no ref reaches it, so the folder stays.
const detachAndCommit = (wt) => { git(wt, "checkout", "-q", "--detach"); put(wt, "d.txt", "d\n"); git(wt, "add", "d.txt"); git(wt, "commit", "-qm", "on no branch"); return git(wt, "rev-parse", "HEAD"); };
const stillStandsOn = (wt, sha) => sha !== "" && fs.existsSync(path.join(wt, ".git")) && git(wt, "rev-parse", "HEAD") === sha;
{
  const f = await fixture({ land: false, holdIt: false });
  let sha = "";
  duringReap.set(f.wt, () => { sha = detachAndCommit(f.wt); });
  const out = await removeNow(f);
  check("(33) a removal: a detached commit made before the first move keeps the folder", out !== "removed" && stillStandsOn(f.wt, sha));
  done(f);
}
{
  const f = await fixture({ land: false, holdIt: false });
  let sha = "";
  duringReap.set(f.wt, () => { sha = detachAndCommit(f.wt); });
  const res = await land(f);
  check("(33) a landing: the same, and the answer says that HEAD is off its branch", res.merged === true && stillStandsOn(f.wt, sha) && /HEAD/.test(res.warning ?? ""));
  check("(33) ... and the landed branch is kept and remembered", branchThere(f) && db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  done(f);
}

// (34) HEAD detached between a landing's tries: git no longer lists the branch as checked out.
{
  const f = await fixture({ land: false, holdIt: false });
  onNextMove.set(f.wt, () => detachAndCommit(f.wt));
  await land(f);
  check("(34) detached between tries: the folder stays", fs.existsSync(path.join(f.wt, "f.txt")) && movesOf(f.wt) === 1);
  check("(34) ... its landed branch is not deleted and the entry knows it", branchThere(f) && db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  check("(34) ... and a re-spawn is refused", /LANDED run/.test(await respawnError(f)));
  done(f);
}

// (35) A look between tries that THROWS keeps the folder, lists it and tells somebody.
{
  const f = await fixture({ land: false, holdIt: false });
  const real = sessions.openOperationIn;
  let broken = false;
  sessions.openOperationIn = async function (repo, wt) { if (broken && wt === f.wt) { broken = false; throw new Error("seam: the look threw"); } return real.call(this, repo, wt); };
  onNextMove.set(f.wt, () => { broken = true; });
  let res;
  try { res = await land(f); } finally { delete sessions.openOperationIn; }
  check("(35) a look that throws: the folder stays", res.merged === true && fs.existsSync(path.join(f.wt, "f.txt")) && movesOf(f.wt) === 1);
  check("(35) ... it is listed, with the landed branch", db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  check("(35) ... and the manager is told that Loom could not check it", notesFor(f).some((t) => /could not check what is in it/.test(t.text)));
  done(f);
}

// (43) removeWorktree itself reads a look that throws as "keep": no move is tried.
{
  const f = await fixture({ land: false, holdIt: false });
  let tried = 0;
  const out = (await quiet(() => removeWorktree(f.repo, f.wt, {
    keepBeforeMove: async () => { throw new Error("seam: the look threw"); },
    moveDir: () => { tried++; throw new Error("EBUSY (stand-in)"); },
    moveRetryDelaysMs: [1],
  }))).value;
  check("(43) a look that throws out of the removal: kept, and no move is tried", out.kept === true && out.removed === false && tried === 0 && fs.existsSync(path.join(f.wt, "f.txt")));
  done(f);
}

// (36) A detached HEAD keeps the folder only when no branch and no tag reaches its commit.
{
  const f = await fixture({ land: false, holdIt: false });
  git(f.wt, "checkout", "-q", "--detach");
  await land(f);
  check("(36) a landing with HEAD detached at the branch's own tip: folder and branch go", !fs.existsSync(f.wt) && !branchThere(f));
}
{
  const f = await fixture();
  git(f.wt, "checkout", "-q", "--detach");
  check("(36) a later try on the same state removes it too", (await retry(f)) === false);
  done(f);
}
{
  const f = await fixture({ land: false, holdIt: false });
  const sha = detachAndCommit(f.wt);
  git(f.repo, "update-ref", "refs/remotes/origin/x", sha);
  await land(f);
  check("(36) a commit only a remote-tracking ref reaches keeps the folder", stillStandsOn(f.wt, sha));
  git(f.repo, "tag", "keep-it", sha);
  check("(36) ... once a tag holds it, the folder goes", (await retry(f)) === false);
  done(f);
}
{
  const broken = () => ({ raw: async () => { throw new Error("seam: no read"); } });
  check("(37) a failed read of HEAD or of the refs counts as not reached", typeof headReached === "function" && (await headReached(LOOM_HOME, LOOM_HOME, { gitFactory: broken })) === false);
}

// (42) A `git status` that fails with no output is not a clean tree: simple-git calls it a success with "".
{
  const f = await fixture({ land: false, holdIt: false });
  put(f.wt, "person.md", "mine\n");
  // Real git ending with code 1 and nothing on either stream: a config key that is not there.
  const silent = () => ({ raw: () => simpleGit(f.wt).raw(["config", "--get", "loom.no-such-key"]) });
  check("(42) premise: simple-git reports such a run as a success with no output", (await silent().raw()) === "");
  const state = await readWorktreeUncommittedState(f.repo, f.wt, { gitFactory: silent });
  check("(42) the dirty check does not call it clean, so the folder is kept", state.state === "unknown");
  check("(42) ... nor does the later look", (await lookBeforeRetry(f.repo, f.wt, Date.now(), { gitFactory: silent })).keep === true);
  done(f);
}

process.exit(finish());
