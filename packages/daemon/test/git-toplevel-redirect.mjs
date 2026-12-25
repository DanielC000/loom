// Card e96aebf2 — a repo's own git config (or a damaged / borrowed `.git`) must not get past the checks
// that keep a project's vault and its repos apart, nor move where the vault committer, the companion push
// target or the operational-home guard act. Real git, throwaway folders, throwaway LOOM_HOME and remotes.
// Run after build: node test/git-toplevel-redirect.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlr-home-");
requireHermeticEnv();

// A hermetic git identity and config for this process and every git child it starts.
const base = fs.realpathSync.native(mkdtempManaged("loom-tlr-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { checkVaultRepoTripleContainment } = await import("../dist/projects/vault-path.js");
const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, resolveVaultGitTarget, VaultVersioner } = await import("../dist/vault/versioner.js");
const { GitWriter } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const fwd = (p) => p.replace(/\\/g, "/");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
/** A fresh folder whose name has a space, so every message and remedy is exercised with one. */
const dir = (tag) => { const d = path.join(base, `${tag} ${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
function repo(d, file = "f.txt") {
  fs.mkdirSync(d, { recursive: true });
  git(d, "init", "-q");
  fs.writeFileSync(path.join(d, file), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const gitDirOf = (d) => path.join(d, ".git");
const commits = (d) => Number(git(base, `--git-dir=${gitDirOf(d)}`, "rev-list", "--count", "HEAD"));
const write = (d, name = `n${n++}.md`) => fs.writeFileSync(path.join(d, name), "note\n");
const link = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

const events = [];
let listed = [];
let registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered, sharedVaultRoots: () => listed, recordEvent: (d) => events.push(d) });
const eventsFor = (vault, reason) => events.filter((e) => e.vaultPath === vault && e.reason === reason);
const fakeDb = (vaultPath) => ({
  listAllProjects: () => [{ id: "p", name: "p", vaultPath, archivedAt: null }],
  listRecentEventsByKinds: () => [...events].reverse().map((detail) => ({ detail })),
  appendEvent: () => {},
});
async function boot(vaultPath) {
  return startVaultVersioners(fakeDb(vaultPath), { debounceMs: 3_600_000 });
}

/** A repo at <shared>/code inside a shared notes root that is itself a repo, plus a foreign-check context. */
function nested() {
  const d = dir("case");
  const shared = repo(path.join(d, "shared"), "root.md");
  const code = repo(path.join(shared, "code"), "src.txt");
  fs.mkdirSync(path.join(code, "notes"));
  write(path.join(code, "notes"));
  const elsewhere = path.join(d, "elsewhere dir");
  fs.mkdirSync(elsewhere);
  return { d, shared, code, elsewhere, other: repo(path.join(d, "other")) };
}
const vaultInForeignRepo = (L) => checkVaultRepoTripleContainment(
  { repoPath: L.other, vaultPath: path.join(L.code, "notes"), repos: [] },
  { foreign: { paths: [L.code], vaultPaths: [], sharedVaultRoots: [L.shared] } });
const repoOverForeignVault = (L) => checkVaultRepoTripleContainment(
  { repoPath: L.code, vaultPath: "", repos: [] },
  { foreign: { paths: [], vaultPaths: [path.join(L.code, "notes")], sharedVaultRoots: [L.shared] } });
const vaultOverOwnRepo = (L, stored) => checkVaultRepoTripleContainment(
  { repoPath: L.code, vaultPath: L.shared, repos: [] },
  stored ? { foreign: { paths: [], sharedVaultRoots: [], storedVaultPath: stored.vaultPath, storedPrimaryRepoPath: stored.repoPath } } : {});

const config = (d, ...a) => git(d, "config", ...a);
const REDIRECTS = {
  "core.worktree": (L) => config(L.code, "core.worktree", fwd(L.shared)),
  "config.worktree": (L) => { config(L.code, "extensions.worktreeConfig", "true"); config(L.code, "--worktree", "core.worktree", fwd(L.shared)); },
  "HEAD deleted": (L) => fs.rmSync(path.join(gitDirOf(L.code), "HEAD")),
  "HEAD garbage": (L) => fs.writeFileSync(path.join(gitDirOf(L.code), "HEAD"), "junk\n"),
};
const DENIALS = {
  "core.bare": (L) => config(L.code, "core.bare", "true"),
  "core.worktree elsewhere": (L) => config(L.code, "core.worktree", fwd(L.elsewhere)),
  "config syntax error": (L) => fs.appendFileSync(path.join(gitDirOf(L.code), "config"), "[[[\n"),
  "format version 99": (L) => config(L.code, "core.repositoryformatversion", "99"),
};

// (1) A repo inside a shared vault root whose git answer names the root.
{
  const L = nested();
  check("(1) control: vault inside the foreign repo is refused", (await vaultInForeignRepo(L)).ok === false);
  check("(1) control: repo over a foreign vault is refused", (await repoOverForeignVault(L)).ok === false);
}
for (const [name, plant] of Object.entries(REDIRECTS)) {
  const L = nested();
  plant(L);
  const a = await vaultInForeignRepo(L);
  const b = await repoOverForeignVault(L);
  check(`(1) ${name}: vault inside the foreign repo stays refused`, a.ok === false);
  check(`(1) ${name}: repo over a foreign vault stays refused`, b.ok === false);
  check(`(1) ${name}: the refusal names where git looked and where the .git is`, !a.ok && a.error.includes("nearest .git is in"));
}
{
  // Ordinary: a plain subfolder of the listed shared root IS exempt (another project's repoPath there).
  const L = nested();
  const sub = path.join(L.shared, "topic");
  fs.mkdirSync(path.join(sub, "notes"), { recursive: true });
  const r = await checkVaultRepoTripleContainment(
    { repoPath: L.other, vaultPath: path.join(sub, "notes"), repos: [] },
    { foreign: { paths: [sub], vaultPaths: [], sharedVaultRoots: [L.shared] } });
  check("(1) ordinary: a subfolder-bound repo of the listed shared root is still exempt", r.ok === true);
  const linked = path.join(L.d, "linked shared");
  link(L.shared, linked);
  const viaLink = await checkVaultRepoTripleContainment(
    { repoPath: L.other, vaultPath: path.join(linked, "topic", "notes"), repos: [] },
    { foreign: { paths: [path.join(linked, "topic")], vaultPaths: [], sharedVaultRoots: [L.shared] } });
  check("(1) ordinary: the same through a linked folder", viaLink.ok === true);
}

// (2) "Is this a repo?" answering no must not drop the project's own repo from containment.
{
  const L = nested();
  check("(2) control: vault containing the own repo is refused", (await vaultOverOwnRepo(L)).ok === false);
}
for (const [name, plant] of Object.entries(DENIALS)) {
  const L = nested();
  plant(L);
  const r = await vaultOverOwnRepo(L);
  check(`(2) ${name}: vault containing the own repo stays refused`, r.ok === false && r.error.includes("would contain"));
  check(`(2) ${name}: the refusal says git does not report the repo`, !r.ok && r.error.includes("although there is a .git in"));
  check(`(2) ${name}: resending the STORED pair is not newly refused`,
    (await vaultOverOwnRepo(L, { vaultPath: L.shared, repoPath: L.code })).ok === true);
  check(`(2) ${name}: a CHANGED vaultPath is refused`,
    (await vaultOverOwnRepo(L, { vaultPath: path.join(L.d, "old vault"), repoPath: L.code })).ok === false);
  check(`(2) ${name}: a CHANGED repoPath is refused`,
    (await vaultOverOwnRepo(L, { vaultPath: L.shared, repoPath: L.other })).ok === false);
}

// (3) The web form resends vaultPath on every save: an already-bound overlapping vault still saves.
{
  const L = nested();
  config(L.code, "core.bare", "true");
  const db = new Db(path.join(home, "tlr.db"));
  db.insertProject({ id: "p1", name: "Before", repoPath: L.code, vaultPath: L.shared, config: {}, createdAt: new Date().toISOString(), archivedAt: null, reserved: false });
  const stub = {};
  const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, control: stub, usageStatus: stub });
  const patch = (payload) => app.inject({ method: "PATCH", url: "/api/projects/p1", payload });
  const renamed = await patch({ name: "After", vaultPath: L.shared });
  check("(3) REST rename that resends the stored vaultPath saves", renamed.statusCode === 200 && db.getProject("p1").name === "After");
  const moved = await patch({ vaultPath: path.join(L.shared, "code") });
  check("(3) REST PATCH to a CHANGED, overlapping vaultPath is refused", moved.statusCode === 400);
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "New", repoPath: L.code, vaultPath: L.shared } });
  check("(3) REST create over a repo git denies is refused", created.statusCode === 400);
  await app.close();
  db.close();
}

// (4) A `.git` FILE (or link) that borrows another folder's git dir: nothing lands on that branch.
for (const shape of ["pointer file", "link", "another linked worktree's entry"]) {
  const d = dir("borrow");
  const code = repo(path.join(d, "code"), "secret.txt");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  write(vault);
  let watched = code;
  if (shape === "pointer file") fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDirOf(code))}\n`);
  else if (shape === "link") link(gitDirOf(code), path.join(vault, ".git"));
  else {
    watched = path.join(d, "code wt");
    git(code, "worktree", "add", "-q", watched, "-b", "w");
    fs.copyFileSync(path.join(watched, ".git"), path.join(vault, ".git"));
  }
  registered = [{ id: "c", repoPath: code, repos: [], vaultOnly: false, vaultPath: "" }];
  const head = () => git(watched, "rev-parse", "HEAD");
  const before = head();
  const r1 = await commitVault(vault, "vault-commit");
  const r2 = await commitVault(vault, "vault-commit");
  check(`(4) ${shape}: the commit is refused`, r1.committed === false && r1.blockedReason === "untrusted-git" && r2.committed === false);
  check(`(4) ${shape}: the code branch did not move`, head() === before);
  check(`(4) ${shape}: one event for the episode`, eventsFor(vault, "untrusted-git-answer").length === 1);
  const target = await resolveVaultGitTarget(vault);
  check(`(4) ${shape}: it is not a push target`, target.ok === false);
  const started = await boot(vault);
  write(vault);
  started[0]?.flushSync();
  for (const v of started) await v.stop();
  check(`(4) ${shape}: boot and shutdown flush do not commit there either`, head() === before);
  registered = [];
}
{
  // Ordinary `.git` files and links keep committing: linked worktree, submodule, separate git dir.
  const d = dir("ordinary");
  const main = repo(path.join(d, "main"));
  const wt = path.join(d, "linked wt");
  git(main, "worktree", "add", "-q", wt, "-b", "w");
  const lib = repo(path.join(d, "lib"), "l.txt");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(lib), "mod");
  const sep = path.join(d, "separate");
  fs.mkdirSync(sep);
  git(sep, "init", "-q", `--separate-git-dir=${path.join(d, "sep store")}`);
  for (const [name, v] of [["linked worktree", wt], ["submodule", path.join(main, "mod")], ["separate git dir", sep]]) {
    write(v);
    const r = await commitVault(v, "vault-commit");
    check(`(4) ordinary ${name}: still commits`, r.committed === true);
  }
  // Accepted stop, named in the record: a separate git dir that is itself called `<x>/.git`.
  const odd = path.join(d, "odd");
  fs.mkdirSync(odd);
  fs.mkdirSync(path.join(d, "store"));
  git(odd, "init", "-q", `--separate-git-dir=${path.join(d, "store", ".git")}`);
  write(odd);
  const r = await commitVault(odd, "vault-commit");
  check("(4) a separate git dir named <x>/.git stops, with the reason on the event",
    r.blockedReason === "untrusted-git" && eventsFor(odd, "untrusted-git-answer")[0]?.message.includes(".git folder of another folder"));
}

