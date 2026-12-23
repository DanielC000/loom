import "./_guard.mjs";
// Card 2bc8a1e5 — the ref-only commands that skip the work-tree check give the same answer and effect in a
// redirected repo, nothing else skips it, and no landing or cleanup flow moves a ref in one. Real git.
// Run after build: node test/git-worktree-ref-only.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wtro-h-");
requireHermeticEnv();
const BASE = fs.realpathSync.native(mkdtempManaged("loom-wtro-"));
const gitconfig = path.join(BASE, "gitconfig");
fs.writeFileSync(gitconfig, "[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";

const { canonicalGit, defaultTrustedMainRoot, needsWorkTreeCheck } = await import("../dist/git/bounded.js");
const { createWorktree, mergeBranch, deleteBranch, listCheckedOutBranches } = await import("../dist/git/worktrees.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fwd = (p) => p.replaceAll("\\", "/");
const trusted = (p, root) => canonicalGit(p, 15_000, undefined, undefined, undefined, root ?? defaultTrustedMainRoot(p));
const outcome = async (f) => { try { return { value: await f() }; } catch (e) { return { error: e }; } };

/** A folder that would change a mailmapped or attribute-driven answer if git read it. */
function decoy(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".mailmap"), "Mapped <m@m> <t@t>\n");
  fs.writeFileSync(path.join(dir, ".gitattributes"), "* -diff\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "DECOY\n");
  return dir;
}

/** main (2 commits), side (1 more), a linked worktree on `wt`, and a second branch at main. */
function fixture(name) {
  const root = path.join(BASE, name);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  for (const n of ["a", "b"]) { fs.writeFileSync(path.join(repo, `${n}.txt`), `${n}\n`); git(repo, "add", "-A"); git(repo, "commit", "-qm", n); }
  git(repo, "branch", "spare");
  const wt = path.join(root, "wt");
  git(repo, "worktree", "add", "-q", wt, "-b", "wt");
  fs.writeFileSync(path.join(wt, "c.txt"), "c\n"); git(wt, "add", "-A"); git(wt, "commit", "-qm", "c");
  git(repo, "update-ref", "refs/heads/side", git(wt, "rev-parse", "HEAD"));
  return { root, repo, wt, decoy: decoy(path.join(root, "decoy")) };
}

// Each plant: what is written, and which folder's calls it moves.
const PLANTS = {
  "core.worktree in the shared config": (f) => { git(f.repo, "config", "core.worktree", fwd(f.decoy)); return f.repo; },
  "core.worktree = the PARENT folder (a path prefix appears)": (f) => { git(f.repo, "config", "core.worktree", fwd(f.root)); return f.repo; },
  "core.worktree in a worktree's config.worktree": (f) => { git(f.repo, "config", "extensions.worktreeConfig", "true"); git(f.wt, "config", "--worktree", "core.worktree", fwd(f.decoy)); return f.wt; },
  "core.bare=true": (f) => { git(f.repo, "config", "core.bare", "true"); return f.repo; },
};

/** The argv shapes Loom sends for each skipped subcommand, and then some; writes last. */
const COMMANDS = [
  ["for-each-ref", "--format=%(refname)%00%(objectname) %(authorname) %(subject)", "refs/heads/"],
  ["-c", "core.quotePath=false", "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"],
  ["for-each-ref", "--format=%(refname)%00%(objectname)", "--", "refs/heads/side"],
  ["rev-list", "--count", "--end-of-options", "main..refs/heads/side"],
  ["rev-list", "--parents", "-n1", "--end-of-options", "refs/heads/side"],
  ["rev-list", "--first-parent", "--no-merges", "HEAD", "--max-count=1"],
  ["merge-base", "--end-of-options", "refs/heads/main", "refs/heads/side"],
  ["merge-base", "HEAD", "refs/heads/side"],
  ["symbolic-ref", "HEAD"],
  ["update-ref", "refs/heads/made", "refs/heads/main"],
  ["update-ref", "-d", "refs/heads/spare", "refs/heads/main"],
  ["symbolic-ref", "refs/heads/alias", "refs/heads/main"],
];
const logsFile = (f, ref) => path.join(f.repo, ".git", "logs", "refs", "heads", ref);
const state = (f) => JSON.stringify([git(f.repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"), fs.readFileSync(path.join(f.repo, ".git", "HEAD"), "utf8"), fs.existsSync(logsFile(f, "made"))]);

async function run(f, dir) {
  const out = [];
  for (const args of COMMANDS) {
    const r = await outcome(() => trusted(dir, f.repo).raw(args));
    out.push(r.error ? `REFUSED ${r.error.name}` : r.value);
  }
  return out;
}

let n = 0;
console.log("== each skipped subcommand, planted vs not");
for (const [label, plant] of Object.entries(PLANTS)) {
  const clean = fixture(`clean-${n}`);
  const dirty = fixture(`dirty-${n++}`);
  const target = plant(dirty);
  const onWorktree = target === dirty.wt;
  const control = await outcome(() => trusted(target, dirty.repo).raw(["status", "--porcelain"]));
  check(control.error !== undefined, `${label}: (control) the plant is live: status is refused or fails`);
  const a = await run(clean, onWorktree ? clean.wt : clean.repo);
  const b = await run(dirty, target);
  COMMANDS.forEach((args, i) => check(a[i] === b[i] && !String(a[i]).startsWith("REFUSED"),
    `${label}: same answer for ${args.filter((x) => !x.startsWith("--format")).join(" ")}${a[i] === b[i] ? "" : ` (${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])})`}`));
  check(state(clean) === state(dirty), `${label}: same effect on refs, HEAD and reflog`);
}

console.log("== everything else is still checked");
const red = fixture("still");
git(red.repo, "config", "core.worktree", fwd(red.decoy));
const refused = async (args, dir = red.repo) => (await outcome(() => trusted(dir, red.repo).raw(args))).error?.name === "CanonicalGitWorkTreeRefusal";
check(await refused(["reset", "--hard"]) && fs.readFileSync(path.join(red.decoy, "a.txt"), "utf8") === "DECOY\n", "reset is refused and the other folder is untouched");
check(await refused(["worktree", "add", path.join(red.root, "wt2"), "-b", "w2"]) && !fs.existsSync(path.join(red.root, "wt2")), "worktree add is refused and adds nothing");
check(await refused(["branch", "-D", "--end-of-options", "spare"]) && git(red.repo, "branch", "--list", "spare") !== "", "branch -D is refused and the branch stays");
const above = fixture("above"); // core.worktree = a folder ABOVE the repo, holding its own attribute files
const numstat = () => git(above.repo, "log", "-1", "--numstat", "--format=%aN");
const before = numstat();
decoy(above.root);
git(above.repo, "config", "core.worktree", fwd(above.root));
check(before !== numstat() && numstat().startsWith("Mapped"), "why log is NOT ref-only: a redirected work tree changes its names and its numstat");
for (const args of [["log", "-1", "--format=%aN"], ["rev-parse", "HEAD"], ["for-each-ref", "--format=%(authorname:mailmap)"], ["rev-list", "-1", "--format=%aN", "HEAD"], ["rev-list", "--count", "HEAD", "--", "a.txt"]]) {
  check(await refused(args), `checked: ${args.join(" ")}`);
}

const own = red.repo;
const needs = (args, dir = own) => needsWorkTreeCheck(args, dir);
check(!needs(["for-each-ref", "refs/heads/"]) && !needs(["-c", "core.quotePath=false", "rev-list", "HEAD"]), "parsed: a ref-only subcommand skips, also behind a harmless -c");
check(needs(["status", "for-each-ref"]) && needs(["-c", "for-each-ref", "status"]), "parsed: a ref-only WORD elsewhere in the argv does not skip");
check(!needs(["for-each-ref", "--", "refs/heads/x"]), "parsed: the -- before for-each-ref patterns is not a path separator");
for (const args of [["--work-tree", "x", "for-each-ref"], ["--work-tree=x", "rev-list", "HEAD"], ["--git-dir", "x", "for-each-ref"], ["-C", "x", "for-each-ref"],
  ["-c", "core.worktree=x", "for-each-ref"], ["-c", "CORE.Bare=true", "merge-base", "a", "b"], ["-ccore.worktree=x", "for-each-ref"], ["--no-pager", "for-each-ref"],
  ["rev-list", "--objects", "--indexed-objects"], ["for-each-ref", "--format=%(worktreepath)"], ["fer"], ["show-ref"], ["log"], ["branch"], ["worktree", "list"], ["rev-parse"], ["reset"], [], ["-c"]]) {
  check(needs(args), `checked (unit): ${JSON.stringify(args)}`);
}
check(needs(["for-each-ref"], red.decoy), "a folder with no .git of its own is checked (git would answer from a repo above it)");

console.log("== flows against a redirected main checkout: no ref moves");
const now = new Date().toISOString();
const db = new Db();
const sessions = new SessionService(db, { isAlive: () => false, stop() {}, enqueueStdin() {}, purgeQueuedWorkerReportNudgesOnMerge() {}, purgeQueuedWorkerIdleNudges() {} },
  new OrchestrationControl(), { syncAttachBudgetMs: 600_000, reapWorktreeProcesses: async () => ({ killedPids: [] }) });

async function project(tag, config = {}) {
  const repo = path.join(BASE, tag);
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), `${tag}\n`);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
  const p = { repo, projId: `p-${tag}`, agentId: `a-${tag}`, mgrId: `m-${tag}` };
  db.insertProject({ id: p.projId, name: tag, repoPath: repo, vaultPath: repo, config, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  p.session = { projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...p.session, id: p.mgrId, cwd: repo, role: "manager" });
  db.setMainlineBranchTrust(p.projId, "primary", "main", git(repo, "rev-parse", "HEAD"));
  return p;
}
async function worker(p, tag, { commit = true, column = "in_progress" } = {}) {
  const taskId = `t-${p.projId}-${tag}`, id = `w-${p.projId}-${tag}`;
  const w = { id, taskId, ...(await createWorktree(p.repo, p.projId, taskId)) };
  if (commit) { fs.writeFileSync(path.join(w.worktreePath, `${tag}.txt`), `${tag}\n`); git(w.worktreePath, "add", "-A"); git(w.worktreePath, "commit", "-qm", `feat(x): ${tag}`); }
  db.insertTask({ id: taskId, projectId: p.projId, title: `feat(x): ${tag}`, body: "", columnKey: column, position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ ...p.session, id, cwd: w.worktreePath, role: "worker", parentSessionId: p.mgrId, taskId, worktreePath: w.worktreePath, branch: w.branch });
  return w;
}
const refs = (p) => git(p.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
const redirect = (p) => git(p.repo, "config", "core.worktree", fwd(decoy(path.join(BASE, `${p.projId}-decoy`))));
async function unmoved(label, p, flow) {
  const before = refs(p);
  const trust = JSON.stringify(db.getMainlineBranchTrust(p.projId, "primary", "main"));
  const r = await outcome(flow);
  console.log(`      ${label}: ${r.error ? `threw ${r.error.name}` : JSON.stringify(r.value)?.slice(0, 220)}`);
  check(refs(p) === before, `${label}: no ref moved or was deleted`);
  check(JSON.stringify(db.getMainlineBranchTrust(p.projId, "primary", "main")) === trust, `${label}: the mainline watermark did not move`);
}

{
  const p = await project("solo");
  const w = await worker(p, "s");
  redirect(p);
  await unmoved("solo landing", p, () => sessions.confirmWorkerMerge(p.mgrId, w.id));
}
{
  const p = await project("batch", { orchestration: { gateCommand: "node -e 0" } });
  const ws = [await worker(p, "a"), await worker(p, "b")];
  redirect(p);
  await unmoved("batch land", p, () => sessions.mergeBatchTracked(p.mgrId, ws.map((w) => w.id)));
}
{
  // A batch whose main moved: the canonical fast-forward / rollback side, called directly.
  const p = await project("ff");
  const w = await worker(p, "f");
  redirect(p);
  await unmoved("squash (mergeBranch)", p, () => mergeBranch(p.repo, w.branch, "feat(x): f"));
}
{
  const p = await project("recut");
  const w = await worker(p, "r", { commit: false });
  fs.writeFileSync(path.join(p.repo, "more.txt"), "more\n"); git(p.repo, "add", "-A"); git(p.repo, "commit", "-qm", "more");
  redirect(p);
  await unmoved("respawn recut", p, () => createWorktree(p.repo, p.projId, w.taskId));
}
{
  const p = await project("removal");
  const w = await worker(p, "m", { column: "done" });
  git(p.repo, "merge", "-q", "--squash", w.branch); git(p.repo, "commit", "-qm", "T", "-m", `Loom-Worker-Branch: ${w.branch}`);
  await worker(p, "gc", { commit: false, column: "done" });
  redirect(p);
  await unmoved("boot removal and GC", p, () => sessions.reconcileOrchestrationOnBoot(new Set()));
}
{
  const p = await project("cas");
  git(p.repo, "branch", "loom/held");
  const tip = git(p.repo, "rev-parse", "loom/held");
  redirect(p);
  const listed = await outcome(() => listCheckedOutBranches(p.repo));
  check(listed.error !== undefined, "compare-and-swap delete: the checked-out listing every finalize runs first is refused");
  // The bare delete itself is ref-only and does run; its callers are what stop (above).
  const deleted = await deleteBranch(p.repo, "loom/held", { expectedTip: tip });
  console.log(`      KNOWN: deleteBranch with an expected tip returned ${deleted} in a redirected repo (ref-only)`);
}

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAIL`}`);
db.close?.();
process.exit(failures === 0 ? 0 : 1);
