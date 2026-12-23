// Card e96aebf2, second review — the right SHAPE of `.git` is not enough: the vault committer must not write
// into git data that belongs to a registered repo, nor through a link into anybody else's, and a versioner
// that recovers must be judged like a booting one. Real git, throwaway folders and remotes only.
// Run after build: node test/git-toplevel-ownership.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlo-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlo-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_TEST_ASSUME_DIFFERENT_OWNER"]) delete process.env[k];

const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, resolveVaultGitTarget, VaultVersioner } = await import("../dist/vault/versioner.js");
const { GitWriter } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
async function block(name, fn) {
  events.length = 0; listed = []; registered = [];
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
const commitsIn = (gitDir) => Number(git(base, `--git-dir=${gitDir}`, "rev-list", "--count", "--all"));
const commits = (d) => commitsIn(path.join(d, ".git"));
const write = (d, name = `n${n++}.md`) => fs.writeFileSync(path.join(d, name), "note\n");
const link = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

const events = [];
let listed = [];
let registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered, sharedVaultRoots: () => listed, recordEvent: (d) => events.push(d) });
const project = (id, repoPath, extra = {}) => ({ id, repoPath, repos: [], vaultOnly: false, vaultPath: "", ...extra });
const fakeDb = (...vaults) => ({
  listAllProjects: () => vaults.map((vaultPath, i) => ({ id: `p${i}`, name: `p${i}`, vaultPath, archivedAt: null })),
  listRecentEventsByKinds: () => [...events].reverse().map((detail) => ({ detail })),
  appendEvent: () => {},
});
const boot = (...vaults) => startVaultVersioners(fakeDb(...vaults), { debounceMs: 3_600_000 });
const stopAll = async (list) => { for (const v of list) await v.stop(); };
const watching = (list) => list.filter((v) => v.watchedEntryCount !== undefined).length;
/** A refusal the owner can see: a code-repo collision (no `reason`) or an untrusted git answer. */
const reported = () => events.some((e) => e.reason === undefined || e.reason === "untrusted-git-answer");

const realWarn = console.warn;
console.warn = () => {};

