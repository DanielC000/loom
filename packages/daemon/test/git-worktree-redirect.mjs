// Card 2bc8a1e5 — a worker-writable git setting (`core.worktree`) must never make a daemon git call act on
// another folder. Real git, real daemon functions, throwaway repos + LOOM_HOME. Every scenario runs twice:
// a CONTROL without the setting and a PLANTED run with it.
// Run after build: node test/git-worktree-redirect.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wtr-h-");
requireHermeticEnv();

const BASE = fs.realpathSync.native(mkdtempManaged("loom-wtr-"));
const gitconfig = path.join(BASE, "gitconfig");
fs.writeFileSync(gitconfig, "[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { createWorktree, removeWorktree, mergeMainIntoWorktree, mergeBranch, attemptCodexAutoCommit, readWorktreeUncommittedState } =
  await import("../dist/git/worktrees.js");
const { runBatchedMerge } = await import("../dist/git/batch-merge.js");
const { GitWriter } = await import("../dist/git/writer.js");
const { commitVault } = await import("../dist/vault/versioner.js");

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return "<absent>"; } };
const short = (v) => JSON.stringify(v ?? null).split(BASE.replaceAll("\\", "\\\\")).join("<base>").slice(0, 420);

/** Every planted target must sit under this run's own temp root, so no run can ever point at a real folder. */
function inBase(p) {
  const r = path.resolve(p);
  if (!r.startsWith(BASE + path.sep)) throw new Error(`refusing: ${r} is outside the temp root ${BASE}`);
  return r;
}

let seq = 0;
function makeRepo() {
  const root = path.join(BASE, `r${++seq}`);
  const repo = path.join(root, "main");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "a.txt"), "OTHER-FOLDER\n");
  return { repo, other, id: `${seq}` };
}
const cut = (repo, id, task = "t") => createWorktree(repo, `wtr-p-${id}`, `wtr-${task}-${id}`);

/** Plant in the worktree's OWN config.worktree (needs extensions.worktreeConfig in the shared config). */
function plantInWorktree(repo, wt, target) {
  console.log(`      [plant] ${path.relative(BASE, wt)} config.worktree core.worktree -> ${path.relative(BASE, inBase(target))}`);
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(wt, "config", "--worktree", "core.worktree", inBase(target).replaceAll("\\", "/"));
}
/** Plant in the SHARED config: moves the main checkout's calls, no extension needed. */
function plantShared(repo, target) {
  console.log(`      [plant] ${path.relative(BASE, repo)} shared core.worktree -> ${path.relative(BASE, inBase(target))}`);
  git(repo, "config", "core.worktree", inBase(target).replaceAll("\\", "/"));
}

async function scenario(name, run) {
  for (const planted of [false, true]) {
    console.log(`\n== ${name} — ${planted ? "PLANTED" : "control"}`);
    try { await run(planted, planted ? "planted" : "control"); }
    catch (e) { console.log(`      threw: ${short(String(e.message).split("\n")[0])}`); check(planted, `${name} [${planted ? "planted" : "control"}] did not throw`); }
  }
}

await scenario("1 respawn on a 0-ahead branch (recut reset --hard)", async (planted, tag) => {
  const { repo, id } = makeRepo();
  const { worktreePath: wt } = await cut(repo, id);
  fs.writeFileSync(path.join(repo, "a.txt"), "OWNER-UNCOMMITTED\n");
  if (planted) plantInWorktree(repo, wt, repo);
  let out;
  try { out = await cut(repo, id); }
  finally { check(read(path.join(repo, "a.txt")) === "OWNER-UNCOMMITTED\n", `[${tag}] the main checkout's uncommitted edit survives`); }
  console.log(`      result: ${short(out.discardedOnRecut)}`);
});

