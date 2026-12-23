// Card e96aebf2, review round — a `.git` that is padded, borrowed, unreadable or pointing nowhere must never
// move where the vault committer writes; a check that keeps failing must become visible; and nothing the
// committer does from a timer may take the daemon down. Real git, throwaway folders and remotes only.
// Run after build: node test/git-toplevel-hardening.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlh-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlh-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]) delete process.env[k];

const rejections = [];
process.on("unhandledRejection", (e) => rejections.push(String(e?.message ?? e).split("\n")[0]));

const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, resolveVaultGitTarget, VaultVersioner } = await import("../dist/vault/versioner.js");
const { verifiedToplevel } = await import("../dist/git/reader.js");
const { checkVaultRepoTripleContainment } = await import("../dist/projects/vault-path.js");
const { boundedSimpleGit } = await import("../dist/git/bounded.js");
const { GitWriter } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
/** One block's own throw is a failure of that block, never the end of the file. */
async function block(name, fn) {
  events.length = 0; listed = []; rejections.length = 0;
  try { await fn(); } catch (e) { check(`${name} threw: ${String(e.message).split("\n")[0]}`, false); }
}

const fwd = (p) => p.replace(/\\/g, "/");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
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
const commits = (d) => Number(git(base, `--git-dir=${gitDirOf(d)}`, "rev-list", "--count", "--all"));
const write = (d, name = `n${n++}.md`) => fs.writeFileSync(path.join(d, name), "note\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(50);
  return cond();
}

const events = [];
let listed = [];
setCodeRepoGuardProvider({ snapshot: () => [], sharedVaultRoots: () => listed, recordEvent: (d) => events.push(d) });
const alerts = (vault) => events.filter((e) => e.reason === "untrusted-git-answer" && (vault === undefined || e.vaultPath === vault));
const cleared = (vault) => events.filter((e) => e.reason === "untrusted-git-answer-cleared" && (vault === undefined || e.vaultPath === vault));
const fakeDb = (...vaults) => ({
  listAllProjects: () => vaults.map((vaultPath, i) => ({ id: `p${i}`, name: `p${i}`, vaultPath, archivedAt: null })),
  listRecentEventsByKinds: () => [...events].reverse().map((detail) => ({ detail })),
  appendEvent: () => {},
});
const boot = (...vaults) => startVaultVersioners(fakeDb(...vaults), { debounceMs: 3_600_000 });
const stopAll = async (list) => { for (const v of list) await v.stop(); };

const warnings = [];
const realWarn = console.warn;
console.warn = (...a) => { warnings.push(a.join(" ")); };

/** A git factory that is real git except while `broken()` is true, when every call fails as git would. */
const flakyGit = (broken, message = "fatal: detected dubious ownership in repository") => (p, ms, env) => {
  const g = boundedSimpleGit(p, ms, env);
  const via = (name) => (...a) => (broken(name) ? Promise.reject(new Error(message)) : g[name](...a));
  return Object.fromEntries(["checkIsRepo", "revparse", "raw", "status", "add", "commit", "init"].map((k) => [k, via(k)]));
};

