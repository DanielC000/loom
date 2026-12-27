import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A review worktree cut without the repo's `reviewWorktreeExclude` files (decision f6e67afa). REAL git on temp
// repos and the REAL spawnWorker / createWorktree; the engine is the fake pty seam, so no claude and no daemon.
// Run: 1) pnpm build, 2) node test/review-sparse-worktree.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-rsw-home-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const wtLib = await import("../dist/git/worktrees.js");
const { validateProjectConfigOverride, validateAgentProjectConfigOverride } = await import("../dist/mcp/platform.js");
const { validateRepoRegistry } = await import("../dist/projects/repos.js");
const { simpleGit } = await import("simple-git");
const { CanonicalGitCommondirRefusal } = await import("../dist/git/bounded.js");
const { createWorktree, resolveWorktreePath, mergeBranch, sweepLockedInitializingWorktrees, listLockedInitializing } = wtLib;
const { readNotOnDisk, restoreFullTree, REVIEW_SPARSE_MAX_KEPT } = await import("../dist/git/review-sparse.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { callTool } = await import("./_project-checkout-branch-fixture.mjs");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : `  -- ${detail}`}`);
  if (!cond) failures++;
};

const db = new Db();
const spawned = new Map();
class Host extends createSeamHost(PtyHost) {
  createPty(o) { spawned.set(o.sessionId, o); return super.createPty(o); }
}
const host = new Host({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); },
});
// Fails ONE step of the cut, for real git otherwise; `fake` may instead answer a call (a string) or fail it (an
// Error). Both null: the daemon's own git, untouched.
let failStep = null;
let fake = null;
const stepFactory = (dir) => ({
  raw: (args) => {
    if (failStep?.(args)) return Promise.reject(new Error("injected step failure"));
    const answer = fake?.(args);
    if (answer instanceof Error) return Promise.reject(answer);
    return answer !== undefined ? Promise.resolve(answer) : simpleGit(dir).raw(args);
  },
});
const testDeps = { get gitFactory() { return failStep || fake ? stepFactory : undefined; } };
const svc = new SessionService(db, host, new OrchestrationControl(), { syncAttachBudgetMs: 0, spawnCreateWorktreeTestDeps: testDeps });

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const commitAllIn = (cwd, msg) => { git(cwd, "add", "-A"); git(cwd, "commit", "-qm", msg); };
const has = (root, rel) => fs.existsSync(path.join(root, rel));
const now = new Date().toISOString();
const PATTERNS = ["/evidence/**/*.log"];
const OLD = ["evidence/old/1.log", "evidence/old/deep/2.log"];
const NOTICE = "Not every tracked file is on disk here";
let n = 0;

function initRepo(tag) {
  const repo = mkdtempManaged(`loom-rsw-${tag}-`);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "rsw@loom");
  git(repo, "config", "user.name", "rsw");
  git(repo, "config", "core.autocrlf", "false");
  put(repo, "src/a.txt", "a\n");
  for (const f of OLD) put(repo, f, `old ${f}\n`);
  put(repo, "evidence/old/spec.json", "{}\n");
  commitAllIn(repo, "base");
  return repo;
}