// (5) The committer newly stops: files stay, one event per episode, resumes once repaired.
{
  // (5a) a vault repo that sets core.worktree to an ancestor.
  const parent = repo(dir("parent"), "p.txt");
  const vault = repo(path.join(parent, "vault"), "a.md");
  listed = [parent];
  config(vault, "core.worktree", fwd(parent));
  const target = await resolveVaultGitTarget(vault);
  check("(5a) the parent repo is not returned as a push target", target.ok === false && target.reason === "untrusted-git");
  const started = await boot(vault);
  check("(5a) boot: a versioner is kept on the vault folder", started.length === 1 && fwd(started[0].commitRoot) === fwd(vault));
  write(vault, "kept.md");
  await started[0].commit();
  await started[0].commit();
  check("(5a) nothing committed in vault or parent", commits(vault) === 1 && commits(parent) === 1);
  check("(5a) the file is still on disk", fs.existsSync(path.join(vault, "kept.md")));
  check("(5a) one event across boot and two ticks", eventsFor(vault, "untrusted-git-answer").length === 1);
  for (const v of await boot(vault)) await v.stop();
  check("(5a) a restart does not start a second episode", eventsFor(vault, "untrusted-git-answer").length === 1);
  git(base, "config", "--file", path.join(gitDirOf(vault), "config"), "--unset", "core.worktree");
  write(vault);
  await started[0].commit();
  check("(5a) repaired: the next tick commits, with no restart", commits(vault) === 2 && commits(parent) === 1);
  check("(5a) repaired: the episode is cleared once", eventsFor(vault, "untrusted-git-answer-cleared").length === 1);
  // Planted while running: the same versioner refuses, as a second episode.
  config(vault, "core.worktree", fwd(parent));
  write(vault);
  await started[0].commit();
  check("(5a) planted while running: refused, new episode", commits(parent) === 1 && commits(vault) === 2 && eventsFor(vault, "untrusted-git-answer").length === 2);
  await started[0].stop();
  listed = [];
}
{
  // (5b) a broken .git under a listed shared root.
  const shared = repo(dir("shared"), "root.md");
  const vault = path.join(shared, "topic");
  fs.mkdirSync(path.join(vault, ".git"), { recursive: true });
  listed = [shared];
  const started = await boot(vault);
  write(vault, "kept.md");
  await started[0]?.commit();
  await started[0]?.commit();
  check("(5b) the shared root is not committed", commits(shared) === 1);
  check("(5b) one event", eventsFor(vault, "untrusted-git-answer").length === 1);
  fs.rmSync(path.join(vault, ".git"), { recursive: true });
  write(vault);
  await started[0]?.commit();
  check("(5b) repaired: commits to the shared root again", commits(shared) === 2);
  check("(5b) repaired: cleared", eventsFor(vault, "untrusted-git-answer-cleared").length === 1);
  for (const v of started) await v.stop();
  listed = [];
}
{
  // (5c) the bind bypass taken through: a code repo naming the listed shared root.
  const L = nested();
  listed = [L.shared];
  config(L.code, "core.worktree", fwd(L.shared));
  const vault = path.join(L.code, "notes");
  const started = await boot(vault);
  for (const v of started) { write(L.shared); await v.commit(); await v.stop(); }
  check("(5c) the shared root gets no commit of the code repo", commits(L.shared) === 1);
  listed = [];
}

