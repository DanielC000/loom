import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5e7ad920: what a manager is told about a listed or a given-up folder and about a forced removal, a worktree list
// that cannot be read while the folder goes, and rows for what seeded faults had survived.
// Setup: _worktree-leftover-fixture.mjs.
// Run: 1) build the daemon, 2) node test/worktree-leftover-listed.mjs
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { requireHermeticEnv } from "./_guard.mjs";
import {
  LOOM_HOME, OrchestrationControl, SessionService, branchThere, check, clockPast, createWorktree, dayPasses, db, done,
  duringReap, finish, fixture, git, held, moves, nextId, pty, put, quiet, respawnError, sessions, sweep, told,
} from "./_worktree-leftover-fixture.mjs";

requireHermeticEnv();
const { OrchestrationMcpRouter, cacheHitNote } = await import("../dist/mcp/orchestration.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");

const opts = {
  moveDir: (from, to) => { moves.push(from); if (held.has(from)) throw new Error("EBUSY (stand-in)"); fs.renameSync(from, to); },
  moveRetryDelaysMs: [1, 1, 1, 1],
  syncAttachBudgetMs: 600_000,
  reapWorktreeProcesses: async () => ({ killedPids: [] }),
};
const service = (extra = {}) => new SessionService(db, pty, new OrchestrationControl(), { ...opts, ...extra });
const confirm = async (s, f, force) => (await quiet(() => s.confirmWorkerMergeTracked(f.mgr, f.wkr, force))).value;
const forced = async (f) => (await confirm(service(), f, true)).value?.warning ?? "";
const detachAndCommit = (wt) => { git(wt, "checkout", "-q", "--detach"); put(wt, "d.txt", "d\n"); git(wt, "add", "d.txt"); git(wt, "commit", "-qm", "on no branch"); return git(wt, "rev-parse", "HEAD"); };
/** Make the worktree list unreadable for the deletion of a landed branch only: its git runs into its bound. */
const unreadable = (s) => {
  const real = s.deleteLandedBranch;
  s.deleteLandedBranch = async function (...args) {
    const bound = this.gitOpMs;
    this.gitOpMs = 1;
    try { return await real.apply(this, args); } finally { this.gitOpMs = bound; }
  };
  return () => { delete s.deleteLandedBranch; };
};
const keptNotes = (f) => told.filter((t) => t.text.includes(f.wt) && / is KEPT, not removed/.test(t.text));

