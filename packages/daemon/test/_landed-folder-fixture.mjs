// Shared by landed-folder-*.mjs (card 5b0ffa29): real git, real SessionService, the real orchestration MCP tools,
// a fake pty and a fake green gate. Import AFTER useOwnLoomHome (it imports dist).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerForCleanup } from "./_tmp-fixture.mjs";

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");

export const db = new Db();
const now = new Date().toISOString();
export const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const tryGit = (cwd, ...a) => { try { return sh(cwd, ...a); } catch { return "-"; } };
export const write = (dir, f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
export const commit = (dir, m) => { sh(dir, "add", "-A"); sh(dir, "commit", "-qm", m); return sh(dir, "rev-parse", "HEAD"); };

let failures = 0;
export const check = (label, cond, got) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || got === undefined ? "" : `  got: ${JSON.stringify(got).slice(0, 700)}`}`);
  if (!cond) failures++;
};
// LF_ROWS=C1,R9 runs only those rows (a row is named by its first word); unset runs all.
const only = process.env.LF_ROWS?.split(",");
let ran = 0;
let leftOut = 0;
export const row = async (name, fn) => {
  if (only && !only.includes(name.split(" ")[0])) { leftOut++; return; }
  ran++;
  const started = Date.now();
  try { await fn(); } catch (e) { check(`${name}: the row ran to its end`, false, String(e.stack ?? e)); }
  console.log(`row "${name}" took ${Math.round((Date.now() - started) / 1000)}s`);
};
export const finish = () => {
  if (ran === 0) check("setup: a row ran", false, only);
  try { db.close(); } catch { /* ignore */ }
  // A filtered run never claims the file passed. It keeps the failure count, which the mutant tool reads as its end.
  if (only) console.log(`\nPARTIAL, ${leftOut} row(s) left out: ${failures} FAILURE(S)`);
  else console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  return failures === 0 ? 0 : 1;
};

let seq = 0;
export async function world({ trailersOff = false, cap = 8 } = {}) {
  const P = `lf-${++seq}-${process.pid}`;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lf-r-"));
  registerForCleanup(repo);
  sh(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "lf@loom"], ["user.name", "lf"], ["core.autocrlf", "false"]]) sh(repo, "config", k, v);
  write(repo, "README.md", "lf\n"); write(repo, ".gitignore", "scratch/\n");
  commit(repo, "chore: init");
  const config = { orchestration: { gateCommand: 'node -e "process.exit(0)"', maxConcurrentWorkers: cap, ...(trailersOff ? { commitTrailers: "off" } : {}) } };
  db.insertProject({ id: P, name: P, repoPath: repo, vaultPath: repo, config, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-a`, projectId: P, name: "dev", startupPrompt: "", position: 0 });
  const mgr = `${P}-m`;
  const session = (o) => ({ projectId: P, agentId: `${P}-a`, engineSessionId: null, title: null, resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, ...o });
  db.insertSession(session({ id: mgr, cwd: repo, processState: "live", role: "manager" }));
  const w = { P, repo, mgr, onGate: null, gatePasses: true, alive: new Set(), stops: [], spawns: [], nudges: [] };
  const fake = { spawn(o) { if (w.spawnThrows) throw new Error("spawn failed (injected)"); w.spawns.push(o); }, isAlive: (id) => w.alive.has(id), stop(id) { w.stops.push(id); w.alive.delete(id); },
    flushPending: () => [], getPending: () => [], enqueueStdin(_id, t) { w.nudges.push(t); return { delivered: true }; } };
  const pty = new Proxy(fake, { get: (t, k) => t[k] ?? (k === "then" ? undefined : () => undefined) });
  w.svc = new SessionService(db, pty, new OrchestrationControl(), {
    gateOpRetainMs: 0, syncAttachBudgetMs: 120_000, spawnOpRetainMs: 0,
    // `w.held`: a folder that cannot be moved, so its removal is listed for a later try.
    moveDir: (from, to) => { if (w.held) throw new Error("EBUSY (stand-in)"); fs.renameSync(from, to); },
    moveRetryDelaysMs: [1], reapWorktreeProcesses: async () => ({ killedPids: [] }),
    runGate: async () => { w.onGate?.(); return { passed: w.gatePasses }; },
  });
  const server = new OrchestrationMcpRouter(db, w.svc).buildServer(mgr, "manager");
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "lf", version: "0" });
  await client.connect(c);
  w.tool = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })).content[0].text);
  w.card = (label) => {
    const id = `${P}-t-${label}`;
    db.insertTask({ id, projectId: P, title: `feat(test): ${label}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    return id;
  };
  w.start =(taskId) => w.tool("worker_spawn", { agentId: `${P}-a`, taskId, kickoffPrompt: "go" });
  /** A worker spawned through the tool (so the card has its spawn event), with one commit, then exited. */
  w.worker = async (label, files = { [`${label}.txt`]: "1\n" }, taskId = w.card(label)) => {
    const r = await w.start(taskId);
    if (!r.workerSessionId) throw new Error(`setup spawn refused: ${JSON.stringify(r).slice(0, 500)}`);
    registerForCleanup(r.worktreePath);
    for (const [f, cont] of Object.entries(files)) write(r.worktreePath, f, cont);
    if (Object.keys(files).length) commit(r.worktreePath, `feat(test): ${label}`);
    db.setProcessState(r.workerSessionId, "exited");
    return { id: r.workerSessionId, taskId, branch: r.branch, worktreePath: r.worktreePath };
  };
  return w;
}

export const reopen = (s) => db.updateTask(s.taskId, { columnKey: "in_progress" });
export const confirm = (w, s) => w.tool("worker_merge_confirm", { workerSessionId: s.id });
/** Land `s` for real, then give a removed folder back, on the tip that landed as a kept one is, and reopen its card. */
export async function land(w, s) {
  const tip = sh(s.worktreePath, "rev-parse", "HEAD");
  const c = await confirm(w, s);
  if (!c.merged) throw new Error(`setup landing failed: ${JSON.stringify(c).slice(0, 500)}`);
  tryGit(w.repo, "worktree", "prune");
  if (!fs.existsSync(s.worktreePath)) {
    if (sh(w.repo, "branch", "--list", s.branch)) sh(w.repo, "worktree", "add", "-q", s.worktreePath, s.branch);
    else sh(w.repo, "worktree", "add", "-q", "-b", s.branch, s.worktreePath, tip);
  }
  reopen(s);
}
/** Everything a refusal must leave as it was. */
export const snapshot = (w, s) => JSON.stringify([
  tryGit(s.worktreePath, "status", "--porcelain", "--ignored"), tryGit(s.worktreePath, "rev-parse", "HEAD"),
  tryGit(s.worktreePath, "rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"), sh(w.repo, "rev-parse", "main", s.branch),
  db.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id = ?").get(w.P).n,
]);
export const textOf = (r) => String(r.error ?? r.reason ?? r.message ?? "");
/** The refusal: says so, names `names`, gives the one way on, never offers deletion, touches nothing. */
export async function refused(label, w, s, names = [], call = () => w.start(s.taskId)) {
  const before = snapshot(w, s);
  const r = await call();
  const text = textOf(r);
  check(`${label}: refused as already landed`, /already landed/i.test(text), r);
  for (const n of names) check(`${label}: names ${n}`, text.includes(n), text);
  check(`${label}: names the one way on`, /follow-up card and start that one/i.test(text), text);
  check(`${label}: offers no deletion`, !/delete|git clean|reset --hard|forceRemoveWorktree|move (them|it|the files) out/i.test(text), text);
  check(`${label}: folder, branch, main and rows unchanged`, before === snapshot(w, s), [before, snapshot(w, s)]);
  return text;
}
/** A retention of `s`'s branch, with `detail` for what it recorded. */
export const retain = (w, s, detail) => db.appendEvent({ id: `held-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId ?? null,
  kind: "merge_branch_retained", detail: { branch: s.branch, repoKey: null, source: "solo", ...detail } });
/** A spawn on `s`'s card that the owner's pause stops during the cut (or reuse) of its folder. */
export async function startStopped(w, s) {
  const unmark = w.svc.unmarkCuttingWorktree.bind(w.svc);
  const isPaused = w.svc.control.isPaused.bind(w.svc.control);
  let paused = false;
  w.svc.control.isPaused = (id) => paused || isPaused(id);
  w.svc.unmarkCuttingWorktree = (p) => { paused = true; unmark(p); };
  try { return await w.start(s.taskId); } finally { paused = false; w.svc.unmarkCuttingWorktree = unmark; }
}
/** A spawn that must go on into the card's own folder. */
export async function reused(label, w, s) {
  const r = await w.start(s.taskId);
  check(`${label}: spawned into the same folder`, r.worktreePath === s.worktreePath && !!r.workerSessionId, r);
}
