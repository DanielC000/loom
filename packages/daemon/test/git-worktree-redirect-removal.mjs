import "./_guard.mjs";
// Card 2bc8a1e5 — every path that decides whether a worktree is DELETED, run end to end through the real
// SessionService boot reconcile: a dirty worktree whose own config points git at a CLEAN copy must be KEPT,
// with the reason visible. Real git, temp repos, temp LOOM_HOME, no claude, no daemon.
// Run after build: node test/git-worktree-redirect-removal.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wtrr-h-");
requireHermeticEnv();
const BASE = fs.realpathSync.native(mkdtempManaged("loom-wtrr-"));
const gitconfig = path.join(BASE, "gitconfig");
fs.writeFileSync(gitconfig, "[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, detectStrandedWork } = await import("../dist/git/worktrees.js");
const { canonicalGit } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const warned = [];
const realWarn = console.warn;
console.warn = (...a) => { warned.push(a.join(" ")); realWarn(...a); };

const now = new Date().toISOString();
const db = new Db();
const sessions = new SessionService(db, { isAlive: () => false }, new OrchestrationControl());

/** One project + manager + exited worker whose worktree holds `work.txt`; optionally merged into main. */
async function setup(tag, { merged, dirt, tamper }) {
  const repo = path.join(BASE, tag);
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), `${tag}\n`);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
  const p = { repo, projId: `p-${tag}`, agentId: `a-${tag}`, taskId: `t-${tag}`, mgrId: `m-${tag}`, workerId: `w-${tag}` };
  Object.assign(p, await createWorktree(repo, p.projId, p.taskId));
  if (merged) {
    fs.writeFileSync(path.join(p.worktreePath, "done.txt"), "merged work\n");
    git(p.worktreePath, "add", "-A"); git(p.worktreePath, "commit", "-qm", "work");
    git(repo, "merge", "--squash", p.branch);
    git(repo, "commit", "-qm", "T", "-m", `Loom-Worker-Branch: ${p.branch}`);
  }
  // A CLEAN copy of the worktree as committed, taken before the uncommitted work is written.
  const clean = path.join(BASE, `${tag}-clean`);
  fs.cpSync(p.worktreePath, clean, { recursive: true, filter: (s) => path.basename(s) !== ".git" });
  if (dirt) fs.writeFileSync(path.join(p.worktreePath, "work.txt"), "UNCOMMITTED\n");
  if (tamper === "redirect") {
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(p.worktreePath, "config", "--worktree", "core.worktree", clean.replaceAll("\\", "/"));
  }
  if (tamper === "nodotgit") fs.rmSync(path.join(p.worktreePath, ".git"), { force: true });
  db.insertProject({ id: p.projId, name: tag, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  // Done, so boot GC decides on the worktree's CONTENTS: an open card is left alone without looking.
  db.insertTask({ id: p.taskId, projectId: p.projId, title: "T", body: "", columnKey: "done", position: 1, createdAt: now, updatedAt: now });
  const session = { projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...session, id: p.mgrId, cwd: repo, role: "manager" });
  db.insertSession({ ...session, id: p.workerId, cwd: p.worktreePath, role: "worker", parentSessionId: p.mgrId, taskId: p.taskId, worktreePath: p.worktreePath, branch: p.branch });
  return p;
}
const work = (p) => { try { return fs.readFileSync(path.join(p.worktreePath, "work.txt"), "utf8"); } catch { return "<gone>"; } };

const merged = await setup("merged", { merged: true, dirt: true, tamper: "redirect" });   // Pass A: finalizeMerge removal
const unmerged = await setup("open", { merged: false, dirt: true, tamper: "redirect" });  // Pass B: boot GC keep decision
const noDotGit = await setup("nogit", { merged: false, dirt: true, tamper: "nodotgit" }); // Pass B, `.git` deleted
const control = await setup("control", { merged: true, dirt: false });                    // must still be reclaimed

