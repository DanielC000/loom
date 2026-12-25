import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5e7ad920: the same promises through the doors a manager really goes through (worker_merge_confirm is
// confirmWorkerMergeTracked, worker_spawn is spawnWorkerTracked), what a forced removal names, and a
// `git worktree list` that answers nothing. Setup: _worktree-leftover-fixture.mjs.
// Run: 1) build the daemon, 2) node test/worktree-leftover-doors.mjs
import fs from "node:fs";
import path from "node:path";
import {
  OrchestrationControl, SessionService, check, clockPast, db, done, finish, fixture, git, held, moves, movesOf, pty, put, quiet,
} from "./_worktree-leftover-fixture.mjs";

const { listCheckedOutBranches } = await import("../dist/git/worktrees.js");
const { freshMintNote } = await import("../dist/mcp/orchestration.js");

const opts = {
  moveDir: (from, to) => { moves.push(from); if (held.has(from)) throw new Error("EBUSY (stand-in)"); fs.renameSync(from, to); },
  moveRetryDelaysMs: [1, 1, 1, 1],
  syncAttachBudgetMs: 600_000,
  reapWorktreeProcesses: async () => ({ killedPids: [] }),
};
const service = (extra = {}) => new SessionService(db, pty, new OrchestrationControl(), { ...opts, ...extra });
const confirm = async (s, f, force) => (await quiet(() => s.confirmWorkerMergeTracked(f.mgr, f.wkr, force))).value;

// (46) After a give-up, worker_merge_confirm really makes its try, every time it is called, and never speaks of force.
{
  const giveUp = service({ wedgeGiveUpAttempts: 1 });
  const f = await fixture({ land: false });
  const first = await confirm(giveUp, f);
  check("(46) premise: the landing gave up on the held folder", first.ok && first.value.merged === true && db.getWedgedWorktree(f.wt)?.needsHuman === true);
  const before = movesOf(f.wt);
  const again = await confirm(giveUp, f);
  check("(46) a second confirm is not served from the cache: it makes a try", again.ok && !again.cacheHit && movesOf(f.wt) === before + 5 && fs.existsSync(f.wt));
  check("(46) ... and says why it ran, without a word about force", again.freshMint?.reason === "parked-folder" && !/force/i.test(freshMintNote(again.freshMint)));
  held.delete(f.wt);
  const third = await confirm(giveUp, f);
  check("(46) the holder gone, nothing of a person's in it: the next confirm removes the folder", !third.cacheHit && !fs.existsSync(f.wt) && db.getWedgedWorktree(f.wt) === undefined);
  const fourth = await confirm(giveUp, f);
  check("(46) control: with no parked folder the answer is served from the cache again", !!fourth.cacheHit);
}
{
  const giveUp = service({ wedgeGiveUpAttempts: 1 });
  const f = await fixture({ land: false });
  await confirm(giveUp, f);
  held.delete(f.wt);
  await clockPast(path.join(f.wt, "f.txt"));
  put(f.wt, ".env", "second\n");
  for (const call of ["first", "second"]) {
    const res = await confirm(giveUp, f);
    check(`(46) with a person's file, ${call} call: the folder stays and the answer names the file`, !res.cacheHit && fs.existsSync(path.join(f.wt, "f.txt")) && /\.env/.test(res.value?.warning ?? ""));
  }
  done(f);
}

// (47) A forced removal looks first and names what goes, before it goes: listed or not.
const forced = async (f) => {
  let namedBeforeTheMove = false;
  const lines = [];
  const s = service({ moveDir: (from, to) => { namedBeforeTheMove = lines.some((l) => l.includes("person.md")); fs.renameSync(from, to); } });
  const saved = [console.log, console.warn];
  console.log = console.warn = (...a) => lines.push(a.join(" "));
  try {
    const res = await s.confirmWorkerMergeTracked(f.mgr, f.wkr, true);
    return { namedBeforeTheMove, warning: res.value?.warning ?? "" };
  } finally { [console.log, console.warn] = saved; }
};
{
  const f = await fixture(); // listed, not given up
  put(f.wt, "person.md", "mine\n");
  held.delete(f.wt);
  const res = await forced(f);
  check("(47) forced, a listed folder: it goes, and the answer names the file", !fs.existsSync(f.wt) && /person\.md/.test(res.warning));
  check("(47) ... and the log named it before the move", res.namedBeforeTheMove === true);
}
{
  const f = await fixture({ land: false, holdIt: false });
  put(f.wt, "person.md", "mine\n");
  await confirm(service(), f);
  check("(47) premise: an unforced landing keeps the folder for the file and lists nothing", fs.existsSync(path.join(f.wt, "person.md")) && db.getWedgedWorktree(f.wt) === undefined);
  const res = await forced(f);
  check("(47) forced, a folder that is not listed: it goes, and the answer names the file", !fs.existsSync(f.wt) && /forceRemoveWorktree:true took[^]*person\.md/.test(res.warning));
  check("(47) ... and the log named it before the move", res.namedBeforeTheMove === true);
}
{
  const f = await fixture();
  held.delete(f.wt);
  const res = await forced(f);
  check("(47) control: forced on a folder with nothing new in it names nothing", !fs.existsSync(f.wt) && !/forceRemoveWorktree:true took/.test(res.warning));
}

{
  const f = await fixture();
  git(f.wt, "bisect", "start");
  held.delete(f.wt);
  const res = await forced(f);
  check("(47) forced with a git operation open: the folder goes, and the answer names the operation", !fs.existsSync(f.wt) && /forceRemoveWorktree:true took[^]*bisect/.test(res.warning));
}

// (48) `git worktree list` always prints the main checkout: an empty answer is a failed read, never "nothing is checked out".
{
  const empty = () => ({ raw: async () => "" });
  let threw = false;
  try { await listCheckedOutBranches("no-repo", { gitFactory: empty }); } catch { threw = true; }
  check("(48) an empty worktree list is a failed read", threw);
}

// (49) A landed folder whose entry has no `landed` (as main wrote it), a git operation open in it, and a confirm.
{
  const f = await fixture();
  db.updateWedgedWorktree(f.wt, { landed: undefined, whole: undefined });
  put(f.wt, "staged.txt", "a person's\n");
  git(f.wt, "add", "staged.txt");
  git(f.wt, "bisect", "start");
  held.delete(f.wt);
  const restarted = service(); // no cached verdict: as after the restart that brings this change
  await confirm(restarted, f);
  check("(49) the entry stays, and now knows that the branch landed", db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch && fs.existsSync(path.join(f.wt, "staged.txt")));
  check("(49) ... and is held for the operation, so that no sweep tries the folder meanwhile", db.getWedgedWorktree(f.wt)?.heldForOperation === true);
  git(f.wt, "bisect", "reset");
  db.updateTask(`${f.id}-card`, { columnKey: "backlog" });
  const main = git(f.repo, "rev-parse", "HEAD");
  const spawn = (await quiet(() => restarted.spawnWorkerTracked(f.mgr, { taskId: `${f.id}-card`, agentId: `${f.id}-ag`, kickoffPrompt: "GO" }))).value;
  check("(49) worker_spawn on the card is refused, and main is untouched", spawn.ok === false && /LANDED run/.test(spawn.error?.message ?? "") && git(f.repo, "rev-parse", "HEAD") === main);
  done(f);
}

process.exit(finish());