await scenario("2 dirty check on a worktree (gates removal)", async (planted, tag) => {
  const { repo, id } = makeRepo();
  const { worktreePath: wt } = await cut(repo, id);
  fs.writeFileSync(path.join(wt, "a.txt"), "WORKER-UNCOMMITTED\n");
  const clean = path.join(path.dirname(repo), "cleancopy");
  fs.mkdirSync(clean);
  fs.writeFileSync(path.join(clean, "a.txt"), "base\n");
  if (planted) plantInWorktree(repo, wt, clean);
  const st = await readWorktreeUncommittedState(repo, wt);
  console.log(`      state: ${short(st)}`);
  check(st.state !== "clean", `[${tag}] a dirty worktree never reads as clean`);
});

await scenario("3 forward merge of main into a worktree", async (planted, tag) => {
  const { repo, other, id } = makeRepo();
  const { worktreePath: wt, branch } = await cut(repo, id);
  fs.writeFileSync(path.join(wt, "w.txt"), "w\n");
  git(wt, "add", "-A"); git(wt, "commit", "-qm", "work");
  fs.writeFileSync(path.join(repo, "m.txt"), "from-main\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "main moves");
  if (planted) plantInWorktree(repo, wt, other);
  let r;
  try { r = await mergeMainIntoWorktree(repo, wt, {}, undefined, branch); }
  finally { check(read(path.join(other, "m.txt")) === "<absent>", `[${tag}] nothing written into the other folder`); }
  console.log(`      result: ${short(r)}`);
  check(planted ? r.ok === false || read(path.join(wt, "m.txt")) === "from-main\n" : read(path.join(wt, "m.txt")) === "from-main\n",
    `[${tag}] merged into the worktree itself, or refused`);
});

await scenario("4 squash in the canonical checkout (shared config)", async (planted, tag) => {
  const { repo, other, id } = makeRepo();
  const { worktreePath: wt, branch } = await cut(repo, id);
  fs.writeFileSync(path.join(wt, "w.txt"), "w\n");
  git(wt, "add", "-A"); git(wt, "commit", "-qm", "work");
  if (planted) plantShared(repo, other);
  let r;
  try { r = await mergeBranch(repo, branch, "feat(x): y"); }
  finally {
    check(read(path.join(other, "w.txt")) === "<absent>" && read(path.join(other, "a.txt")) === "OTHER-FOLDER\n", `[${tag}] nothing written into the other folder`);
  }
  console.log(`      result: ${short(r)}`);
  check(planted ? r.ok === false : r.ok === true && read(path.join(repo, "w.txt")) === "w\n", `[${tag}] ${planted ? "refused" : "landed in the main checkout"}`);
});

for (const [label, conflicting] of [["5a batch land", false], ["5b batch rollback after a conflict", true]]) {
  await scenario(label, async (planted, tag) => {
    const { repo, other, id } = makeRepo();
    const { worktreePath: w1, branch: b1 } = await cut(repo, id, "one");
    fs.writeFileSync(path.join(w1, "one.txt"), "1\n"); fs.writeFileSync(path.join(w1, "a.txt"), "one\n");
    git(w1, "add", "-A"); git(w1, "commit", "-qm", "feat(x): one");
    const { worktreePath: w2, branch: b2 } = await cut(repo, id, "two");
    fs.writeFileSync(path.join(w2, conflicting ? "a.txt" : "two.txt"), "two\n");
    git(w2, "add", "-A"); git(w2, "commit", "-qm", "feat(x): two");
    const base = git(repo, "rev-parse", "HEAD");
    const { worktreePath: batch } = await cut(repo, id, "batch");
    if (planted) plantInWorktree(repo, batch, other);
    const candidates = [[b1, "one"], [b2, "two"]].map(([branch, n]) => ({ workerSessionId: n, taskId: n, branch, taskTitle: `feat(x): ${n}`, cutBaseSha: null }));
    let r;
    try { r = await runBatchedMerge(repo, batch, base, candidates, async () => ({ passed: true })); }
    finally {
      check(read(path.join(other, "one.txt")) === "<absent>" && read(path.join(other, "a.txt")) === "OTHER-FOLDER\n", `[${tag}] nothing written into the other folder`);
    }
    console.log(`      result: ok=${r.ok} landed=${r.landed.length} dropped=${short(r.dropped.map((d) => d.reason))} reason=${short(r.reason)}`);
    if (!planted) check(r.landed.length === (conflicting ? 1 : 2), `[${tag}] the expected candidates landed`);
  });
}

await scenario("6 codex auto-commit", async (planted, tag) => {
  const { repo, other, id } = makeRepo();
  const { worktreePath: wt, branch } = await cut(repo, id);
  fs.writeFileSync(path.join(wt, "w.txt"), "worker\n");
  if (planted) plantInWorktree(repo, wt, other);
  const r = await attemptCodexAutoCommit(wt, branch, { summary: "work" }, { trustedMainRoot: repo });
  console.log(`      result: ${short(r)}`);
  const tree = git(repo, "show", `${branch}:a.txt`);
  check(tree === "base", `[${tag}] the other folder's content is not committed onto the worker branch (a.txt=${JSON.stringify(tree)})`);
});

await scenario("7 worktree removal", async (planted, tag) => {
  const { repo, other, id } = makeRepo();
  const { worktreePath: wt } = await cut(repo, id);
  if (planted) { plantInWorktree(repo, wt, other); plantShared(repo, other); }
  let r;
  try { r = await removeWorktree(repo, wt); }
  finally { check(read(path.join(other, "a.txt")) === "OTHER-FOLDER\n", `[${tag}] the other folder is untouched`); }
  check(r.removed && !fs.existsSync(wt), `[${tag}] the worktree itself was removed`);
});

await scenario("8 human REST git writer: commit (shared config)", async (planted, tag) => {
  const { repo, other } = makeRepo();
  fs.writeFileSync(path.join(repo, "a.txt"), "OWNER-CHANGE\n");
  if (planted) plantShared(repo, other);
  const r = await new GitWriter(repo).commit("chore(x): owner");
  console.log(`      result: ${short(r)}`);
  const committed = git(repo, "show", "HEAD:a.txt");
  check(committed !== "OTHER-FOLDER", `[${tag}] the other folder's content is not committed (HEAD a.txt=${JSON.stringify(committed)})`);
  if (planted) check(/^refused, nothing was run: .*config --file/.test(r.error ?? ""), `[${tag}] the commit error carries the remedy`);
});

await scenario("9 human REST git writer: checkout (shared config)", async (planted, tag) => {
  const { repo, other } = makeRepo();
  git(repo, "checkout", "-qb", "feature");
  fs.writeFileSync(path.join(repo, "a.txt"), "feature\n");
  git(repo, "commit", "-qam", "f");
  git(repo, "checkout", "-q", "main");
  fs.writeFileSync(path.join(other, "a.txt"), "base\n"); // looks clean against main, so checkout is willing to overwrite it
  if (planted) plantShared(repo, other);
  const r = await new GitWriter(repo).checkout("feature");
  console.log(`      result: ${short(r)}`);
  check(read(path.join(other, "a.txt")) === "base\n", `[${tag}] nothing written into the other folder`);
  if (planted) {
    check(/^refused, nothing was run: .*config --file/.test(r.error ?? ""), `[${tag}] the checkout error carries the remedy`);
    const made = await new GitWriter(repo).createBranch("made");
    check(/^refused, nothing was run: .*config --file/.test(made.error ?? ""), `[${tag}] the create-branch error carries the remedy`);
  }
});

await scenario("10 vault commit (vault is its own repo)", async (planted, tag) => {
  const { repo, other } = makeRepo();
  fs.writeFileSync(path.join(repo, "note.md"), "note\n");
  if (planted) plantShared(repo, other);
  const r = await commitVault(repo, "docs(x): note");
  const names = git(repo, "show", "--name-status", "--format=", "HEAD");
  console.log(`      result: ${short(r)} HEAD=${short(names)}`);
  check(git(repo, "show", "HEAD:a.txt") === "base", `[${tag}] the other folder's content is not committed into the vault`);
});

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