{
  // (5d) An episode already open in the durable events (as after a daemon restart) is not filed again.
  const parent = repo(dir("parent"), "p.txt");
  const vault = repo(path.join(parent, "vault"), "a.md");
  config(vault, "core.worktree", fwd(parent));
  events.push({ reason: "untrusted-git-answer", vaultPath: vault });
  for (const v of await boot(vault)) await v.stop();
  check("(5d) boot seeds the open episode from the events", eventsFor(vault, "untrusted-git-answer").length === 1);
}
{
  // (5e) No .git of its own, under a .git git cannot read: no nested `git init`.
  const parent = repo(dir("broken parent"), "p.txt");
  fs.rmSync(path.join(gitDirOf(parent), "HEAD"));
  const vault = path.join(parent, "vault");
  fs.mkdirSync(vault);
  write(vault);
  const r = await commitVault(vault, "vault-commit");
  for (const v of await boot(vault)) await v.stop();
  check("(5e) under a damaged .git: refused, and no git init", r.blockedReason === "untrusted-git" && !fs.existsSync(gitDirOf(vault)));
}
{
  // (5f) A `.git` swapped for a pointer while a versioner runs: the shutdown flush checks it too.
  const d = dir("swap");
  const code = repo(path.join(d, "code"), "secret.txt");
  const vault = repo(path.join(d, "vault"), "a.md");
  const started = await boot(vault);
  fs.rmSync(gitDirOf(vault), { recursive: true, force: true });
  fs.writeFileSync(gitDirOf(vault), `gitdir: ${fwd(gitDirOf(code))}\n`);
  write(vault);
  const flushed = started[0].flushSync();
  await started[0].stop();
  check("(5f) shutdown flush refuses a borrowed git dir", flushed === false && commits(code) === 1);
}