/** A vault folder borrowing a code repo's git data through a plain pointer file (refused since the first round). */
function borrowing(d) {
  const code = repo(path.join(d, "code"), "secret.txt");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  write(vault);
  fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDirOf(code))}\n`);
  return { code, vault };
}

// (1) Nothing rejects out of the committer's timer, and a failed restart keeps the old watcher and alert.
await block("(1) folder removed while refused", async () => {
  for (const how of ["removed", "renamed"]) {
    const d = dir("gone");
    const { vault } = borrowing(d);
    const v = new VaultVersioner(vault, 200);
    await v.start();
    await v.whenReady();
    if (how === "removed") fs.rmSync(vault, { recursive: true, force: true });
    else fs.renameSync(vault, path.join(d, "moved"));
    const direct = await v.commit().then(() => null, (e) => String(e.message).split("\n")[0]);
    check(`(1) ${how}: a tick resolves instead of rejecting`, direct === null);
    check(`(1) ${how}: nothing is left unhandled`, rejections.length === 0);
    await v.stop();
  }
});
await block("(1) a tick that throws", async () => {
  const { vault } = borrowing(dir("throws"));
  let throwNow = false;
  const real = flakyGit(() => false);
  const gitFactory = (p, ms, env) => { if (throwNow) throw new Error("factory threw"); return real(p, ms, env); };
  const v = new VaultVersioner(vault, 100, undefined, { gitFactory });
  await v.start();
  await v.whenReady();
  throwNow = true;
  write(vault);
  check("(1) the failed tick is logged", await until(() => warnings.some((w) => w.includes("factory threw"))));
  check("(1) and nothing is left unhandled", rejections.length === 0);
  await v.stop();
});
await block("(1) the restart after a repair fails", async () => {
  const d = dir("restart");
  const { vault } = borrowing(d);
  let initFails = true;
  const v = new VaultVersioner(vault, 3_600_000, undefined, { gitFactory: flakyGit((k) => k === "init" && initFails, "init failed") });
  await v.start();
  await v.commit();
  check("(1) precondition: the episode is open", alerts(vault).length === 1);
  fs.rmSync(path.join(vault, ".git"));
  const rejected = await v.commit().then(() => null, (e) => e.message);
  check("(1) restart failed: the tick resolves", rejected === null);
  check("(1) restart failed: the vault is still watched", v.watchedEntryCount !== undefined);
  check("(1) restart failed: the alert is not cleared", cleared().length === 0);
  initFails = false;
  await v.commit();
  check("(1) next tick: restarted, committed, cleared", fs.existsSync(gitDirOf(vault)) && commits(vault) === 1 && cleared(vault).length === 1);
  await v.stop();
});

// (2) Every `.git` shape that reaches another repo's refs, or cannot be judged, is refused; nothing moves.
const SHAPES = {
  "padded pointer": (L) => fs.writeFileSync(path.join(L.vault, ".git"), `gitdir: ${L.cg}\n${"\n".repeat(5000)}`),
  "folder with commondir": (L) => L.store(path.join(L.vault, ".git")),
  "pointer to a hand-made git dir with commondir": (L) => L.pointer(L.store(path.join(L.d, "store"))),
  "the same with a back-pointer": (L) => {
    const s = L.store(path.join(L.d, "store2"));
    fs.writeFileSync(path.join(s, "gitdir"), `${fwd(path.join(L.vault, ".git"))}\n`);
    L.pointer(s);
  },
  "commondir that cannot be read": (L) => {
    const s = path.join(L.d, "store3");
    fs.mkdirSync(path.join(s, "commondir"), { recursive: true });
    fs.writeFileSync(path.join(s, "HEAD"), "ref: refs/heads/main\n");
    L.pointer(s);
  },
  "malformed pointer": (L) => fs.writeFileSync(path.join(L.vault, ".git"), "git dir is elsewhere\n"),
  "pointer to a folder that is no git dir": (L) => { const e = path.join(L.d, "empty"); fs.mkdirSync(e); L.pointer(e); },
};
for (const [name, plant] of Object.entries(SHAPES)) {
  await block(`(2) ${name}`, async () => {
    const d = dir("shape");
    const code = repo(path.join(d, "code"), "secret.txt");
    const vault = path.join(d, "vault");
    fs.mkdirSync(vault);
    write(vault);
    const L = {
      d, vault, cg: fwd(gitDirOf(code)),
      pointer: (g) => fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(g)}\n`),
      store: (g) => {
        fs.mkdirSync(g, { recursive: true });
        fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n");
        fs.writeFileSync(path.join(g, "commondir"), `${fwd(gitDirOf(code))}\n`);
        return g;
      },
    };
    plant(L);
    const r = await commitVault(vault, "vault-commit");
    check(`(2) ${name}: commit refused`, r.committed === false && r.blockedReason === "untrusted-git");
    check(`(2) ${name}: not a push target`, (await resolveVaultGitTarget(vault)).ok === false);
    const started = await boot(vault);
    write(vault);
    await started[0]?.commit();
    const flushed = started[0]?.flushSync();
    await stopAll(started);
    check(`(2) ${name}: no tick or shutdown flush commit, the code branch did not move`, flushed !== true && commits(code) === 1);
    check(`(2) ${name}: no git init in the empty target`, !fs.existsSync(path.join(d, "empty", "HEAD")));
  });
}
await block("(2) linked worktrees and git's own common dir", async () => {
  const d = dir("worktree");
  const main = repo(path.join(d, "main"));
  const lib = repo(path.join(d, "lib"), "l.txt");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(lib), "mod");
  const subWt = path.join(d, "submodule wt");
  git(path.join(main, "mod"), "worktree", "add", "-q", subWt, "-b", "w2");
  write(subWt);
  check("(2) control: a submodule's linked worktree still commits", (await commitVault(subWt, "vault-commit")).committed === true);
  const wt = path.join(d, "linked wt");
  git(main, "worktree", "add", "-q", wt, "-b", "w");
  write(wt);
  const elsewhere = repo(path.join(d, "elsewhere"));
  const lying = (p, ms, env) => {
    const g = boundedSimpleGit(p, ms, env);
    return {
      checkIsRepo: () => g.checkIsRepo(), init: () => g.init(), raw: (a) => g.raw(a), status: () => g.status(), add: (a) => g.add(a),
      revparse: (a) => (a.includes("--git-common-dir") ? Promise.resolve(`${gitDirOf(elsewhere)}\n`) : g.revparse(a)),
    };
  };
  const r = await commitVault(wt, "vault-commit", { deps: { gitFactory: lying } });
  check("(2) git naming another common dir than the disk refuses", r.blockedReason === "untrusted-git");
  check("(2) control: the same worktree commits with real git", (await commitVault(wt, "vault-commit")).committed === true);
});