/** A project with a manager and an author card whose branch adds code and one excluded-shaped evidence log. */
async function world(tag, config = { orchestration: { reviewWorktreeExclude: PATTERNS } }) {
  const repo = initRepo(tag);
  const w = { repo, proj: `p-${tag}`, mgr: `m-${tag}`, agent: `a-${tag}` };
  db.insertProject({ id: w.proj, name: tag, repoPath: repo, vaultPath: repo, config, createdAt: now, archivedAt: null });
  db.insertAgent({ id: w.agent, projectId: w.proj, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: w.mgr, projectId: w.proj, agentId: w.agent, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  w.card = (name) => {
    const id = `${tag}-${name}-${++n}`;
    db.insertTask({ id, projectId: w.proj, title: name, body: "", columnKey: "todo", position: n, createdAt: now, updatedAt: now });
    return id;
  };
  w.spawn = (opts) => svc.spawnWorker(w.mgr, { agentId: w.agent, kickoffPrompt: `K${++n}`, ...opts });
  w.stop = (s) => { host.stop(s.id, "hard"); db.setProcessState(s.id, "exited"); };
  w.A = w.card("author");
  w.author = await w.spawn({ taskId: w.A });
  put(w.author.worktreePath, "src/a.txt", "a changed\n");
  put(w.author.worktreePath, "evidence/card/run [1].log", "new evidence\n");
  commitAllIn(w.author.worktreePath, "feat: work");
  w.stop(w.author);
  w.sharedExtension = () => { try { return git(repo, "config", "--get", "extensions.worktreeConfig"); } catch { return ""; } };
  w.afterOrdinary = w.sharedExtension();
  w.prompt = (s) => spawned.get(s.id)?.startupPrompt ?? "";
  return w;
}

const skipped = (wt) => git(wt, "ls-files", "-v").split("\n").filter((l) => l.startsWith("S ")).length;
const locked = (repo) => git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("locked")).length;
const isFullTree = (wt) => OLD.every((f) => has(wt, f)) && skipped(wt) === 0;

// ── (1) the sparse cut, by both ways of naming the reviewed work ─────────────────────────────────────────
const w = await world("main");
check("(0) an ordinary spawn gets the full tree although the repo has the setting", isFullTree(w.author.worktreePath));
check("(0) an ordinary spawn is told nothing", !w.prompt(w.author).includes(NOTICE));
// A sparse cut that is made and then thrown away looks the same afterwards; only the shared config tells.
check("(0) an ordinary spawn never starts a sparse cut", w.afterOrdinary === "", w.afterOrdinary);

for (const [label, opts] of [["reviewOfTaskId", { reviewOfTaskId: w.A }], ["reviewOfWorkerSessionId", { reviewOfWorkerSessionId: w.author.id }]]) {
  const r = await w.spawn(opts);
  const wt = r.worktreePath;
  check(`(1 ${label}) the excluded files are not on disk`, OLD.every((f) => !has(wt, f)), OLD.filter((f) => has(wt, f)).join());
  check(`(1 ${label}) what the patterns do not match is on disk`, has(wt, "evidence/old/spec.json") && has(wt, "src/a.txt"));
  check(`(1 ${label}) a file the reviewed branch adds is on disk although it matches`, has(wt, "evidence/card/run [1].log"));
  check(`(1 ${label}) the worktree reads clean and is unlocked`, git(wt, "status", "--porcelain") === "" && locked(w.repo) === 0, git(wt, "status", "--porcelain"));
  check(`(1 ${label}) git show reads a file that is not on disk`, git(wt, "show", `HEAD:${OLD[0]}`) === `old ${OLD[0]}`);
  check(`(1 ${label}) the result says what is left out`, r.reviewOf?.notOnDisk?.leftOut === 2 && r.reviewOf.notOnDisk.kept === 1 && r.reviewOf.fullTreeWarning === undefined, JSON.stringify(r.reviewOf));
  check(`(1 ${label}) the reviewer's own kickoff says so and how to read them`, w.prompt(r).includes(NOTICE) && w.prompt(r).includes(PATTERNS[0]) && w.prompt(r).includes("git show HEAD:<path>"));
  w.stop(r);
}
check("(1) the main checkout stays full", isFullTree(w.repo) && git(w.repo, "status", "--porcelain") === "");

// ── (2) no setting: today's cut and today's prompt ───────────────────────────────────────────────────────
const plain = await world("unset", {});
const pr = await plain.spawn({ reviewOfTaskId: plain.A });
check("(2) without the setting a review gets the full tree and no notice", isFullTree(pr.worktreePath) && !plain.prompt(pr).includes(NOTICE) && pr.reviewOf.notOnDisk === undefined);
let extension = "";
try { extension = git(plain.repo, "config", "--get", "extensions.worktreeConfig"); } catch { /* unset */ }
check("(2) ...and the shared config is not touched", extension === "", extension);
plain.stop(pr);

// ── (3) a step fails: nothing half-made stays, the full tree is cut, the result warns ────────────────────
const STEPS = {
  "worktree add": (a) => a.includes("--no-checkout"),
  "sparse-checkout set": (a) => a[0] === "sparse-checkout",
  "checkout": (a) => a[0] === "checkout",
  "status check": (a) => a[0] === "status" && a.includes("--untracked-files=normal"),
  "unlock": (a) => a[0] === "worktree" && a[1] === "unlock",
};
for (const [step, match] of Object.entries(STEPS)) {
  const f = await world(`fail-${step.replace(/\W/g, "")}`);
  let hit = 0;
  // Only the first matching call: the fallback and the later reads run for real.
  failStep = (args) => match(args) && hit++ === 0;
  let r, err;
  try { r = await f.spawn({ reviewOfTaskId: f.A }); } catch (e) { err = e; }
  failStep = null;
  check(`(3 ${step}) the step was reached`, hit > 0);
  check(`(3 ${step}) the spawn succeeds`, !!r, err?.message);
  if (!r) continue;
  check(`(3 ${step}) it holds the full tree, clean and unlocked`, isFullTree(r.worktreePath) && git(r.worktreePath, "status", "--porcelain") === "" && locked(f.repo) === 0);
  check(`(3 ${step}) the result warns`, /full tree/.test(r.reviewOf?.fullTreeWarning ?? "") && r.reviewOf.notOnDisk === undefined, JSON.stringify(r.reviewOf));
  check(`(3 ${step}) the reviewer is not told of missing files`, !f.prompt(r).includes(NOTICE));
  check(`(3 ${step}) it is still the reviewed tip`, git(r.worktreePath, "rev-parse", "HEAD") === r.reviewOf.headSha);
  f.stop(r);
}

// ── (4) the daemon dies between two steps: what the next spawn and the boot sweep meet ───────────────────
const DIED_AFTER = {
  "add": [],
  "sparse-checkout set": [["sparse-checkout", "set", "--no-cone", "/*", ...PATTERNS.map((p) => `!${p}`)]],
  "checkout": [["sparse-checkout", "set", "--no-cone", "/*", ...PATTERNS.map((p) => `!${p}`)], ["checkout", "loom/x", "--"]],
};
for (const [after, steps] of Object.entries(DIED_AFTER)) {
  const repo = initRepo("died");
  const taskId = `died-${++n}`;
  const proj = "p-died";
  const wt = resolveWorktreePath(proj, taskId);
  const branch = `loom/${wtLib.taskKey(taskId)}`;
  const make = () => {
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(repo, "worktree", "add", "-q", "--no-checkout", "--lock", "--reason", "initializing", wt, "-b", branch, "HEAD");
    for (const s of steps) git(wt, ...s.map((a) => (a === "loom/x" ? branch : a)));
  };
  make();
  check(`(4 died after ${after}) the record is the one every reuse path knows`, (await listLockedInitializing(repo, 30_000)).length === 1);
  let cut, err;
  try { cut = await createWorktree(repo, proj, taskId); } catch (e) { err = e; }
  check(`(4 died after ${after}) a spawn on the path never reuses it: a fresh full tree, the residue set aside`, !!cut?.setAsideWorktree && isFullTree(cut.worktreePath) && git(cut.worktreePath, "status", "--porcelain") === "", err?.message ?? JSON.stringify(cut));
  git(repo, "worktree", "remove", "--force", wt);
  git(repo, "branch", "-q", "-D", branch);
  make();
  const swept = await sweepLockedInitializingWorktrees(repo, { ownsPath: () => false });
  check(`(4 died after ${after}) the boot sweep reaps it`, swept.reaped.length === 1 && !fs.existsSync(wt), JSON.stringify(swept));
}

// ── (5) what Loom does with a review folder afterwards ───────────────────────────────────────────────────
const k = await world("after");
const rv = await k.spawn({ reviewOfTaskId: k.A });
k.stop(rv);
check("(5) the reuse check accepts a stopped reviewer's folder", wtLib.checkWorktreeReusable(rv.worktreePath, k.repo) === null);
check("(5) the work check reads it as holding nothing of its own", (await wtLib.worktreeHasWork(k.repo, rv.worktreePath, rv.branch, rv.reviewOf.headSha)) === false);
svc.startWorktreeGcSweeper();
await svc.sweepOrphanedWorktreesOnce();
check("(5) a recently stopped review folder is kept by the sweep", fs.existsSync(rv.worktreePath));
db.db.prepare("UPDATE sessions SET last_activity = ? WHERE id = ?").run(new Date(Date.now() - 25 * 3_600_000).toISOString(), rv.id);
const sweep = await svc.sweepOrphanedWorktreesOnce();
svc.stopWorktreeGcSweeper();
check("(5) the sweep removes it after the 24 h", !fs.existsSync(rv.worktreePath), JSON.stringify(sweep?.skipped));
check("(5) ...and keeps its branch", git(k.repo, "rev-parse", "--verify", rv.branch) === rv.reviewOf.headSha);

// A reviewer that commits after all, and whose branch someone then lands: nothing that was off disk is deleted.
const c = await world("commits");
const cv = await c.spawn({ reviewOfTaskId: c.A });
put(cv.worktreePath, "src/review.txt", "a note\n");
commitAllIn(cv.worktreePath, "docs: a review note");
const before = git(c.repo, "rev-parse", "HEAD");
const landed = await mergeBranch(c.repo, cv.branch, "docs: a review note");
const changes = git(c.repo, "diff", "--name-status", "--no-renames", before, "HEAD").split("\n").sort().join("|");
check("(5) landing a committing reviewer's branch adds the author's and the reviewer's files and deletes none", landed.ok && changes === "A\tevidence/card/run [1].log|A\tsrc/review.txt|M\tsrc/a.txt", `${landed.reason ?? ""} ${changes}`);
c.stop(cv);

// ── (6) who may set it, and what is refused ──────────────────────────────────────────────────────────────
const cfg = (v) => ({ orchestration: { reviewWorktreeExclude: v } });
check("(6) the human and Lead shape accepts it", validateProjectConfigOverride(cfg(PATTERNS)).ok === true);
check("(6) the agent shape rejects it", validateAgentProjectConfigOverride(cfg(PATTERNS)).ok === false);
check("(6) the agent shape still accepts an empty config", validateAgentProjectConfigOverride({}).ok === true);
for (const [why, bad] of [
  ["everything", ["/*"]], ["everything, deep", ["/**"]], ["the root", ["/"]], ["a wildcard top name", ["/e*/x"]],
  ["not anchored", ["evidence/**"]], ["a leading dash", ["-x"]], ["a negation", ["!/a/b"]], ["a line feed", ["/a/b\n/*"]],
  ["a space", ["/a/b c"]], ["a backslash", ["/a\\b"]], ["a dot-dot segment", ["/a/../*"]], ["a dot folder", ["/.github/x"]],
  ["too long", [`/a/${"x".repeat(200)}`]], ["too many", Array.from({ length: 21 }, (_, i) => `/a/${i}`)], ["not a list", "/a/b"],
]) {
  check(`(6) refused: ${why}`, validateProjectConfigOverride(cfg(bad)).ok === false);
}
const entryRepo = initRepo("entry"), primary = initRepo("primary");
const reg = (extra) => validateRepoRegistry([{ key: "other", path: entryRepo, ...extra }], { repoPath: primary, vaultPath: primary, existingKeys: new Set() });
const good = await reg({ reviewWorktreeExclude: PATTERNS });
check("(6) a registry entry keeps its own patterns", good.ok && JSON.stringify(good.value[0].reviewWorktreeExclude) === JSON.stringify(PATTERNS), JSON.stringify(good));
check("(6) a registry entry refuses a bad pattern", (await reg({ reviewWorktreeExclude: ["/*"] })).ok === false);

// ── (7) a successor, and a folder that cannot be asked ───────────────────────────────────────────────────
const READ_NOTICE = `${NOTICE}:`;
const rc = await world("recycle");
const first = await rc.spawn({ reviewOfTaskId: rc.A });
const next = await svc.recycleWorker(rc.mgr, first.id, "go on");
check("(7) a recycled reviewer is told what its folder lacks", rc.prompt(next).includes(READ_NOTICE) && rc.prompt(next).includes("2 tracked file(s)") && rc.prompt(next).includes(PATTERNS[0]) && rc.prompt(next).includes("git show HEAD:<path>"), rc.prompt(next).slice(0, 1500));
rc.stop(next);
const worker = await rc.spawn({ taskId: rc.card("plain") });
const workerNext = await svc.recycleWorker(rc.mgr, worker.id, "go on");
check("(7) a recycled ordinary worker is told nothing", !rc.prompt(workerNext).includes(NOTICE) && !rc.prompt(workerNext).includes("may be missing"));
rc.stop(workerNext);
const unasked = await readNotOnDisk({ repoPath: rc.repo, worktreePath: first.worktreePath, refTimeoutMs: 30_000, gitFactory: () => ({ raw: () => Promise.reject(new Error("no answer")) }) });
check("(7) a folder that cannot be asked is not taken as full", unasked?.state === "unknown", JSON.stringify(unasked));
check("(7) ...and the prompt says files may be missing", composeWorkerStartupPrompt("", "K", first.worktreePath, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, unasked).includes("may be missing"));

// The reason reaches the manager, whole, from both spawn and recycle, and the log.
{
  const sm = await world("warned");
  const sparse = await sm.spawn({ reviewOfTaskId: sm.A });
  sm.stop(sparse);
  const card = sm.card("plain");
  const made = await sm.spawn({ taskId: card });
  sm.stop(made);
  const realLstat = fs.lstatSync, realWarn = console.warn;
  const logged = [];
  fs.lstatSync = (p, ...rest) => {
    if (typeof p === "string" && p.replace(/\\/g, "/").endsWith("info/sparse-checkout")) throw Object.assign(new Error("denied here"), { code: "EPERM" });
    return realLstat(p, ...rest);
  };
  console.warn = (...args) => { logged.push(args.join(" ")); };
  let again, next;
  try {
    again = await sm.spawn({ taskId: card });
    next = await svc.recycleWorker(sm.mgr, again.id, "go on");
  } finally { fs.lstatSync = realLstat; console.warn = realWarn; }
  check("(7b) worker_spawn's answer holds the reason", /denied here/.test(again.folderWarning ?? ""), JSON.stringify(again.folderWarning));
  check("(7b) worker_recycle's answer holds the reason", /denied here/.test(next.folderWarning ?? ""), JSON.stringify(next.folderWarning));
  check("(7b) ...and the daemon's log", logged.filter((l) => l.includes("denied here")).length >= 2, logged.join(" | ").slice(0, 300));
  sm.stop(next);
}

// ── (8) an implementing worker on the card of a tasked review gets the full tree back, or nothing ─────────
const t = await world("tasked");
const revCard = t.card("review");
const trv = await t.spawn({ taskId: revCard, reviewOfTaskId: t.A });
check("(8) control: the tasked review's folder is sparse", !isFullTree(trv.worktreePath));
t.stop(trv);
const indexLock = (wt) => path.resolve(wt, git(wt, "rev-parse", "--git-path", "index.lock"));
fs.writeFileSync(indexLock(trv.worktreePath), "");
let refused = "";
try { await t.spawn({ taskId: revCard }); } catch (e) { refused = e.message; }
check("(8) a tree that cannot be completed refuses the spawn", /full tree could not be put back/.test(refused), refused);
fs.rmSync(indexLock(trv.worktreePath));
const impl = await t.spawn({ taskId: revCard });
check("(8) the plain spawn reuses the folder with the full tree", impl.worktreePath === trv.worktreePath && isFullTree(impl.worktreePath) && git(impl.worktreePath, "status", "--porcelain") === "", git(impl.worktreePath, "status", "--porcelain"));
check("(8) ...and is told of no missing file", !t.prompt(impl).includes(NOTICE));
t.stop(impl);

// A sparse checkout the repository made itself is not Loom's to undo.
const own = initRepo("own");
const ownWt = path.join(mkdtempManaged("loom-rsw-ownwt-"), "wt");
git(own, "worktree", "add", "-q", ownWt, "-b", "own");
git(ownWt, "sparse-checkout", "set", "--no-cone", "/*", ...PATTERNS.map((p) => `!${p}`));
const left = await restoreFullTree(wtLib.sparseRestoreInput(own, ownWt));
check("(8) a sparse checkout without Loom's marker is left as it is", left.ok === true && !isFullTree(ownWt));

// ── (9) a self-check and a landing never judge the sparse folder ─────────────────────────────────────────
const sawFull = [];
const gates = new SessionService(db, host, new OrchestrationControl(), {
  syncAttachBudgetMs: 120_000, spawnCreateWorktreeTestDeps: testDeps, reapWorktreeProcesses: async () => ({ killedPids: [] }),
  runGate: async (_cmd, cwd) => { sawFull.push(isFullTree(cwd)); return { passed: true, steps: [{ step: "gate", durationMs: 1, status: 0 }] }; },
});
const gated = { orchestration: { reviewWorktreeExclude: PATTERNS, gateCommand: "node -e \"process.exit(0)\"" } };
for (const door of ["run_gate", "worker_merge_confirm"]) {
  const g = await world(`door-${door.replace(/\W/g, "")}`, gated);
  const gr = await g.spawn({ reviewOfTaskId: g.A });
  put(gr.worktreePath, "src/review.txt", "a note\n");
  commitAllIn(gr.worktreePath, "docs: a review note");
  g.stop(gr);
  check(`(9 ${door}) control: the folder is sparse`, !isFullTree(gr.worktreePath));
  const run = () => (door === "run_gate" ? gates.runWorkerGate(gr.id) : gates.confirmWorkerMerge(g.mgr, gr.id));
  const mainBefore = git(g.repo, "rev-parse", "HEAD");
  fs.writeFileSync(indexLock(gr.worktreePath), "");
  const seen = sawFull.length;
  let outcome, thrown = "";
  try { outcome = await run(); } catch (e) { thrown = e.message; }
  check(`(9 ${door}) a tree that cannot be completed is refused, with no gate and nothing landed`,
    sawFull.length === seen && git(g.repo, "rev-parse", "HEAD") === mainBefore &&
    (door === "run_gate" ? /full tree could not be put back/.test(thrown) : outcome?.worktreeReuseRefused === "worktree-full-tree-not-restored"),
    thrown || JSON.stringify(outcome));
  if (door === "worker_merge_confirm") check("(9) a refusal after a disable that failed does not say nothing was changed", !/nothing was changed/.test(outcome?.detailText ?? "nothing was changed"), outcome?.detailText);
  if (door === "run_gate") check("(9) run_gate sends the worker to its manager and orders no retry of its own", /report this to your manager\./.test(thrown) && /NOT a gate verdict/.test(thrown) && !/then retry/.test(thrown), thrown);
  if (door === "run_gate") check("(9 S4) run_gate tells the worker not to run git there, and no step that changes git's files", /Do not retry and do not run git in this folder: report this to your manager/.test(thrown) && !/delete |sparse-checkout disable|--unset|and retry|rename this folder/.test(thrown), thrown);
  if (door === "worker_merge_confirm") check("(9 S4) ...while the manager keeps the refusal's own remedy", /delete \S*index\.lock and retry/.test(outcome?.detailText ?? ""), outcome?.detailText);
  fs.rmSync(indexLock(gr.worktreePath));
  if (door === "worker_merge_confirm") {
    // The restore cannot tell whether an earlier run wrote there.
    const mark = path.resolve(gr.worktreePath, git(gr.worktreePath, "rev-parse", "--git-dir"), "loom-review-sparse");
    fs.rmSync(mark);
    fs.mkdirSync(mark);
    let cannot;
    try { cannot = await run(); } catch (e) { cannot = { detailText: e.message }; }
    check("(9 S3) confirm says nothing was changed of the canonical repository only, beside 'could not tell'", cannot?.worktreeReuseRefused === "worktree-full-tree-not-restored" && /canonical repo untouched\./.test(cannot.detailText) && !/nothing was changed/.test(cannot.detailText), JSON.stringify(cannot));
    fs.rmSync(mark, { recursive: true });
    fs.writeFileSync(mark, "cut\n");
  }
  try { outcome = await run(); thrown = ""; } catch (e) { thrown = e.message; }
  check(`(9 ${door}) the gate then runs on the full tree`, sawFull.length > seen && sawFull.slice(seen).every(Boolean), thrown || JSON.stringify({ outcome, sawFull }));
}

// A repo with no gate command: the reviewer is sent to a self-check of its own, on the full tree.
const ng = await world("nogate");
const ngr = await ng.spawn({ reviewOfTaskId: ng.A });
ng.stop(ngr);
const ngSparse = !isFullTree(ngr.worktreePath);
const noGate = await gates.runWorkerGate(ngr.id);
check("(9 no gate command) run_gate puts the tree back before it says there is nothing to run", ngSparse && noGate.value?.ran === false && isFullTree(ngr.worktreePath), `${ngSparse} ${JSON.stringify(noGate)}`);

// The tools' own answers carry the reason, not only the service's.
{
  const tm = await world("tools");
  const sparse = await tm.spawn({ reviewOfTaskId: tm.A });
  tm.stop(sparse);
  const card = tm.card("plain");
  const made = await tm.spawn({ taskId: card });
  tm.stop(made);
  const router = new OrchestrationMcpRouter(db, gates);
  const call = (name, args) => callTool(router.buildServer(tm.mgr, "manager"), name, args);
  const realLstat = fs.lstatSync, realWarn = console.warn;
  fs.lstatSync = (p, ...rest) => {
    if (typeof p === "string" && p.replace(/\\/g, "/").endsWith("info/sparse-checkout")) throw Object.assign(new Error("denied to the tool"), { code: "EPERM" });
    return realLstat(p, ...rest);
  };
  console.warn = () => {};
  let spawnedByTool, recycledByTool;
  try {
    spawnedByTool = await call("worker_spawn", { taskId: card, agentId: tm.agent, kickoffPrompt: "K-tool" });
    recycledByTool = await call("worker_recycle", { workerSessionId: spawnedByTool.workerSessionId, handoffSummary: "go on" });
  } finally { fs.lstatSync = realLstat; console.warn = realWarn; }
  check("(9t) the worker_spawn tool answers with the reason", /denied to the tool/.test(spawnedByTool?.folderWarning ?? ""), JSON.stringify(spawnedByTool));
  check("(9t) the worker_recycle tool answers with the reason", /denied to the tool/.test(recycledByTool?.folderWarning ?? ""), JSON.stringify(recycledByTool));
  if (recycledByTool?.newWorkerSessionId) tm.stop(db.getSession(recycledByTool.newWorkerSessionId));
}

// ── (10) what the cut's own checks catch, and what it keeps ──────────────────────────────────────────────
async function reviewUnder(tag, hook, prepare) {
  const x = await world(tag);
  await prepare?.(x);
  fake = hook ?? null;
  let r, err;
  try { r = await x.spawn({ reviewOfTaskId: x.A }); } catch (e) { err = e; }
  fake = null;
  if (r) x.stop(r);
  return { x, r, err };
}
const fellBack = ({ r, err }, why) => !!r && isFullTree(r.worktreePath) && why.test(r.reviewOf?.fullTreeWarning ?? "") && r.reviewOf.notOnDisk === undefined
  ? true : (console.log(err?.message ?? JSON.stringify(r?.reviewOf)), false);
const once = (match, answer) => { let hit = 0; return (a) => (match(a) && hit++ === 0 ? answer : undefined); };

check("(10) a new tree that does not read clean is given up", fellBack(await reviewUnder("dirty", once((a) => a[0] === "status" && a.includes("--untracked-files=normal"), "?? x\0")), /does not read clean/));
check("(10) a reviewed file that does not come back gives the cut up", fellBack(await reviewUnder("noreapply", once((a) => a[1] === "reapply", "")), /still not on disk/));
const inAuthor = (x, work) => { work(x.author.worktreePath); commitAllIn(x.author.worktreePath, "feat: more"); };
check("(10) more reviewed files than the limit gives the cut up", fellBack(await reviewUnder("limit", null, (x) => inAuthor(x, (wt) => {
  for (let i = 0; i <= REVIEW_SPARSE_MAX_KEPT; i++) put(wt, `evidence/big/${i}.log`, "x\n");
})), /limit/));
const deleting = await reviewUnder("deletes", null, (x) => inAuthor(x, (wt) => fs.rmSync(path.join(wt, OLD[0]))));
check("(10) a reviewed branch that deletes an excluded file is still cut sparse", deleting.r?.reviewOf?.notOnDisk?.kept === 1, deleting.err?.message ?? JSON.stringify(deleting.r?.reviewOf));
const moved = await reviewUnder("mainmoved", null, (x) => { for (const f of OLD) put(x.repo, f, "main changed it\n"); commitAllIn(x.repo, "chore: main moves"); });
check("(10) what only main changed is not put back", moved.r?.reviewOf?.notOnDisk?.kept === 1, moved.err?.message ?? JSON.stringify(moved.r?.reviewOf));
check("(10) a reviewed commit already on HEAD gives the full tree", fellBack(await reviewUnder("merged", null, (x) => git(x.repo, "merge", "-q", "--no-edit", x.author.branch)), /cannot be told/));

let removes = 0;
const unsure = await reviewUnder("unsure", (a) => {
  if (a[0] === "worktree" && a[1] === "remove") removes++;
  return a[0] === "checkout" ? new Error("git checkout exceeded 1ms, killed, but did not die within 1ms — giving up (hung git child?)") : undefined;
});
check("(10) a child that may still write: the spawn fails, nothing is removed, the record stays locked", !unsure.r && removes === 0 && locked(unsure.x.repo) === 1, `${unsure.err?.message} removes=${removes}`);

const failing = (also) => {
  let removeFailed = false;
  return (a) => {
    if (a[0] === "checkout") return new Error("injected checkout failure");
    if (a[0] === "worktree" && a[1] === "remove") { removeFailed = true; return new Error("injected remove failure"); }
    return removeFailed ? also?.(a) : undefined;
  };
};
const stuck = await reviewUnder("stuck", failing());
const stuckWt = git(stuck.x.repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).find((p) => !p.endsWith(path.basename(stuck.x.author.worktreePath)) && path.resolve(p) !== path.resolve(stuck.x.repo));
check("(10) a clean-up that fails: the cut's reason first, the clean-up's behind it", /injected checkout failure.*could not be removed: .*injected remove failure.*retried/.test(stuck.err?.message ?? ""), stuck.err?.message);
check("(10) ...and the removal is retried", !!stuckWt && wtLib.hasPendingAddCleanupRetry(path.resolve(stuckWt)), stuckWt);
const unlisted = await reviewUnder("unlisted", failing((a) => (a[0] === "worktree" && a[1] === "list" ? "" : undefined)));
const movedTo = /moved to (.+)\)$/.exec(unlisted.err?.message ?? "")?.[1];
check("(10) a folder git no longer lists is moved into the worktree trash", !!movedTo && movedTo.includes(".loom-removing") && fs.existsSync(movedTo), unlisted.err?.message);