// (6) Kept: core.bare or an unrelated core.worktree on the vault itself still commits INTO the vault.
for (const [name, plant] of [
  ["core.bare", (v) => config(v, "core.bare", "true")],
  ["unrelated core.worktree", (v) => config(v, "core.worktree", fwd(dir("unrelated")))],
]) {
  const vault = repo(dir("vault"), "a.md");
  plant(vault);
  write(vault);
  const r = await commitVault(vault, "vault-commit");
  check(`(6) ${name}: still commits into the vault`, r.committed === true && commits(vault) === 2);
}

// (7) git failing or timing out is "could not be checked": never a `git init`.
for (const [name, answer] of [["rejects", () => Promise.reject(new Error("boom"))], ["hangs", () => new Promise(() => {})]]) {
  const vault = dir("unchecked");
  write(vault);
  let inits = 0;
  const gitFactory = () => ({
    checkIsRepo: answer, revparse: answer, raw: answer, status: answer, add: answer, commit: answer,
    init: async () => { inits++; },
  });
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    const r = await commitVault(vault, "vault-commit", { deps: { gitFactory, timeoutMs: 200 } });
    const v = new VaultVersioner(vault, 3_600_000, undefined, { gitFactory, timeoutMs: 200 });
    await v.start();
    await v.commit();
    await v.stop();
    check(`(7) git ${name}: nothing committed`, r.committed === false);
  } finally { console.warn = orig; }
  check(`(7) git ${name}: no git init, in commitVault or in start()`, inits === 0 && !fs.existsSync(gitDirOf(vault)));
  check(`(7) git ${name}: the warning says it could not be checked`, warned.some((w) => w.includes("could not be checked")));
  check(`(7) git ${name}: transient, so no durable event`, events.every((e) => e.vaultPath !== vault));

  // The pre-init probe of the ENCLOSING folder failing must not init either.
  let probeInits = 0;
  const probeFactory = (p) => path.resolve(p) === vault
    ? { checkIsRepo: async () => false, init: async () => { probeInits++; } }
    : { revparse: answer };
  const r2 = await commitVault(vault, "vault-commit", { deps: { gitFactory: probeFactory, timeoutMs: 200 } });
  check(`(7) pre-init probe ${name}: no git init`, r2.committed === false && probeInits === 0);
}