// (3) The operational-home guard judges where a `.git` file leads.
await block("(3) pushing LOOM_HOME through a pointer", async () => {
  const d = dir("push");
  git(home, "init", "-q");
  fs.writeFileSync(path.join(home, "key.txt"), "secret\n");
  git(home, "add", "key.txt");
  git(home, "commit", "-qm", "init");
  const remote = path.join(d, "remote");
  fs.mkdirSync(remote);
  git(remote, "init", "-q", "--bare");
  git(home, "remote", "add", "origin", fwd(remote));
  git(home, "config", "push.default", "current");
  for (const [name, pad] of [["plain", ""], ["padded", "\n".repeat(5000)]]) {
    const x = dir("borrow home");
    fs.writeFileSync(path.join(x, ".git"), `gitdir: ${fwd(gitDirOf(home))}\n${pad}`);
    const r = await new GitWriter(x).push();
    check(`(3) ${name} pointer: push refused`, r.ok === false);
    check(`(3) ${name} pointer: the remote received nothing`, git(remote, "for-each-ref") === "");
  }
  fs.rmSync(gitDirOf(home), { recursive: true, force: true });
});

// (4) A check that keeps failing becomes visible; the shutdown flush still commits.
await block("(4) five unchecked answers in a row", async () => {
  const vault = repo(path.join(dir("unchecked"), "vault"), "a.md");
  let broken = true;
  const deps = { gitFactory: flakyGit(() => broken) };
  for (let i = 0; i < 4; i++) await commitVault(vault, "vault-commit", { deps });
  check("(4) four answers: no event yet", alerts().length === 0);
  await commitVault(vault, "vault-commit", { deps });
  await commitVault(vault, "vault-commit", { deps });
  check("(4) the fifth files one event, once", alerts(vault).length === 1);
  check("(4) the event carries git's own error", alerts(vault)[0]?.message.includes("dubious ownership"));
  broken = false;
  write(vault);
  await commitVault(vault, "vault-commit", { deps });
  check("(4) one good answer clears it", cleared(vault).length === 1);
  broken = true;
  for (let i = 0; i < 4; i++) await commitVault(vault, "vault-commit", { deps });
  check("(4) and the count starts again", alerts(vault).length === 1);
});
await block("(4) ten minutes", async () => {
  const vault = repo(path.join(dir("slow"), "vault"), "a.md");
  const deps = { gitFactory: flakyGit(() => true) };
  const realNow = Date.now;
  try {
    await commitVault(vault, "vault-commit", { deps });
    check("(4) first answer: no event", alerts().length === 0);
    Date.now = () => realNow() + 11 * 60_000;
    await commitVault(vault, "vault-commit", { deps });
    check("(4) an answer ten minutes later files it", alerts(vault).length === 1);
  } finally { Date.now = realNow; }
});
await block("(4) shutdown flush and retry without a file change", async () => {
  const vault = repo(path.join(dir("flush"), "vault"), "a.md");
  let broken = true;
  const v = new VaultVersioner(vault, 3_600_000, undefined, { gitFactory: flakyGit(() => broken) });
  await v.start();
  write(vault);
  const flushed = v.flushSync();
  check("(4) an unchecked vault still gets its shutdown commit", flushed === true && commits(vault) === 2);
  await v.stop();
  const w = new VaultVersioner(vault, 40, undefined, { gitFactory: flakyGit(() => broken) });
  await w.start();
  write(vault);
  check("(4) retries file the event by themselves", await until(() => alerts(vault).length === 1));
  broken = false;
  check("(4) and resume by themselves once git answers", await until(() => cleared(vault).length === 1 && commits(vault) === 3));
  await w.stop();
});