/** Each way of getting a vault's commit into data that is not the vault's. `gitDir` is where it would land. */
const BORROWED = {
  "a: refs, objects and info linked from a real .git folder": (d, vault) => {
    const code = repo(path.join(d, "code"), "secret.txt");
    const own = path.join(vault, ".git");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "HEAD"), "ref: refs/heads/main\n");
    for (const part of ["refs", "objects", "info"]) link(path.join(code, ".git", part), path.join(own, part));
    return { registered: code, gitDir: path.join(code, ".git") };
  },
  "b: a pointer at a registered repo's submodule data": (d, vault) => {
    const code = repo(path.join(d, "code"), "secret.txt");
    const lib = repo(path.join(d, "lib"), "l.txt");
    git(code, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(lib), "m");
    const gitDir = path.join(code, ".git", "modules", "m");
    fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDir)}\n`);
    return { registered: code, gitDir };
  },
  "c: a pointer at the bare repo behind a registered worktree": (d, vault) => {
    const gitDir = path.join(d, "x.git");
    git(d, "clone", "-q", "--bare", fwd(repo(path.join(d, "src"), "secret.txt")), "x.git");
    const wt = path.join(d, "registered wt");
    git(gitDir, "worktree", "add", "-q", wt, "-b", "w");
    fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDir)}\n`);
    return { registered: wt, gitDir };
  },
  "c2: the same, and git accepts it as a work tree": (d, vault) => {
    const made = BORROWED["c: a pointer at the bare repo behind a registered worktree"](d, vault);
    git(base, `--git-dir=${made.gitDir}`, "config", "core.bare", "false");
    return made;
  },
  "d: a pointer at a registered folder's separate git dir": (d, vault) => {
    const code = path.join(d, "code");
    const gitDir = path.join(d, "store");
    fs.mkdirSync(code);
    git(code, "init", "-q", `--separate-git-dir=${gitDir}`);
    write(code, "secret.txt");
    git(code, "add", ".");
    git(code, "commit", "-qm", "init");
    fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDir)}\n`);
    return { registered: code, gitDir };
  },
};
for (const [name, plant] of Object.entries(BORROWED)) {
  await block(name, async () => {
    const d = dir("borrow");
    const vault = path.join(d, "vault");
    fs.mkdirSync(vault);
    write(vault);
    const made = plant(d, vault);
    const before = commitsIn(made.gitDir);
    // A versioner that was already running when the repo was registered: its shutdown flush.
    const running = new VaultVersioner(vault, 3_600_000);
    await running.start();
    registered = [project("c", made.registered)];
    write(vault);
    const flushed = running.flushSync();
    await running.stop();
    check(`${name}: shutdown flush commits nothing`, flushed === false && commitsIn(made.gitDir) === before);
    const r = await commitVault(vault, "vault-commit");
    check(`${name}: commit refused`, r.committed === false && commitsIn(made.gitDir) === before);
    check(`${name}: the owner is told`, reported());
    check(`${name}: not a push target`, (await resolveVaultGitTarget(vault)).ok === false);
    const started = await boot(vault);
    write(vault);
    await started[0]?.commit();
    started[0]?.flushSync();
    await stopAll(started);
    check(`${name}: nothing from boot, tick or flush`, commitsIn(made.gitDir) === before);
  });
}

// What a commit writes must stay inside its own git data, registered or not.
const LINKED = {
  "refs": (g) => ["refs"],
  "refs/heads": (g) => ["refs", "heads"],
  "a folder of the branch name": (g) => ["refs", "heads", "topic"],
  "logs": (g) => ["logs"],
};
for (const [name, partsOf] of Object.entries(LINKED)) {
  await block(`linked ${name}`, async () => {
    const d = dir("linked");
    const other = repo(path.join(d, "other"), "secret.txt");
    const vault = repo(path.join(d, "vault"), "a.md");
    git(vault, "checkout", "-q", "-b", "topic/x");
    const g = path.join(vault, ".git");
    const at = path.join(g, ...partsOf(g));
    const target = path.join(other, ".git", "linked-in", name.replace(/\W/g, ""));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(at, target);
    link(target, at);
    write(vault);
    const r = await commitVault(vault, "vault-commit");
    check(`linked ${name}: refused and reported`, r.committed === false && r.blockedReason === "untrusted-git" && reported());
  });
}
await block("linked objects", async () => {
  const d = dir("objects");
  const vault = repo(path.join(d, "vault"), "a.md");
  const g = path.join(vault, ".git");
  const moved = path.join(d, "bigger drive", "objects");
  fs.mkdirSync(path.dirname(moved));
  fs.renameSync(path.join(g, "objects"), moved);
  link(moved, path.join(g, "objects"));
  write(vault);
  check("objects moved to another folder: still commits", (await commitVault(vault, "vault-commit")).committed === true);
  const other = repo(path.join(d, "other"), "secret.txt");
  fs.unlinkSync(path.join(g, "objects"));
  link(path.join(other, ".git", "objects"), path.join(g, "objects"));
  write(vault);
  check("objects linked into another git dir: refused", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
});
await block("a written part that cannot be read", async () => {
  const vault = repo(path.join(dir("unreadable"), "vault"), "a.md");
  write(vault);
  const realLstat = fs.lstatSync;
  const target = path.join(vault, ".git", "refs", "heads");
  fs.lstatSync = (p, ...a) => {
    if (path.resolve(String(p)) === target) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return realLstat(p, ...a);
  };
  try {
    const r = await commitVault(vault, "vault-commit");
    check("unreadable refs: refused", r.committed === false && r.blockedReason === "untrusted-git");
  } finally { fs.lstatSync = realLstat; }
});
await block("git says no behind a pointer", async () => {
  const d = dir("bare");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  git(vault, "init", "-q", `--separate-git-dir=${path.join(d, "store")}`);
  write(vault);
  check("own separate git dir: commits", (await commitVault(vault, "vault-commit")).committed === true);
  git(base, `--git-dir=${path.join(d, "store")}`, "config", "core.bare", "true");
  write(vault);
  check("the same with core.bare alone: still commits", (await commitVault(vault, "vault-commit")).committed === true);
  git(base, "config", "--file", path.join(d, "store", "config"), "core.worktree", fwd(dir("elsewhere")));
  write(vault);
  check("core.bare plus core.worktree behind a pointer: refused", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
});

// A ref can name another ref: the one finally written must stay inside too, whatever its namespace.
await block("HEAD through a chain of refs", async () => {
  const d = dir("chain");
  const other = repo(path.join(d, "other"), "secret.txt");
  const vault = repo(path.join(d, "vault"), "a.md");
  const g = path.join(vault, ".git");
  fs.writeFileSync(path.join(g, "refs", "heads", "main"), "ref: refs/x/main\n");
  link(path.join(other, ".git", "refs", "heads"), path.join(g, "refs", "x"));
  write(vault);
  const before = commits(other);
  const r = await commitVault(vault, "vault-commit");
  check("ref chain into a linked folder: refused, the other repo untouched", r.blockedReason === "untrusted-git" && commits(other) === before);
  fs.unlinkSync(path.join(g, "refs", "x"));
  fs.mkdirSync(path.join(g, "refs", "x"));
  fs.writeFileSync(path.join(g, "refs", "x", "main"), "ref: refs/heads/main\n");
  check("a loop of refs: could not be checked", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
});
await block("reftable and a linked index", async () => {
  const d = dir("reftable");
  const other = repo(path.join(d, "other"), "secret.txt");
  const vault = repo(path.join(d, "vault"), "a.md");
  const g = path.join(vault, ".git");
  fs.mkdirSync(path.join(other, ".git", "rt"));
  link(path.join(other, ".git", "rt"), path.join(g, "reftable"));
  write(vault);
  check("linked reftable: refused", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
  fs.unlinkSync(path.join(g, "reftable"));
  try {
    fs.rmSync(path.join(g, "index"));
    fs.symlinkSync(path.join(other, ".git", "index"), path.join(g, "index"), "file");
  } catch (e) {
    console.log(`SKIP  linked index: no file link here (${e.code})`);
    return;
  }
  check("linked index: refused", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
});
await block("submodule data from another folder, at the shutdown flush", async () => {
  const d = dir("subswap");
  const code = repo(path.join(d, "code"), "secret.txt");
  git(code, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(repo(path.join(d, "lib"), "l.txt")), "m");
  const gitDir = path.join(code, ".git", "modules", "m");
  const vault = repo(path.join(d, "vault"), "a.md");
  registered = [project("c", code)];
  const running = new VaultVersioner(vault, 3_600_000);
  await running.start();
  fs.rmSync(path.join(vault, ".git"), { recursive: true, force: true });
  fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(gitDir)}\n`);
  write(vault);
  const before = commitsIn(gitDir);
  check("a pointer swapped in while running: the flush refuses", running.flushSync() === false && commitsIn(gitDir) === before);
  await running.stop();
  const sub = path.join(code, "m");
  write(sub);
  check("control: the submodule itself, as the vault of a registered repo's submodule, commits", (await commitVault(sub, "vault-commit")).committed === true);
});
await block("push of LOOM_HOME through linked objects only", async () => {
  const d = dir("push2");
  git(home, "init", "-q");
  const other = repo(path.join(d, "other"));
  const x = path.join(d, "x");
  fs.mkdirSync(path.join(x, ".git"), { recursive: true });
  fs.writeFileSync(path.join(x, ".git", "HEAD"), "ref: refs/heads/main\n");
  link(path.join(other, ".git", "refs"), path.join(x, ".git", "refs"));
  link(path.join(home, ".git", "objects"), path.join(x, ".git", "objects"));
  const r = await new GitWriter(x).push();
  check("any link into LOOM_HOME's git data refuses, not only the first one", r.ok === false && r.error.includes("operational home"));
  fs.rmSync(x, { recursive: true, force: true });
  fs.rmSync(path.join(home, ".git"), { recursive: true, force: true });
});
await block("own logs folder moved", async () => {
  const d = dir("logs");
  const vault = repo(path.join(d, "vault"), "a.md");
  fs.renameSync(path.join(vault, ".git", "logs"), path.join(d, "moved logs"));
  link(path.join(d, "moved logs"), path.join(vault, ".git", "logs"));
  write(vault);
  check("own logs folder behind a link: refused (accepted, named in the record)", (await commitVault(vault, "vault-commit")).blockedReason === "untrusted-git");
});