// (8) Outward write: LOOM_HOME's own repo redirected must not be pushed.
{
  const sub = path.join(home, "sub");
  fs.mkdirSync(sub, { recursive: true });
  git(home, "init", "-q");
  fs.writeFileSync(path.join(home, "key.txt"), "secret\n");
  git(home, "add", "key.txt");
  git(home, "commit", "-qm", "init");
  const remote = dir("remote");
  git(remote, "init", "-q", "--bare");
  git(home, "remote", "add", "origin", fwd(remote));
  git(home, "config", "push.default", "current");
  git(home, "config", "core.worktree", fwd(dir("decoy")));
  const r = await new GitWriter(sub).push();
  check("(8) push through a redirected LOOM_HOME repo is refused", r.ok === false);
  check("(8) the remote received nothing", git(remote, "for-each-ref") === "");
}

// BASH is Git's: the `bash` of the daemon's PATH is WSL's launcher, which cannot follow a `C:/` path.
const { BASH } = await import("./_follow-bash.mjs");
// (9) Every command a refusal prints works, on a folder name with a space.
const shells = process.platform === "win32" ? ["cmd.exe", "pwsh", "powershell.exe", BASH] : ["/bin/sh", BASH];
const label = (shell) => (shell === BASH ? "bash" : shell);
for (const shell of shells) {
  if (spawnSync(shell, shell === "cmd.exe" ? ["/c", "echo 1"] : ["-c", "echo 1"]).status !== 0) { console.log(`SKIP  (9) ${label(shell)} not available`); continue; }
  const run = (cmd) => execFileSync(cmd, { shell, encoding: "utf8", cwd: base });
  for (const [name, plant] of Object.entries({ ...REDIRECTS, "core.bare": DENIALS["core.bare"] })) {
    const L = nested();
    plant(L);
    const isDenial = name === "core.bare";
    const refusal = isDenial ? await vaultOverOwnRepo(L) : await vaultInForeignRepo(L);
    const text = refusal.ok ? "" : refusal.error;
    let ran = false;
    try {
      if (name.startsWith("HEAD")) {
        run(/`(node [^`]+)`/.exec(text)[1]);
        ran = true;
      } else {
        const cmds = [...text.matchAll(/`(git [^`]+)`/g)].map((m) => m[1]);
        const line = run(cmds[0]).split(/\r?\n/).find((l) => (isDenial ? /core\.bare[ \t]+true$/ : /core\.worktree[ \t]/).test(l));
        const file = line.split("\t")[0].replace(/^file:/, "");
        run(cmds[isDenial ? 2 : 1].replace("<file>", path.isAbsolute(file) ? file : path.join(base, file)));
        ran = true;
      }
    } catch (e) { console.log(String(e.message).split("\n")[0], String(e.stderr ?? "").trim()); }
    const answer = git(L.code, "rev-parse", "--show-toplevel");
    check(`(9) ${label(shell)} ${name}: the printed remedy runs and git answers with the repo again`,
      ran && fs.realpathSync.native(answer).toLowerCase() === L.code.toLowerCase());
  }
}

setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