// ── (12) nothing left out, and a restart latched while the tree is put back ──────────────────────────────
const none = await world("nomatch", { orchestration: { reviewWorktreeExclude: ["/nothing-here/"] } });
const nm = await none.spawn({ reviewOfTaskId: none.A });
check("(12) patterns that match no file: nobody is told of missing files", !none.prompt(nm).includes(NOTICE) && nm.reviewOf.notOnDisk === undefined && nm.reviewOf.fullTreeWarning === undefined, JSON.stringify(nm.reviewOf));
none.stop(nm);

const l = await world("latch", gated);
const lr = await l.spawn({ reviewOfTaskId: l.A });
l.stop(lr);
const ran = sawFull.length;
const pending = gates.runWorkerGate(lr.id);
gates.restartAdmissionLatch = true; // set while the call is still putting the tree back
let latched = "";
try { await pending; } catch (e) { latched = e.message; }
gates.restartAdmissionLatch = false;
check("(12) a restart latched during a restore refuses, and no gate is started", /daemon restart is pending/.test(latched) && sawFull.length === ran && gates.pendingOps.peek(`gate:${lr.id}`) === undefined, `${latched} ran=${sawFull.length - ran}`);

// A reuse spawn that answered "pending" sends its error later: the reason and its remedy go out whole.
{
  const pm = await world("pending", gated);
  const review = pm.card("review");
  const sparse = await pm.spawn({ taskId: review, reviewOfTaskId: pm.A });
  pm.stop(sparse);
  const sent = [];
  const enqueue = host.enqueueStdin.bind(host);
  host.enqueueStdin = (id, text, ...rest) => { if (id === pm.mgr) sent.push(text); return enqueue(id, text, ...rest); };
  fake = (args) => (args[0] === "ls-files" && args[1] === "-v" ? new CanonicalGitCommondirRefusal(`.git carries its own "commondir" file: ${"a long reason ".repeat(30)}END OF REASON.`) : undefined);
  try {
    await svc.spawnWorkerTracked(pm.mgr, { taskId: review, agentId: pm.agent, kickoffPrompt: "K-pending" });
    // Anchored on the notice itself; one that never comes leaves `notice` empty, which the rows below fail on.
    await waitUntil(() => sent.some((t) => t.includes("[loom:spawn-failed]")), { timeoutMs: 60_000, intervalMs: 100, label: "the spawn-failed notice" }).catch(() => {});
  } finally { fake = null; host.enqueueStdin = enqueue; }
  const notice = sent.find((t) => t.includes("[loom:spawn-failed]")) ?? "";
  check("(10p) a pending reuse spawn's notice holds the refusal's whole remedy", /END OF REASON/.test(notice) && /do not retry\./.test(notice) && /refusing to reuse it/.test(notice), notice || sent.join(" | ").slice(0, 300));
  check("(10p M1) ...and offers no replay beside it", notice !== "" && !/retryOpId/.test(notice), notice);
  check("(10p M4) ...with one full stop after the reason", notice !== "" && !/\.\./.test(notice.replace(/\.\.\./g, "")), notice);
}

