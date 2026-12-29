// Shared by merge-landed-work-gone-*.mjs: real git, real SessionService, the real merge_batch and
// worker_merge_confirm MCP tools, a fake green gate. Import AFTER useOwnLoomHome (it imports dist).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { killableCanonicalRaw } = await import("../dist/git/bounded.js");

export { createWorktree };
export const db = new Db();
const now = new Date().toISOString();

export const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const write = (dir, f, c) => fs.writeFileSync(path.join(dir, f), c);
export const commit = (dir, message) => { sh(dir, "add", "-A"); sh(dir, "commit", "-qm", message); return sh(dir, "rev-parse", "HEAD"); };
// A worker's commit carries past dates of its own, in the order made: a landing that keeps no trailers would
// otherwise rebuild the identical object whenever both fall into one second.
let dated = Math.floor(Date.now() / 1000) - 3600;
const workerCommit = (dir, message) => {
  const env = { ...process.env, GIT_AUTHOR_DATE: `@${++dated} +0000`, GIT_COMMITTER_DATE: `@${++dated} +0000` };
  sh(dir, "add", "-A");
  execFileSync("git", ["commit", "-qm", message], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  return sh(dir, "rev-parse", "HEAD");
};
/** The file as main holds it, or "-". */
export const onMain = (w, f) => { try { return sh(w.repo, "show", `${w.mainline}:${f}`); } catch { return "-"; } };
export const mainTip = (w) => sh(w.repo, "rev-parse", w.mainline);

let failures = 0;
export const check = (label, cond, got) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || got === undefined ? "" : `  got: ${JSON.stringify(got).slice(0, 700)}`}`);
  if (!cond) failures++;
};
/** Closes up and answers the exit code; each test file exits with it. */
export const finish = () => {
  try { db.close(); } catch { /* ignore */ }
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  return failures === 0 ? 0 : 1;
};
/** One row; a throw is that row's failure, never the file's end. `LWG_ROWS=B2,S1` runs only those. */
export const row = async (name, fn) => {
  const only = process.env.LWG_ROWS?.split(",");
  if (only && !only.includes(name.split(" ")[0])) return;
  const started = Date.now();
  try { await fn(); } catch (e) { check(`${name}: the row ran to its end`, false, String(e.stack ?? e)); }
  console.log(`row "${name}" took ${Math.round((Date.now() - started) / 1000)}s`);
};

export const SUBJECT = { "a.txt": "a1\n", "b.txt": "b1\n" };
const GATE = "node -e \"process.exit(0)\"";

let seq = 0;
function makeRepo(mainline) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lwg-r-"));
  registerForCleanup(repo);
  sh(repo, "init", "-q", "-b", mainline);
  sh(repo, "config", "user.email", "lwg@loom");
  sh(repo, "config", "user.name", "lwg");
  sh(repo, "config", "core.autocrlf", "false");
  write(repo, "README.md", "lwg\n");
  commit(repo, "chore: init");
  return repo;
}

/**
 * A project on its own repository. `fault(args)` makes the landed-work check's git call throw; `realGit` leaves the
 * check its production git handle instead. `second` puts the workers in a second registered repository.
 */
export async function world({ trailersOff = false, mainline = "main", realGit = false, second = false, spawns = false } = {}) {
  const P = `lwg-${++seq}-${process.pid}`;
  const repo = makeRepo(mainline);
  const primary = second ? makeRepo(mainline) : repo;
  const repoKey = second ? "second" : null;
  const config = (gate) => ({ orchestration: { ...(gate ? { gateCommand: GATE } : {}), ...(trailersOff ? { commitTrailers: "off" } : {}), maxConcurrentWorkers: 4 } });
  db.insertProject({ id: P, name: P, repoPath: primary, vaultPath: primary, repos: second ? [{ key: repoKey, path: repo, gateCommand: GATE }] : [], config: config(true), createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-a`, projectId: P, name: "dev", startupPrompt: "", position: 0 });
  const mgr = `${P}-m`;
  db.insertSession({ id: mgr, projectId: P, agentId: `${P}-a`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const w = { P, repo, mainline, repoKey: repoKey ?? "primary", mgr, fault: null, onGate: null, gatePasses: true, nudges: [] };
  const faultable = async (cwd, args) => {
    if (w.fault?.(args)) throw new Error("injected: git could not be read");
    return killableCanonicalRaw(cwd, args, 60_000, `test ${args[0]}`); // real git, its exit code kept
  };
  let pty = { stop() {}, isAlive: () => false, enqueueStdin(_id, text) { w.nudges.push(text); } };
  if (spawns) {
    // The real PtyHost with its process faked: `worker_spawn` runs, no engine starts.
    const { PtyHost } = await import("../dist/pty/host.js");
    const { createSeamHost } = await import("./_seam-host-fixture.mjs");
    pty = new (createSeamHost(PtyHost))({
      onEngineSessionId(id, engine) { db.setEngineSessionId(id, engine); }, onBusy(id, busy) { db.setBusy(id, busy); },
      onContextStats() {}, onRateLimited() {}, onExit(id) { db.setProcessState(id, "exited"); },
    });
  }
  let client;
  /** A service and a tool client of their own: called again, it is the daemon after a restart (no verdict cache). */
  w.restart = async () => {
    w.svc = new SessionService(db, pty, new OrchestrationControl(), {
      gateOpRetainMs: 0, syncAttachBudgetMs: 300_000,
      runGate: async () => { w.onGate?.(); return w.gatePasses ? { passed: true } : { passed: false, reason: "test: red gate", outputTail: "red" }; },
      ...(realGit ? {} : {
        landingKeptGitFactory: (cwd) => ({ raw: (args) => faultable(cwd, args) }),
        landedSinceGitFactory: (cwd) => ({ raw: async (args) => {
          if (w.sinceFault?.(args)) throw new Error("injected: git could not be read");
          return killableCanonicalRaw(cwd, args, 60_000, `test ${args[0]}`);
        } }),
      }),
    });
    const server = new OrchestrationMcpRouter(db, w.svc).buildServer(mgr, "manager");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    client = new Client({ name: "lwg", version: "0" });
    await client.connect(clientT);
  };
  await w.restart();
  const tool = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 })).content[0].text);
  w.batch = (workers) => tool("merge_batch", { workerSessionIds: workers.map((s) => s.id) });
  w.confirm = (s) => tool("worker_merge_confirm", { workerSessionId: s.id });
  w.review = (s) => tool("worker_merge", { workerSessionId: s.id });
  w.gateless = () => db.setProjectConfig(P, config(false));
  /** The second repository keeps no gate command; the primary's stays. */
  w.secondGateless = () => db.updateProject(P, { repos: [{ key: repoKey, path: repo }] });
  /** The merge gate switched off, or on an interval, with its command still set. */
  w.gateOff = (mergeGateInterval) => db.setProjectConfig(P, { orchestration: { ...config(true).orchestration, mergeGate: "off", ...(mergeGateInterval ? { mergeGateInterval } : {}) } });
  /** A new card and a worker_spawn on it, through the tool. */
  w.newCardWorker = async (title) => {
    const taskId = `${P}-t-spawned-${++seq}`;
    db.insertTask({ id: taskId, projectId: P, title: `feat(test): ${title}`, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });
    const r = await tool("worker_spawn", { taskId, agentId: `${P}-a`, kickoffPrompt: "GO" });
    const session = db.getSession(r.sessionId ?? r.id ?? r.workerSessionId);
    if (!session) throw new Error(`worker_spawn gave no session: ${JSON.stringify(r).slice(0, 600)}`);
    registerForCleanup(session.worktreePath);
    return { id: session.id, taskId, branch: session.branch, worktreePath: session.worktreePath };
  };
  w.worker = async (label, files) => {
    const taskId = `${P}-t-${label}`;
    const { worktreePath, branch } = await createWorktree(repo, P, taskId);
    registerForCleanup(worktreePath);
    for (const [f, c] of Object.entries(files)) write(worktreePath, f, c);
    const tip = workerCommit(worktreePath, `feat(test): ${label}`);
    db.insertTask({ id: taskId, projectId: P, title: `feat(test): ${label}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const id = `${P}-w-${label}`;
    db.insertSession({ id, projectId: P, agentId: `${P}-a`, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgr, taskId, worktreePath, branch, ...(repoKey ? { repoKey } : {}) });
    return { id, taskId, branch, worktreePath, tip };
  };
  return w;
}

/** Give `s` its branch and worktree back after a landing, as a retained one has them; the person reopens the card. */
export function keep(w, s) {
  sh(w.repo, "worktree", "prune");
  if (!fs.existsSync(s.worktreePath)) {
    const has = sh(w.repo, "branch", "--list", s.branch) !== "";
    sh(w.repo, ...(has ? ["worktree", "add", "-q", s.worktreePath, s.branch] : ["worktree", "add", "-q", "-b", s.branch, s.worktreePath, s.tip]));
  }
  db.updateTask(s.taskId, { columnKey: "in_progress" });
}

/** A new world whose `subject` worker was really landed by `how` ("batch" or "solo") and kept. */
export async function landed(how, opts) {
  const w = await world(opts);
  const s = await w.worker("subject", SUBJECT);
  if (how === "batch") {
    const partner = await w.worker("partner", { "partner.txt": "p\n" });
    const r = await w.batch([s, partner]);
    if (!r.ok || r.landed.length !== 2) throw new Error(`setup batch did not land: ${JSON.stringify(r).slice(0, 600)}`);
  } else {
    const r = await w.confirm(s);
    if (!r.merged) throw new Error(`setup confirm did not land: ${JSON.stringify(r).slice(0, 600)}`);
  }
  keep(w, s);
  s.landedSha = sh(w.repo, "log", "--format=%H", "-1", "-F", "--grep=feat(test): subject", w.mainline);
  return { w, s };
}

export const revertWhole = (w, s) => sh(w.repo, "revert", "--no-edit", s.landedSha);
export const revertPart = (w) => { sh(w.repo, "rm", "-q", "b.txt"); sh(w.repo, "commit", "-qm", "revert: take b back out by hand"); };
export const later = (s) => { write(s.worktreePath, "c.txt", "c1\n"); return workerCommit(s.worktreePath, "feat(test): later work"); };

/** The command a reason prints for the new work, or undefined. */
export const wayOut = (reason) => /`git (cherry-pick [^`]+)`/.exec(reason ?? "")?.[1];
/** Run what the text prints, in `worktree`. */
export const takeWayOut = (worktree, reason) => sh(worktree, ...wayOut(reason).split(" "));

/** The text a branch is refused with where only a review can clear it (card 5a432ac6). */
export const NEEDS_REVIEW = /reviews first: worker_merge .* (after its landing that no review covers|landed before, and Loom cannot tell)/;

/** `s` is refused for the missing review and main is unmoved; then its manager reviews it. */
export async function confirmRefusedThenReviewed(label, w, s) {
  const before = mainTip(w);
  const r = await w.confirm(s);
  check(`${label}: without a review a confirm is refused for the missing review`, r.merged === false && NEEDS_REVIEW.test(r.reason ?? ""), r);
  check(`${label}: that refusal left main unmoved`, mainTip(w) === before);
  await reviewRecorded(label, w, s);
}

/** `worker_merge` answers a failed review with `{ error }` and does not throw. */
export async function reviewRecorded(label, w, s) {
  const reviewed = await w.review(s);
  check(`${label}: the review was made`, !reviewed.error, reviewed);
}

/**
 * The same at the batch door. The other candidate of that batch lands (its own `<name>-unreviewed.txt`), so main is
 * compared without it.
 */
export async function batchRefusedThenReviewed(label, w, s) {
  const name = `unreviewed-${++seq}`;
  const before = mainTip(w);
  const out = await batchWithOther(w, s, name);
  check(`${label}: without a review the batch refuses it for the missing review`, out.entry?.started === false && NEEDS_REVIEW.test(out.entry.reason ?? ""), out.r);
  check(`${label}: that refusal left main as it was, but for the other candidate`, sh(w.repo, "diff", "--name-only", before, w.mainline) === `${name}.txt`, sh(w.repo, "diff", "--name-only", before, w.mainline));
  await reviewRecorded(label, w, s);
}

/** merge_batch with `s` and a fresh healthy worker. */
export async function batchWithOther(w, s, label = "other") {
  const other = await w.worker(label, { [`${label}.txt`]: "o\n" });
  const r = await w.batch([s, other]);
  const entry = (r.fallback ?? []).find((f) => f.workerSessionId === s.id);
  const otherEntry = (r.fallback ?? []).find((f) => f.workerSessionId === other.id);
  const othersLanded = onMain(w, `${label}.txt`) === "o";
  return { r, entry, otherEntry, otherLanded: othersLanded };
}

/** `s` was held back by the check: nothing of it on main, no solo confirm, the other candidate landed. */
export function checkHeldBack(label, w, s, out, { a = "-", b = "-" } = {}) {
  check(`${label}: not landed by the batch`, !(out.r.landed ?? []).some((l) => l.workerSessionId === s.id), out.r);
  check(`${label}: no solo confirm was started for it`, out.entry?.started === false, out.r.fallback);
  check(`${label}: it is marked as held by the landed check, so no notice says to re-run a confirm`, out.entry?.heldByLandedCheck === true, out.entry);
  check(`${label}: main is as the person left it`, onMain(w, "a.txt") === a && onMain(w, "b.txt") === b && onMain(w, "c.txt") === "-", [onMain(w, "a.txt"), onMain(w, "b.txt"), onMain(w, "c.txt")]);
  check(`${label}: the other candidate landed`, out.otherLanded, out.r);
  check(`${label}: its branch is kept`, sh(w.repo, "branch", "--list", s.branch) !== "");
}