// Controls: these go on committing, with an unrelated code repo registered.
await block("controls", async () => {
  const unrelated = repo(path.join(dir("code"), "code"));
  registered = [project("c", unrelated)];
  const d = dir("controls");
  const commitsNow = async (name, vault) => {
    write(vault);
    const r = await commitVault(vault, "vault-commit");
    check(`control ${name}: commits`, r.committed === true);
  };
  await commitsNow("plain vault", repo(path.join(d, "plain"), "a.md"));
  const main = repo(path.join(d, "main"));
  git(main, "worktree", "add", "-q", path.join(d, "own wt"), "-b", "w");
  await commitsNow("own linked worktree", path.join(d, "own wt"));
  const lib = repo(path.join(d, "lib"), "l.txt");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(lib), "mod");
  await commitsNow("submodule vault", path.join(main, "mod"));
  const sep = path.join(d, "separate");
  fs.mkdirSync(sep);
  git(sep, "init", "-q", `--separate-git-dir=${path.join(d, "sep store")}`);
  await commitsNow("own separate git dir", sep);
  const bare = repo(path.join(d, "bare vault"), "a.md");
  git(bare, "config", "core.bare", "true");
  await commitsNow("core.bare", bare);
  const shared = repo(path.join(d, "shared"), "root.md");
  const topic = path.join(shared, "topic");
  fs.mkdirSync(topic);
  write(topic);
  listed = [shared];
  registered = [project("s", shared)];
  const started = await boot(topic);
  write(topic);
  const before = commits(shared);
  check("control vault inside a listed, registered shared root: one watcher, commits the root",
    watching(started) === 1 && started[0].flushSync() === true && commits(shared) === before + 1);
  await stopAll(started);
  const vo = repo(path.join(d, "vault only"), "a.md");
  registered = [project("v", vo, { vaultOnly: true, vaultPath: vo })];
  await commitsNow("vault-only project on its own repo", vo);
});