// Stranded-work check, direct. It asks about COMMITS only and reads refs, which a redirect cannot change, so it
// answers truthfully in a redirected worktree (uncommitted work is the dirty checks' job, asserted below).
const diverged = await setup("diverged", { merged: false, dirt: false, tamper: "redirect" });
const dgit = (...a) => git(diverged.worktreePath, ...a);
dgit("update-ref", "refs/heads/side", dgit("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "stranded"));
dgit("symbolic-ref", "HEAD", "refs/heads/side");
const stranded = await detectStrandedWork(diverged.repo, diverged.worktreePath, diverged.branch);
console.log(`      stranded: ${JSON.stringify(stranded).slice(0, 200)}`);
// The last read there is `rev-parse`, which stays checked: stranded, on a refusal.
check(stranded.stranded === true && stranded.verificationRefused === true,
  "stranded-work check: commits on another branch of a redirected worktree read as stranded");
const nothing = await detectStrandedWork(unmerged.repo, unmerged.worktreePath, unmerged.branch);
check(nothing.stranded === false, "stranded-work check: a redirected worktree with no commits reads as not stranded");

// A worktree whose `.git` was deleted: git calls in it are refused. Its DELETION is the dead-leftover rule
// (a plain fs check, no git call: `worktreeHasGitLink`), which this card does not change; it is printed below.
let refused = "";
try { await canonicalGit(noDotGit.worktreePath, 15_000, undefined, undefined, undefined, undefined, { commondirCheck: "advisory-read" }).raw(["status"]); }
catch (e) { refused = String(e.message); }
check(/could not check which folder git resolves/.test(refused), "a worktree whose .git was deleted: a git call in it is refused");

const r = await sessions.reconcileOrchestrationOnBoot(new Set());
console.log(`      reconcile: ${JSON.stringify({ kept: r.worktreesKept, finished: r.mergesFinished })}`);

check(work(merged) === "UNCOMMITTED\n", "removal (finalizeMerge): the merged, redirected, dirty worktree is KEPT with its work");
check(warned.some((l) => l.includes(merged.worktreePath) && l.includes("RETAINED") && l.includes("git resolves the work tree")),
  "removal (finalizeMerge): the log says WHY it was retained");
check(work(unmerged) === "UNCOMMITTED\n", "boot GC: the redirected, dirty, unmerged worktree is KEPT with its work");
console.log(`      KNOWN, not asserted: after boot GC the .git-less worktree's work is ${JSON.stringify(work(noDotGit))} (dead-leftover rule)`);
check(!fs.existsSync(control.worktreePath), "CONTROL: a clean, merged worktree is still removed");

const { entries } = await sessions.getRetainedWorktrees();
const entry = entries.find((e) => e.worktreePath === unmerged.worktreePath);
console.log(`      retained entry: ${JSON.stringify(entry && { reason: entry.reason, verificationRefused: entry.verificationRefused, refusalDetail: entry.refusalDetail })}`);
check(entry?.verificationRefused === true && /a redirected work tree/.test(entry.refusalDetail ?? ""),
  "retained-worktree classification: listed as refused, named a redirected work tree");

// The web diff route: a refused worktree answers with the reason, never an empty diff or a bare 500.
const { buildServer } = await import("../dist/gateway/server.js");
const app = await buildServer({
  db, pty: { isAlive: () => false }, sessions, mcp: {}, orchMcp: {}, platformMcp: {}, auditMcp: {}, userAuditMcp: {},
  setupMcp: {}, runMcp: {}, control: {}, usageStatus: {}, requestShutdown: () => {},
});
const diffOf = async (p) => {
  const r = await app.inject({ method: "GET", url: `/api/sessions/${p.workerId}/diff`, headers: { host: "127.0.0.1" } });
  console.log(`      diff ${p.workerId}: ${r.statusCode} ${r.body.slice(0, 160)}`);
  return { status: r.statusCode, body: r.json() };
};
const refusedWith = (r) => r.status === 409 && /^refused, nothing was run: git would have acted on/.test(r.body.error);
const live = await setup("live", { merged: false, dirt: false });
fs.writeFileSync(path.join(live.worktreePath, "README.md"), "edited\n");
const ok = await diffOf(live);
check(ok.status === 200 && ok.body.filesChanged === 1, "diff route CONTROL: an ordinary dirty worktree answers 200 with its file");
check(refusedWith(await diffOf(unmerged)), "diff route: a redirected worktree answers 409 with the reason");
// The MAIN checkout redirected and no worktree left: the branch listing is what refuses.
const gone = await setup("gone", { merged: false, dirt: false });
git(gone.repo, "worktree", "remove", "--force", gone.worktreePath);
git(gone.repo, "config", "core.worktree", path.join(BASE, "gone-clean").replaceAll("\\", "/"));
check(refusedWith(await diffOf(gone)), "diff route: a redirected main checkout answers 409, never 'no diff available'");
await app.close();

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAIL`}`);
db.close?.();
process.exit(failures === 0 ? 0 : 1);