// (50) Forced, and Loom cannot look: the answer says so, and does not say that the folder is kept.
{
  const f = await fixture();
  const adminDir = fs.readFileSync(path.join(f.wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
  fs.writeFileSync(path.join(adminDir, "index"), "not an index\n");
  held.delete(f.wt);
  const warning = await forced(f);
  check("(50) forced after a failed look: the folder goes and the answer says Loom could not check", !fs.existsSync(f.wt) && /could not check what was in it/.test(warning));
  check("(50) ... and nowhere that it is kept", !/is kept|looked at again/.test(warning));
}

// (51) Forced with a detached HEAD: the answer names the commit and how to get it back.
{
  const f = await fixture();
  const sha = detachAndCommit(f.wt);
  held.delete(f.wt);
  const warning = await forced(f);
  check("(51) forced, detached HEAD: the answer names the commit and the command that brings it back", !fs.existsSync(f.wt) && warning.includes(`git branch <name> ${sha}`));
  check("(51) ... and gives no advice that no longer works", !/a branch of its own/.test(warning));
  git(f.repo, "branch", "rescue", sha);
  check("(51) control: the command does bring it back", git(f.repo, "log", "-1", "--format=%s", "rescue") === "on no branch");
}

// (52) A folder that is listed but NOT given up: the confirm runs for real too.
{
  const s = service();
  const f = await fixture({ land: false });
  await confirm(s, f);
  check("(52) premise: listed, not given up", db.getWedgedWorktree(f.wt)?.needsHuman === false);
  held.delete(f.wt);
  await clockPast(path.join(f.wt, "f.txt"));
  put(f.wt, ".env", "second\n");
  const res = await confirm(s, f);
  check("(52) a second confirm on a listed folder is not served from the cache", !res.cacheHit && res.freshMint?.reason === "parked-folder");
  check("(52) ... it keeps the folder and names the person's file", fs.existsSync(path.join(f.wt, "f.txt")) && /\.env/.test(res.value?.warning ?? ""));
  done(f);
}

// (53) merge_batch, through the tool: its cached answer sends nobody to force while a candidate's folder is listed.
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
  for (const x of ["x", "y"]) {
    db.insertTask({ id: `${id}-${x}`, projectId: id, title: `feat(daemon): ${x}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const w = await createWorktree(repo, id, `${id}-${x}`);
    put(w.worktreePath, `${x}.txt`, "w\n");
    git(w.worktreePath, "add", "-A");
    git(w.worktreePath, "commit", "-qm", `feat(daemon): ${x}`);
    if (x === "x") held.add(w.worktreePath);
    db.insertSession({ ...row, id: `${id}-${x}-wkr`, cwd: w.worktreePath, role: "worker", parentSessionId: `${id}-mgr`, taskId: `${id}-${x}`, worktreePath: w.worktreePath, branch: w.branch });
  }
  const batch = service({ runGate: async () => ({ passed: true, steps: [] }) });
  const server = new OrchestrationMcpRouter(db, batch).buildServer(`${id}-mgr`, "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "wll", version: "0" });
  await client.connect(clientT);
  const call = async () => JSON.parse((await quiet(() => client.callTool({ name: "merge_batch", arguments: { workerSessionIds: [`${id}-x-wkr`, `${id}-y-wkr`] } }))).value.content[0].text);
  await call();
  const again = await call();
  check("(53) premise: the same batch again is served from the cache", again.servedFromCache === true);
  check("(53) ... and its note says to confirm WITHOUT force", /WITHOUT forceRemoveWorktree/.test(again.note ?? "") && !/with forceRemoveWorktree:true/.test(again.note ?? ""));
  check("(53) control: with nothing listed the note still names force", /forceRemoveWorktree:true/.test(cacheHitNote({ identity: "x" }, "op", "worker_merge_confirm")));
  await client.close();
}

// (54) A given-up folder is never told that Loom removes it by itself; the way on is the plain confirm.
{
  const giveUp = () => service({ wedgeGiveUpAttempts: 1 });
  const kinds = {
    "a changed ignored file": (f) => put(f.wt, ".env", "second\n"),
    "uncommitted work": (f) => put(f.wt, "person.md", "mine\n"),
    "an open git operation": (f) => git(f.wt, "bisect", "start"),
  };
  for (const [label, write] of Object.entries(kinds)) {
    const s = giveUp();
    const f = await fixture({ land: false });
    await confirm(s, f);
    held.delete(f.wt);
    await clockPast(path.join(f.wt, "f.txt"));
    write(f);
    const warning = (await confirm(s, f)).value?.warning ?? "";
    check(`(54) given up, ${label}: the answer asks for the plain confirm, not for force`, fs.existsSync(f.wt) && /without forceRemoveWorktree/i.test(warning) && !/with forceRemoveWorktree:true/.test(warning));
    check(`(54) given up, ${label}: neither answer nor note says that Loom removes it by itself`, ![warning, ...keptNotes(f).map((t) => t.text)].some((t) => /removes the folder by itself/.test(t)));
    if (label === "a changed ignored file") {
      const stopped = told.find((t) => t.text.includes(f.wt) && /stopped trying/.test(t.text))?.text ?? "";
      check("(55) the give-up note says to look at later commits first", /commits made on the branch since the landing are not landed unreviewed/i.test(stopped) && /worker_merge first/.test(stopped));
    }
    done(f);
  }
}

// (56) The worktree list cannot be read while a landed folder goes: the entry stays, and the branch goes later.
{
  const f = await fixture();
  held.delete(f.wt);
  const readable = unreadable(sessions);
  await sweep();
  check("(56) the folder goes, the entry stays with the landed branch", !fs.existsSync(f.wt) && db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch && branchThere(f));
  readable();
  await sweep();
  check("(56) ... and a later sweep deletes the branch and drops the entry", !branchThere(f) && db.getWedgedWorktree(f.wt) === undefined);
}
{
  const f = await fixture();
  fs.rmSync(f.wt, { recursive: true, force: true });
  held.delete(f.wt);
  const s = service();
  unreadable(s);
  db.updateTask(`${f.id}-card`, { columnKey: "backlog" });
  const spawn = (await quiet(() => s.spawnWorkerTracked(f.mgr, { taskId: `${f.id}-card`, agentId: `${f.id}-ag`, kickoffPrompt: "GO" }))).value;
  check("(56) a spawn then is refused, and the entry stays", spawn.ok === false && /could not be read/.test(spawn.error?.message ?? "") && db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch);
  done(f);
}
{
  const f = await fixture();
  db.markWorktreeNeedsHuman(f.wt);
  db.updateWedgedWorktree(f.wt, { gaveUp: true, gaveUpTold: true });
  fs.rmSync(f.wt, { recursive: true, force: true });
  held.delete(f.wt);
  const s = service();
  const readable = unreadable(s);
  await quiet(() => s.sweepWedgedWorktreesOnce());
  check("(56) a given-up folder cleared by hand: the entry stays while the list cannot be read", db.getWedgedWorktree(f.wt) !== undefined && branchThere(f));
  readable();
  await quiet(() => s.sweepWedgedWorktreesOnce());
  check("(56) ... and goes with the branch afterwards", db.getWedgedWorktree(f.wt) === undefined && !branchThere(f));
}

// (57) A cached REJECTION is served as before, listed folder or not: it must not be gated again on every call.
{
  const f = await fixture({ land: false });
  db.setProjectConfig(f.id, { orchestration: { gateCommand: "node -e 1" } });
  let gates = 0;
  const s = service({ runGate: async () => { gates++; return { passed: false, steps: [] }; } });
  const first = await confirm(s, f);
  db.recordWorktreeWedgeAttempt(f.wt, f.repo, "listed by hand");
  const ran = gates;
  const again = await confirm(s, f);
  check("(57) premise: a rejected landing", first.value?.merged === false && ran > 0);
  check("(57) the second call replays it and runs no gate", !!again.cacheHit && gates === ran);
  done(f);
}

// (59) Uncommitted work beside a detached HEAD: both are said.
{
  const f = await fixture({ land: false, holdIt: false });
  duringReap.set(f.wt, () => { detachAndCommit(f.wt); put(f.wt, "person.md", "mine\n"); });
  const res = (await confirm(service({ reapWorktreeProcesses: async (p) => { const once = duringReap.get(p); duringReap.delete(p); once?.(); return { killedPids: [] }; } }), f));
  const said = [res.value?.warning ?? "", ...keptNotes(f).map((t) => t.text)].join(" ");
  check("(59) detached and dirty: the file is named and HEAD is said to be off its branch", fs.existsSync(path.join(f.wt, "person.md")) && /person\.md/.test(said) && /HEAD is off its branch/.test(said));
  // (60) ... and the folder is marked whole, so that a re-spawn reuses it instead of setting it aside.
  check("(60) kept at the first look for a detached HEAD: listed whole", db.getWedgedWorktree(f.wt)?.whole === true);
  done(f);
}

// (61) A moved landed branch with no worker row is not said to be held.
{
  const f = await fixture({ holdIt: false });
  git(f.repo, "branch", "stray", "HEAD");
  const before = told.length;
  await quiet(() => service().deleteLandedBranch(f.repo, { branch: "stray", tip: git(f.repo, "rev-parse", "HEAD~1") }, path.join(WORKTREES_DIR, f.id, "nobody")));
  const note = told.slice(before).find((t) => t.text.startsWith("[loom:branch-kept]"))?.text ?? "";
  check("(61) no worker row: the note does not say HELD", note.includes("stray") && !/HELD/.test(note));
}

// (62) A failed try on a parked entry marks the give-up, however few tries it has behind it.
{
  const f = await fixture({ land: false });
  db.recordWorktreeWedgeAttempt(f.wt, f.repo, "removal wedged");
  db.markWorktreeNeedsHuman(f.wt);
  await confirm(service(), f);
  check("(62) a parked entry with two tries: the failed one marks it given up", db.getWedgedWorktree(f.wt)?.gaveUp === true);
  done(f);
}

// (63) Without `.git`: under node_modules the change time is not read (the shared store moves it); elsewhere it is.
for (const [rel, goes] of [["node_modules/p/x.js", true], ["other/x.js", false]]) {
  const f = await fixture({ land: false, holdIt: false });
  git(f.repo, "worktree", "remove", "--force", f.wt);
  put(f.wt, rel, "x\n");
  await clockPast(path.join(f.wt, rel));
  db.insertSession({ ...f.row, id: `${f.id}-late`, cwd: f.wt, role: "worker", taskId: `${f.id}-card`, worktreePath: f.wt, lastActivity: new Date().toISOString() });
  // Written after the session row: once the clock is past it, what changes next is clearly later than that row too.
  put(LOOM_HOME, `${f.id}-after`, "x\n");
  await clockPast(path.join(LOOM_HOME, `${f.id}-after`));
  fs.utimesSync(path.join(f.wt, rel), new Date(2020, 0, 1), new Date(2020, 0, 1)); // moves the change time to now
  const out = (await quiet(() => service().gcWorktreeDir(f.repo, f.wt, undefined, {}))).value.outcome;
  check(`(63) ${rel}, only its change time is new: ${goes ? "removed" : "kept"}`, goes ? out === "removed" : out === "changed-retained");
  done(f);
}

// (64) While a removal of the folder is running, a confirm beside it IS served the cached answer: running for real there
// could meet the landed branch just deleted and answer merged:false. Its note names no force.
{
  const s = service();
  const f = await fixture({ land: false });
  await confirm(s, f);
  const server = new OrchestrationMcpRouter(db, s).buildServer(f.mgr, "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "wll", version: "0" });
  await client.connect(clientT);
  s.moveRetryDelaysMs = [4000]; // the sweep's removal stands in this wait while the confirm is made
  const sweeping = s.sweepWedgedWorktreesOnce(); // not inside quiet(): that would swallow the lines printed meanwhile
  for (let i = 0; i < 1000 && !s.worktreeRemovalInFlight(f.wt); i++) await new Promise((r) => setTimeout(r, 5));
  check("(64) premise: a removal of the listed folder is running", !!s.worktreeRemovalInFlight(f.wt) && db.getWedgedWorktree(f.wt) !== undefined);
  const res = await client.callTool({ name: "worker_merge_confirm", arguments: { workerSessionId: f.wkr } });
  const answer = JSON.parse(res.content[0].text);
  check("(64) the confirm beside it is served the cached merged answer", answer.merged === true && answer.servedFromCache === true);
  check("(64) ... and its note says to confirm WITHOUT force", /WITHOUT forceRemoveWorktree/.test(answer.note ?? "") && !/re-call with forceRemoveWorktree:true/.test(answer.note ?? ""));
  await sweeping;
  await client.close();
  done(f);
}

const adminDirOf = (wt) => path.resolve(wt, fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim());

// (65) Listed, and the admin entry its `.git` names is gone: git can never answer there, so the file times judge it.
{
  const f = await fixture();
  check("(65) premise: the landed folder is listed", db.getWedgedWorktree(f.wt) !== undefined && fs.existsSync(f.wt));
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  put(f.wt, "p.txt", "mine\n");
  put(f.wt, "f.txt", "work, then edited\n");
  held.delete(f.wt);
  await sweep();
  const note = keptNotes(f).at(-1)?.text ?? "";
  check("(65) a file written and a file changed after the first try keep the folder", fs.existsSync(path.join(f.wt, "p.txt")) && db.getWedgedWorktree(f.wt) !== undefined);
  check("(65) ... and the note names both, not as a failed look", /p\.txt/.test(note) && /f\.txt/.test(note) && !/could not check/.test(note));
  check("(65) ... and no file that is as old as the first try", !/\.env|old\.txt|a\.txt/.test(note));
  check("(65) ... and says to move them out, and that Loom removes the folder then", /move it to a place outside the folder/.test(note) && /Loom removes the folder by itself once nothing is left in it that would be lost/.test(note));
  // A file that is already gone has failed a check above; the row still ends, so that it has a verdict.
  for (const rel of ["p.txt", "f.txt"]) if (fs.existsSync(path.join(f.wt, rel))) fs.renameSync(path.join(f.wt, rel), path.join(LOOM_HOME, `${f.id}-${rel}`));
  await sweep();
  check("(65) once they are moved out, Loom does remove it, its entry and its landed branch", !fs.existsSync(f.wt) && db.getWedgedWorktree(f.wt) === undefined && !branchThere(f));
  done(f);
}

// (66) Listed, and git cannot read it while its admin entry is still there: a failed look, never judged by file times.
{
  const f = await fixture();
  fs.writeFileSync(path.join(adminDirOf(f.wt), "index"), "not an index\n");
  held.delete(f.wt);
  await sweep();
  check("(66) an unreadable folder whose admin entry is not gone is kept and listed", fs.existsSync(path.join(f.wt, "f.txt")) && db.getWedgedWorktree(f.wt) !== undefined);
  check("(66) ... as a failed look", /could not check/.test(keptNotes(f).at(-1)?.text ?? ""));
  done(f);
}

/** A folder listed because a commit that nothing holds stands there, older than the first try. */
async function keptForHead() {
  const f = await fixture({ land: false, holdIt: false });
  const sha = detachAndCommit(f.wt);
  await clockPast(path.join(f.wt, "d.txt"));
  await confirm(service(), f);
  dayPasses(f);
  return { f, sha };
}

// (67) (68) Such a folder that then loses its admin entry, or its `.git`: the times must not judge it by the first try.
for (const [row, what, lose] of [
  [67, "its admin entry", (wt) => fs.rmSync(adminDirOf(wt), { recursive: true, force: true })],
  [68, "its `.git` link", (wt) => fs.rmSync(path.join(wt, ".git"), { force: true })],
]) {
  const { f } = await keptForHead();
  check(`(67) (68) [${row}] premise: kept and listed for a commit nothing holds`, db.getWedgedWorktree(f.wt) !== undefined && fs.existsSync(path.join(f.wt, "d.txt")));
  lose(f.wt);
  await sweep();
  const note = keptNotes(f).at(-1)?.text ?? "";
  check(`(67) (68) [${row}] without ${what} the older commit's file stays`, fs.existsSync(path.join(f.wt, "d.txt")) && db.getWedgedWorktree(f.wt) !== undefined);
  check(`(67) (68) [${row}] ... and the note names files, says git had not called it clean, and what it takes`, /had not called this folder clean/.test(note) && /a\.txt|d\.txt|f\.txt|\.env/.test(note) && /only once no file is left in it/.test(note) && !/ \.git[,.]/.test(note));
  // A folder that is already gone has failed a check above; the row still ends, so that it has a verdict.
  for (const name of fs.existsSync(f.wt) ? fs.readdirSync(f.wt) : []) if (name !== ".git") fs.rmSync(path.join(f.wt, name), { recursive: true, force: true });
  await sweep();
  check(`(67) (68) [${row}] ... and with no file left in it, Loom removes it`, !fs.existsSync(f.wt) && db.getWedgedWorktree(f.wt) === undefined);
  done(f);
}

// (69) A forced removal whose move failed looked for nothing to keep: older unsaved work must not be judged by times.
{
  const f = await fixture({ land: false });
  put(f.wt, "u.txt", "unsaved\n");
  await clockPast(path.join(f.wt, "u.txt"));
  await confirm(service(), f, true);
  check("(69) premise: the forced removal failed and the folder is listed", db.getWedgedWorktree(f.wt) !== undefined && fs.existsSync(path.join(f.wt, "u.txt")));
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  held.delete(f.wt);
  await sweep();
  check("(69) without its admin entry the older unsaved file stays", fs.existsSync(path.join(f.wt, "u.txt")) && db.getWedgedWorktree(f.wt) !== undefined);
  done(f);
}

// (70) A later look through git that finds nothing to keep takes the mark off again.
{
  const { f, sha } = await keptForHead();
  check("(70) premise: the folder is marked", db.getWedgedWorktree(f.wt)?.notClean === true);
  git(f.repo, "branch", "rescue", sha);
  held.add(f.wt); // the look finds it clean and the move then fails, so the entry stays
  await sweep();
  check("(70) a clean look through git takes the mark off", db.getWedgedWorktree(f.wt) !== undefined && !db.getWedgedWorktree(f.wt).notClean);
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  held.delete(f.wt);
  await sweep();
  check("(70) ... so that the times judge it again and it is removed", !fs.existsSync(f.wt));
  done(f);
}

// (71) Forced, and only the times could judge: the answer says that older unsaved work could not be told.
{
  const f = await fixture();
  put(f.wt, "u.txt", "unsaved\n");
  await clockPast(path.join(f.wt, "u.txt"));
  db.updateWedgedWorktree(f.wt, { newerThanMs: Date.now() });
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  held.delete(f.wt);
  const warning = await forced(f);
  check("(71) forced: the folder goes", !fs.existsSync(f.wt));
  check("(71) ... and the answer says git could not be asked and older unsaved work could not be told", /Git could not be asked/.test(warning) && /older unsaved work in it could not/.test(warning));
  done(f);
}

// (72) Judged by times, a new file under node_modules alone keeps the folder.
{
  const f = await fixture();
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  put(f.wt, "node_modules/p/x.js", "x\n");
  held.delete(f.wt);
  await sweep();
  check("(72) a new file under node_modules alone keeps the folder", fs.existsSync(path.join(f.wt, "node_modules/p/x.js")));
  done(f);
}

// (73) "Gone" must be PROVEN: a named folder that merely is not there is a failed look. The forced removal is where
// the two answers show, as the sweep keeps such a folder for its unreadable operation state already.
for (const [what, breakIt] of [
  ["the repository has no .git/worktrees", (f) => fs.renameSync(path.join(f.repo, ".git", "worktrees"), path.join(f.repo, ".git", "worktrees.away"))],
  ["`.git` names a wrong id while the right entry is there", (f) => {
    const named = path.join(path.dirname(adminDirOf(f.wt)), "nope");
    fs.rmSync(path.join(f.wt, ".git"), { force: true });
    fs.writeFileSync(path.join(f.wt, ".git"), `gitdir: ${named}\n`);
  }],
]) {
  const f = await fixture();
  breakIt(f);
  held.delete(f.wt);
  const warning = await forced(f);
  check(`(73) ${what}: forced says that it could not check, not that the times judged`, /could not check what was in it/.test(warning) && !/Git could not be asked/.test(warning));
  done(f);
}

// (74) A spawn refused on a landed folder that sees the commit nothing holds marks it too.
{
  const f = await fixture();
  detachAndCommit(f.wt);
  const err = await respawnError(f);
  check("(74) premise: the spawn is refused for the landed folder", /LANDED run/.test(err));
  check("(74) ... and the folder is marked", db.getWedgedWorktree(f.wt)?.notClean === true);
  done(f);
}

// (75) Without `.git` the dirty check answers "clean" without asking git: a confirm must not take the mark off by that.
{
  const { f } = await keptForHead();
  fs.rmSync(path.join(f.wt, ".git"), { force: true });
  await confirm(service(), f);
  check("(75) a confirm on the marked folder without `.git` leaves folder and mark", fs.existsSync(path.join(f.wt, "d.txt")) && db.getWedgedWorktree(f.wt)?.notClean === true);
  done(f);
}

// (76) Forced on a marked folder that only the times can judge: the answer names what is in it.
{
  const { f } = await keptForHead();
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  const warning = await forced(f);
  check("(76) forced on a marked folder: it goes, and the answer names files older than the first try", !fs.existsSync(f.wt) && /had not called this folder clean/.test(warning) && /a\.txt|d\.txt|f\.txt|\.env/.test(warning));
  done(f);
}

// (77) A spawn refused on such a landed folder says what is there, and what it takes.
{
  const { f } = await keptForHead();
  fs.rmSync(adminDirOf(f.wt), { recursive: true, force: true });
  const err = await respawnError(f);
  check("(77) the spawn refusal names files of the marked folder and says no file may be left", /LANDED run/.test(err) && /had not called this folder clean/.test(err) && /no file is left in it/.test(err) && !/Nothing new is in it/.test(err));
  done(f);
}

// (78) (79) A landed folder that is gone, while the repository is quarantined or git's list of worktrees cannot be
// read: the spawn is refused and the entry stays, so the landed branch is never reused. Afterwards the next spawn
// cuts afresh.
const { assertRepoNotQuarantined, clearMergeQuarantine, enterMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
for (const [row, what, block, unblock, says] of [
  [78, "the repository is quarantined", (f) => enterMergeQuarantine(f.repo, "wll-row", "manufactured by row 78"), (f) => clearMergeQuarantine(f.repo), /QUARANTINED/],
  // A `locked` marker that is a folder: `git worktree list` fails on it.
  [79, "git's list of worktrees cannot be read",(f) => { f.lock = path.join(f.repo, ".git", "worktrees", path.basename(f.wt), "locked"); put(f.lock, "x", "x\n"); }, (f) => fs.rmSync(f.lock, { recursive: true, force: true }), /could not be read, or still shows it checked out/],
]) {
  const f = await fixture();
  const landedTip = git(f.repo, "rev-parse", f.branch);
  block(f);
  fs.rmSync(f.wt, { recursive: true, force: true });
  check(`(78) (79) [${row}] premise: listed with its landed branch`, db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch && branchThere(f) && (row !== 78 || !assertRepoNotQuarantined(f.repo).ok));
  const err = await respawnError(f);
  check(`(78) (79) [${row}] while ${what} the spawn is refused and says why`, says.test(err));
  check(`(78) (79) [${row}] ... and the entry and the branch stay`, db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch && branchThere(f));
  unblock(f);
  await respawnError(f);
  // A reuse keeps the landed commit under the branch (main has it only as a squash); a fresh cut does not.
  const reused = branchThere(f) && git(f.repo, "log", "--format=%H", `HEAD..${f.branch}`).includes(landedTip);
  check(`(78) (79) [${row}] once that is over the landed branch is not reused`, db.getWedgedWorktree(f.wt) === undefined && !reused);
  done(f);
}

// (80) git still lists the landed branch as checked out: deleting it is not finished, and the entry stays. First the
// gone folder's own record, not pruned; then, through a real spawn, whose own removal prunes that record, a second
// checkout of the branch.
{
  const f = await fixture();
  const landed = db.getWedgedWorktree(f.wt).landed;
  fs.rmSync(f.wt, { recursive: true, force: true });
  check("(80) premise: git still lists the gone folder with the landed branch", git(f.repo, "worktree", "list", "--porcelain").includes(`branch refs/heads/${f.branch}`));
  const unfinished = (await quiet(() => sessions.deleteLandedBranch(f.repo, landed, f.wt))).value;
  check("(80) while git lists it, the deletion is not finished and the branch stays", unfinished === false && branchThere(f));
  git(f.repo, "worktree", "prune");
  const elsewhere = path.join(LOOM_HOME, `${f.id}-elsewhere`);
  git(f.repo, "worktree", "add", "-q", elsewhere, f.branch);
  const err = await respawnError(f);
  check("(80) a spawn while the branch is checked out elsewhere is refused and says why", /could not be read, or still shows it checked out/.test(err));
  check("(80) ... and the entry and the branch stay", db.getWedgedWorktree(f.wt)?.landed?.branch === f.branch && branchThere(f));
  git(f.repo, "worktree", "remove", "--force", elsewhere);
  await respawnError(f);
  const reused = branchThere(f) && git(f.repo, "log", "--format=%H", `HEAD..${f.branch}`).includes(landed.tip);
  check("(80) once it is released the next spawn cuts afresh", db.getWedgedWorktree(f.wt) === undefined && !reused);
  done(f);
}

process.exit(finish());