// The operational-home guard judges the same links.
await block("push of LOOM_HOME through linked refs", async () => {
  const d = dir("push");
  git(home, "init", "-q");
  fs.writeFileSync(path.join(home, "key.txt"), "secret\n");
  git(home, "add", "key.txt");
  git(home, "commit", "-qm", "init");
  const remote = path.join(d, "remote");
  fs.mkdirSync(remote);
  git(remote, "init", "-q", "--bare");
  const x = path.join(d, "x");
  fs.mkdirSync(path.join(x, ".git"), { recursive: true });
  fs.writeFileSync(path.join(x, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(x, ".git", "config"), `[remote "origin"]\n\turl = ${fwd(remote)}\n[push]\n\tdefault = current\n`);
  for (const part of ["refs", "objects"]) link(path.join(home, ".git", part), path.join(x, ".git", part));
  const r = await new GitWriter(x).push();
  check("linked LOOM_HOME refs: push refused, remote empty", r.ok === false && git(remote, "for-each-ref") === "");
  fs.rmSync(x, { recursive: true, force: true });
  fs.rmSync(path.join(home, ".git"), { recursive: true, force: true });
});

// A recovery is judged like a boot: one unchecked answer at boot must not end in a wider watcher.
const dubious = async (fn) => {
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try { return await fn(); } finally { delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; }
};
const RECOVERIES = {
  "a subfolder of an unlisted repo": { plant: (root) => {}, want: 0 },
  "a vault Obsidian Git manages": { plant: (root) => fs.mkdirSync(path.join(root, ".obsidian", "plugins", "obsidian-git"), { recursive: true }), want: 0 },
  "a folder inside a registered code repo": { plant: (root) => { registered = [project("c", root)]; }, want: 0 },
  "control: a subfolder of a listed shared root": { plant: (root) => { listed = [root]; }, want: 1 },
};
for (const [name, { plant, want }] of Object.entries(RECOVERIES)) {
  await block(name, async () => {
    const root = repo(path.join(dir("rec"), "root"), "root.md");
    const vault = path.join(root, "topic");
    fs.mkdirSync(vault);
    write(vault);
    plant(root);
    const started = await dubious(() => boot(vault));
    check(`${name}: precondition, one blocked versioner on the vault folder`, watching(started) === 1 && fwd(started[0].commitRoot) === fwd(vault));
    const before = commits(root);
    write(vault);
    await started[0].commit();
    check(`${name}: after recovery ${want} watched`, watching(started) === want);
    check(`${name}: after recovery the root ${want ? "is" : "is not"} committed`, commits(root) === before + want);
    write(vault);
    started[0].flushSync();
    check(`${name}: the shutdown flush agrees`, want ? commits(root) === before + 2 : commits(root) === before);
    await stopAll(started);
  });
}

console.warn = realWarn;
setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