// (5) Only "not there" means there is no `.git`.
await block("(5) one failed lstat", async () => {
  const shared = repo(dir("shared"), "root.md");
  listed = [shared];
  const vault = path.join(shared, "topic");
  fs.mkdirSync(vault);
  write(vault);
  const realLstat = fs.lstatSync;
  const failing = (target) => (p, ...a) => {
    if (path.resolve(String(p)) === target) throw Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO" });
    return realLstat(p, ...a);
  };
  try {
    fs.lstatSync = failing(gitDirOf(shared));
    const answer = await verifiedToplevel(vault);
    check("(5) the answer is unchecked, not redirected", answer.kind === "unchecked");
    const r = await commitVault(vault, "vault-commit");
    check("(5) refused, with no alert from one failed read", r.committed === false && alerts().length === 0);
    const parent = dir("broken parent");
    fs.mkdirSync(path.join(parent, ".git"));
    const child = path.join(parent, "v");
    fs.mkdirSync(child);
    write(child);
    fs.lstatSync = failing(path.join(parent, ".git"));
    await commitVault(child, "vault-commit");
    check("(5) an unreadable .git above never leads to git init", !fs.existsSync(gitDirOf(child)));
  } finally { fs.lstatSync = realLstat; }
});

// (6) The walk stops at a file system boundary, as git's does (POSIX only; `st_dev` is stubbed).
if (process.platform !== "win32") {
  await block("(6) mount boundary", async () => {
    const parent = repo(dir("outer"), "p.txt");
    const vault = path.join(parent, "mounted");
    fs.mkdirSync(vault);
    const realStat = fs.statSync;
    fs.statSync = (p, ...a) => {
      const s = realStat(p, ...a);
      if (s && path.resolve(String(p)).startsWith(vault)) s.dev = s.dev + 1;
      return s;
    };
    try {
      const { findDotGitRoot } = await import("../dist/git/toplevel.js");
      check("(6) the .git above the mount is not this folder's", findDotGitRoot(vault).kind === "none");
      process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
      check("(6) GIT_DISCOVERY_ACROSS_FILESYSTEM walks on", findDotGitRoot(vault).kind === "found");
    } finally { fs.statSync = realStat; delete process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM; }
  });
}