// ── (11) a registered repo is cut by its own patterns, never the project's ───────────────────────────────
for (const [tag, entry, sparse] of [["entry-own", { reviewWorktreeExclude: PATTERNS }, true], ["entry-none", {}, false]]) {
  const second = initRepo(`${tag}-second`);
  const m = await world(tag);
  db.updateProject(m.proj, { repos: [{ key: "other", path: second, ...entry }] });
  const card = m.card("entry");
  db.updateTask(card, { repoKey: "other" });
  const a = await m.spawn({ taskId: card });
  put(a.worktreePath, "src/a.txt", "changed\n");
  commitAllIn(a.worktreePath, "feat: work");
  m.stop(a);
  const r = await m.spawn({ reviewOfTaskId: card });
  check(`(11 ${tag}) the review in the registered repo is ${sparse ? "cut sparse" : "full although the project key is set"}`, sparse ? !isFullTree(r.worktreePath) && !!r.reviewOf.notOnDisk : isFullTree(r.worktreePath) && r.reviewOf.notOnDisk === undefined, JSON.stringify(r.reviewOf));
  if (sparse) {
    const successor = await svc.recycleWorker(m.mgr, r.id, "go on");
    check(`(11 ${tag}) a recycled reviewer of a registered repo is told what its folder lacks`, m.prompt(successor).includes(READ_NOTICE) && m.prompt(successor).includes("2 tracked file(s)") && !m.prompt(successor).includes("may be missing"), m.prompt(successor).slice(0, 1500));
    m.stop(successor);
    // The registry entry removed while the worker lived: no other repository is asked about the folder.
    db.updateProject(m.proj, { repos: [] });
    const orphan = await svc.recycleWorker(m.mgr, successor.id, "go on");
    check(`(11 ${tag}) a recycle whose repo is gone from the registry asks nobody`, !/may be missing|mixed up|did not answer/.test(m.prompt(orphan)) && orphan.folderWarning === undefined, m.prompt(orphan).slice(0, 1200));
    m.stop(orphan);
  } else m.stop(r);
}

finishAndExit(failures);
