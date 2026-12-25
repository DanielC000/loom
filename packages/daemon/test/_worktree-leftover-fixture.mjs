// Shared setup of the worktree-leftover-*.mjs tests (card 5e7ad920): a worktree is removed by MOVING it aside and deleting the
// moved copy. A move that fails leaves the folder whole; a LATER try looks at it first and keeps it when something in it would be lost.
//
// REAL git on temp repos, NO claude and NO daemon. A held folder is stood in for by the `moveDir` seam throwing (the
// real Windows holders were measured by hand; see the decision record).
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wll-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { LOOM_HOME } = await import("../dist/paths.js");
export { Db, SessionService, OrchestrationControl, createWorktree, LOOM_HOME };

let failures = 0;
export const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
export const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=wll", "-c", "user.email=wll@loom", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
export const put = (base, rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Wait until the clock is past every stamp of `file` by more than the grain a later try allows for. */
export const clockPast = async (file) => {
  const st = fs.statSync(file);
  const mark = Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs) + 20;
  while (Date.now() <= mark) await sleep(5);
};
export const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  const lines = [];
  console.log = console.warn = console.error = (...a) => lines.push(a.join(" "));
  try { return { value: await fn(), lines }; } finally { [console.log, console.warn, console.error] = saved; }
};

export const db = new Db();
export const held = new Set();
export const moves = [];
export const told = [];
export const pty = { stop() {}, isAlive: () => false, enqueueStdin: (id, text) => { told.push({ id, text }); return { delivered: true }; } };
export const onNextMove = new Map(); // path -> run once INSTEAD of the next move, which then fails
export const duringReap = new Map(); // path -> run once inside the reap, after whatever the caller looked at
export const sessions = new SessionService(db, pty, new OrchestrationControl(), {
  moveDir: (from, to) => {
    moves.push(from);
    const once = onNextMove.get(from);
    if (once) { onNextMove.delete(from); once(); throw new Error("EBUSY (stand-in for a folder held once)"); }
    if (held.has(from)) throw new Error("EBUSY (stand-in for a held folder)");
    fs.renameSync(from, to);
  },
  moveRetryDelaysMs: [1, 1, 1, 1],
  reapWorktreeProcesses: async (p) => { const once = duringReap.get(p); duringReap.delete(p); once?.(); return { killedPids: [] }; },
});

let n = 0;
export const nextId = () => `wll${n++}`;
/** A project with one manager, one card and one worker whose branch has one commit; the card is then landed. */
export async function fixture({ land = true, holdIt = true, manager = true } = {}) {
  const id = nextId();
  const repo = path.join(LOOM_HOME, `${id}-repo`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "wll");
  git(repo, "config", "user.email", "wll@loom");
  put(repo, ".gitignore", ".env\nnode_modules/\nbuild-out/\n");
  put(repo, "a.txt", "a\n");
  put(repo, "gone.txt", "g\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const now = new Date().toISOString();
  db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${id}-ag`, projectId: id, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: `${id}-card`, projectId: id, title: "feat(daemon): x", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath: wt, branch } = await createWorktree(repo, id, `${id}-card`);
  put(wt, "f.txt", "work\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-qm", "feat(daemon): f");
  put(wt, ".env", "first\n"); // ignored, there before the first try
  put(wt, "build-out/old.txt", "old\n");
  const row = { projectId: id, agentId: `${id}-ag`, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  if (manager) db.insertSession({ ...row, id: `${id}-mgr`, cwd: repo, role: "manager", processState: "live" });
  else db.insertSession({ ...row, id: `${id}-mgr`, cwd: repo, role: "manager" });
  db.insertSession({ ...row, id: `${id}-wkr`, cwd: wt, role: "worker", parentSessionId: `${id}-mgr`, taskId: `${id}-card`, worktreePath: wt, branch, lastActivity: new Date().toISOString() });
  const f = { id, repo, wt, branch, mgr: `${id}-mgr`, wkr: `${id}-wkr`, row };
  if (holdIt) held.add(wt);
  if (land) f.landing = (await quiet(() => sessions.confirmWorkerMerge(f.mgr, f.wkr))).value;
  await sleep(40); // what is written next is later than the first try by more than the clock's grain
  return f;
}
export const sweep = async () => (await quiet(() => sessions.sweepWedgedWorktreesOnce())).lines;
export const branchThere = (f) => git(f.repo, "branch", "--list", f.branch) !== "";
export const notesFor = (f) => told.filter((t) => t.text.includes(f.wt) && t.text.startsWith("[loom:worktree-kept]"));
/** Age the stored note past the 24 h gap. */
export const dayPasses = (f) => { const told = db.getWedgedWorktree(f.wt)?.told; if (told) db.updateWedgedWorktree(f.wt, { told: { ...told, at: told.at - 25 * 60 * 60_000 } }); };
/** Let go of the folder, run one retry, say whether it is still there. */
export async function retry(f) { held.delete(f.wt); await sweep(); return fs.existsSync(f.wt); }
export const done = (f) => { held.delete(f.wt); db.clearWedgedWorktree(f.wt); fs.rmSync(f.wt, { recursive: true, force: true }); };
export const movesOf = (p) => moves.filter((m) => m === p).length;
export const land = async (f, force) => (await quiet(() => sessions.confirmWorkerMerge(f.mgr, f.wkr, undefined, force))).value;
export const respawnError = async (f) => {
  db.updateTask(`${f.id}-card`, { columnKey: "backlog" });
  let err = "";
  await quiet(() => sessions.spawnWorker(f.mgr, { taskId: `${f.id}-card`, agentId: `${f.id}-ag`, kickoffPrompt: "GO" })).catch((e) => { err = e.message; });
  return err;
};

/** Close the database, print the verdict, return the exit code: each test file ends the process itself with it. */
export function finish() {
  db.close();
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
  return failures === 0 ? 0 : 1;
}