// (7) Siblings refused under one damaged root end up as one watcher of it.
await block("(7) one watcher per root after a repair", async () => {
  const shared = repo(path.join(dir("sh"), "shared"), "root.md");
  listed = [shared];
  const vaults = [1, 2, 3].map((i) => { const p = path.join(shared, `t${i}`); fs.mkdirSync(p); write(p); return p; });
  const head = path.join(gitDirOf(shared), "HEAD");
  const good = fs.readFileSync(head);
  fs.writeFileSync(head, "junk\n");
  const started = await boot(...vaults);
  check("(7) precondition: one blocked versioner per vault", started.length === 3 && alerts().length === 3);
  fs.writeFileSync(head, good);
  await Promise.all(started.map((v) => v.commit()));
  check("(7) exactly one still watches", started.filter((v) => v.watchedEntryCount !== undefined).length === 1);
  check("(7) every vault's alert is cleared", vaults.every((p) => cleared(p).length === 1));
  const before = commits(shared);
  write(shared);
  const flushed = started.map((v) => v.flushSync()).filter(Boolean).length;
  check("(7) one shutdown commit", flushed === 1 && commits(shared) === before + 1);
  await stopAll(started);
});

// (8, 9) One episode per vault across spellings and its shared root; the text follows the reason.
await block("(8) spellings and the shared root", async () => {
  const shared = repo(path.join(dir("sh"), "shared"), "root.md");
  listed = [shared];
  const vault = path.join(shared, "topic");
  fs.mkdirSync(vault);
  write(vault);
  const head = path.join(gitDirOf(shared), "HEAD");
  const good = fs.readFileSync(head);
  const started = await boot(vault);
  fs.writeFileSync(head, "junk\n");
  await started[0].commit();
  await commitVault(`${vault}${path.sep}`, "ui");
  check("(8) one episode, filed under the project's vaultPath", alerts().length === 1 && alerts(vault).length === 1);
  fs.writeFileSync(head, good);
  await commitVault(shared, "ui");
  check("(8) a good answer for the shared root clears it, under the filed spelling", cleared(vault).length === 1 && cleared().length === 1);
  await stopAll(started);
});
await block("(9) the reason changes", async () => {
  const d = dir("reason");
  const parent = repo(path.join(d, "parent"), "p.txt");
  const vault = repo(path.join(parent, "vault"), "a.md");
  git(vault, "config", "core.worktree", fwd(parent));
  await commitVault(vault, "vault-commit");
  git(base, "config", "--file", path.join(gitDirOf(vault), "config"), "--unset", "core.worktree");
  const other = repo(path.join(d, "other"));
  fs.renameSync(gitDirOf(vault), path.join(vault, "old"));
  fs.writeFileSync(gitDirOf(vault), `gitdir: ${fwd(gitDirOf(other))}\n`);
  await commitVault(vault, "vault-commit");
  await commitVault(vault, "vault-commit");
  check("(9) a second event, with the new reason", alerts(vault).length === 2 && alerts(vault)[1].message.includes(".git folder of another folder"));
});

// (10) Remedy texts: git's own error where the setting search cannot help.
await block("(10) texts", async () => {
  const d = dir("text");
  const shared = repo(path.join(d, "shared"), "root.md");
  const code = repo(path.join(shared, "code"), "src.txt");
  const overOwn = () => checkVaultRepoTripleContainment({ repoPath: code, vaultPath: shared, repos: [] }, {});
  const config = path.join(gitDirOf(code), "config");
  const good = fs.readFileSync(config);
  fs.appendFileSync(config, "[[[\n");
  const syntax = await overOwn();
  check("(10) syntax error: git's own words, no setting search", !syntax.ok && syntax.error.includes("bad config") && !syntax.error.includes("--get-regexp"));
  fs.writeFileSync(config, good);
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try {
    const dubious = await overOwn();
    check("(10) dubious ownership: git's own words, no setting search", !dubious.ok && dubious.error.includes("dubious ownership") && !dubious.error.includes("--get-regexp"));
  } finally { delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; }
  const realLstat = fs.lstatSync;
  fs.lstatSync = (p, ...a) => {
    if (path.resolve(String(p)) === path.join(gitDirOf(code), "commondir")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return realLstat(p, ...a);
  };
  try {
    const { redirectRemedy } = await import("../dist/git/toplevel.js");
    const text = redirectRemedy(code);
    check("(10) unreadable: says cannot be read, never move it aside", text.includes("cannot be read") && !text.includes("move it aside"));
  } finally { fs.lstatSync = realLstat; }
});

// (11) A `.git` pointing nowhere (an unplugged drive) is refused, watched, reported and resumes.
await block("(11) pointer to nowhere", async () => {
  const d = dir("unplugged");
  const vault = path.join(d, "vault");
  const store = path.join(d, "drive", "store.git");
  fs.mkdirSync(vault);
  fs.mkdirSync(path.dirname(store));
  git(vault, "init", "-q", `--separate-git-dir=${store}`);
  write(vault);
  await commitVault(vault, "first");
  fs.renameSync(path.join(d, "drive"), path.join(d, "unplugged drive"));
  const started = await startVaultVersioners(fakeDb(vault), { debounceMs: 40 });
  check("(11) started, watching, not committing", started.length === 1 && started[0].watchedEntryCount !== undefined);
  write(vault);
  check("(11) reported after a while", await until(() => alerts(vault).length === 1));
  fs.renameSync(path.join(d, "unplugged drive"), path.join(d, "drive"));
  check("(11) resumes by itself", await until(() => cleared(vault).length === 1 && Number(git(vault, "rev-list", "--count", "HEAD")) === 2));
  await stopAll(started);
});

// (12) Each of these stayed green when broken.
await block("(12) git names no work tree", async () => {
  const vault = repo(path.join(dir("noroot"), "vault"), "a.md");
  write(vault);
  const gitFactory = () => ({ checkIsRepo: async () => true, revparse: async () => "", init: async () => {} });
  const r = await commitVault(vault, "vault-commit", { deps: { gitFactory, timeoutMs: 2000 } });
  check("(12) refused as unchecked", r.committed === false && r.blockedReason === "untrusted-git");
});
await block("(12) start()'s own probe failing", async () => {
  const vault = dir("probe");
  let calls = 0;
  let inits = 0;
  const gitFactory = () => ({
    checkIsRepo: async () => { if (++calls === 1) return false; throw new Error("boom"); },
    revparse: async () => "", raw: async () => "", init: async () => { inits++; },
  });
  const v = new VaultVersioner(vault, 3_600_000, undefined, { gitFactory, timeoutMs: 2000 });
  await v.start();
  await v.stop();
  check("(12) a failed probe is not \"no repository\": no git init", calls === 2 && inits === 0);
});
await block("(12) GIT_DIR in the daemon's env", async () => {
  const mine = repo(path.join(dir("env"), "mine"));
  const other = repo(path.join(dir("env"), "other"));
  // From a subfolder: with GIT_DIR set git would take the folder it runs in for the work tree.
  const below = path.join(mine, "below");
  fs.mkdirSync(below);
  process.env.GIT_DIR = gitDirOf(other);
  try {
    check("(12) verifiedToplevel is not steered by it", (await verifiedToplevel(below)).kind === "repo");
  } finally { delete process.env.GIT_DIR; }
});

console.warn = realWarn;
setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
