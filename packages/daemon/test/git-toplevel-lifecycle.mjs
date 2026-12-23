// Card e96aebf2 — the committer's own lifecycle around a refusal (timers, stop, one watcher per root) and the
// smaller rules of the `.git` judgement, one block per rule. Real git, throwaway folders + LOOM_HOME.
// Run after build: node test/git-toplevel-lifecycle.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tll-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tll-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, VaultVersioner, OPERATIONAL_HOME_GIT_WRITE_ERROR } = await import("../dist/vault/versioner.js");
const { readDotGit, findDotGitRoot } = await import("../dist/git/toplevel.js");
const { verifiedToplevel } = await import("../dist/git/reader.js");
const { checkVaultRepoTripleContainment } = await import("../dist/projects/vault-path.js");
const { GitWriter } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const fwd = (p) => p.replace(/\\/g, "/");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
const dir = (tag) => { const d = path.join(base, `${tag} ${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
function repo(d, ...initArgs) {
  fs.mkdirSync(d, { recursive: true });
  git(d, "init", "-q", ...initArgs);
  fs.writeFileSync(path.join(d, "f.txt"), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const gitDirOf = (d) => path.join(d, ".git");
const commits = (d) => Number(git(base, `--git-dir=${gitDirOf(d)}`, "rev-list", "--count", "HEAD"));
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true;
  return false;
};
/** A vault refused as "could not be checked": its `.git` file leads nowhere. `repair` removes it. */
function toNowhere(vault) {
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(gitDirOf(vault), "gitdir: /nowhere/at/all\n");
  return () => fs.rmSync(gitDirOf(vault));
}

const events = [];
let listed = [];
setCodeRepoGuardProvider({ snapshot: () => [], sharedVaultRoots: () => listed, recordEvent: (d) => events.push(d) });
const alerts = (vault) => events.filter((e) => e.vaultPath === vault && e.reason === "untrusted-git-answer");
const started = [];
const versioner = async (vault, debounceMs = 3_600_000, deps) => {
  const v = new VaultVersioner(vault, debounceMs, undefined, deps);
  started.push(v);
  await v.start();
  return v;
};

await block("a tick that rejects", async () => {
  const vault = path.join(dir("file"), "vault");
  toNowhere(vault);
  const warned = [];
  const realWarn = console.warn;
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    const v = await versioner(vault, 50);
    fs.rmSync(vault, { recursive: true, force: true });
    fs.writeFileSync(vault, "now a file\n");
    check("a folder replaced by a file: the tick's rejection is logged", await until(() => warned.some((w) => w.includes("auto-commit tick failed"))));
    await sleep(0);
    check("a folder replaced by a file: nothing is left unhandled", unhandled === 0);
    await v.stop();
  } finally {
    console.warn = realWarn;
    process.off("unhandledRejection", onUnhandled);
  }
});

await block("the retry timer", async () => {
  const vault = repo(path.join(dir("timer"), "vault"));
  const unstarted = new VaultVersioner(vault, 3_600_000);
  unstarted.armRetry();
  check("no watcher: no retry", unstarted.timer === undefined);
  const v = await versioner(vault);
  v.schedule();
  const pending = v.timer;
  v.armRetry();
  check("a pending debounce is left in place", pending !== undefined && v.timer === pending);
  clearTimeout(v.timer);
  v.timer = undefined;
  v.stopped = true;
  v.armRetry();
  check("a stopping versioner arms no retry", v.timer === undefined);
  await v.stop();
});

await block("a refusal found by a tick retries", async () => {
  const d = dir("tick");
  const code = repo(path.join(d, "code"));
  const vault = repo(path.join(d, "vault"));
  const v = await versioner(vault);
  write(vault);
  await v.commit();
  check("premise: a healthy tick commits and arms nothing", commits(vault) === 2 && v.timer === undefined);
  fs.writeFileSync(path.join(gitDirOf(vault), "commondir"), `${fwd(gitDirOf(code))}\n`);
  write(vault);
  await v.commit();
  check("a tick that is refused arms the retry", v.timer !== undefined);
  await v.stop();
});

await block("a tick that could not be checked retries", async () => {
  const vault = repo(path.join(dir("owner"), "vault"));
  const v = await versioner(vault);
  write(vault);
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try { await v.commit(); } finally { delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; }
  check("a tick git could not answer arms the retry", commits(vault) === 1 && v.timer !== undefined);
  await v.stop();
});

await block("stop() during start()", async () => {
  const v = new VaultVersioner(repo(path.join(dir("stop"), "vault")), 3_600_000);
  const starting = v.start();
  await v.stop();
  await starting;
  check("no watcher comes up after stop()", v.watchedEntryCount === undefined);
  await v.stop();
});

await block("stop() during a recovery", async () => {
  const vault = path.join(dir("stoprec"), "vault");
  const repair = toNowhere(vault);
  const v = await versioner(vault);
  repair();
  // stop()'s close is held open until the recovery has finished, so the old watcher is still in place for it.
  const watcher = v.watcher;
  const close = watcher.close.bind(watcher);
  let release;
  const held = new Promise((r) => { release = r; });
  let closes = 0;
  watcher.close = async () => { if (++closes === 1) await held; await close(); };
  const recovering = v.commit();
  const stopping = v.stop();
  await recovering;
  release();
  await stopping;
  check("a recovery overtaken by stop() creates no repository", !fs.existsSync(path.join(vault, ".git")));
});

/** A shared notes root with vault subfolders, each refused until its own repair. */
function siblings() {
  const shared = repo(path.join(dir("sib"), "shared"));
  listed = [shared];
  const make = (name) => {
    const vault = path.join(shared, name);
    return { vault, repair: toNowhere(vault) };
  };
  return { shared, make };
}

await block("start() claims its root", async () => {
  const { shared, make } = siblings();
  const b = make("b");
  const owner = await versioner(shared);
  const v = await versioner(b.vault);
  b.repair();
  await v.commit();
  check("a sibling repaired under a watched root gets no second watcher", v.watchedEntryCount === undefined && owner.watchedEntryCount !== undefined);
  await owner.stop();
});

await block("stop() releases its root", async () => {
  const { shared, make } = siblings();
  const b = make("b");
  const owner = await versioner(shared);
  await owner.stop();
  const v = await versioner(b.vault);
  b.repair();
  await v.commit();
  check("after the owner stopped, the repaired sibling watches the root", v.watchedEntryCount !== undefined && fwd(v.commitRoot) === fwd(shared));
  await v.stop();
});

await block("a failed restart releases the root", async () => {
  const { shared, make } = siblings();
  const a = make("a");
  const b = make("b");
  const first = await versioner(a.vault);
  const second = await versioner(b.vault);
  a.repair();
  b.repair();
  first.arm = async () => { throw new Error("boom"); };
  await first.commit();
  await second.commit();
  check("the sibling takes the root over", second.watchedEntryCount !== undefined && fwd(second.commitRoot) === fwd(shared));
  await first.stop();
  await second.stop();
});
listed = [];

await block("the shutdown flush compares common dirs", async () => {
  const d = dir("flushcommon");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  git(base, "init", "-q", `--separate-git-dir=${path.join(d, "store.git")}`, vault);
  write(vault);
  let lie = false;
  const flushExecFileSyncImpl = (bin, args, opts) => (lie && args.includes("--git-common-dir") ? Buffer.from(`${d}\n`) : execFileSync(bin, args, opts));
  const v = await versioner(vault, 3_600_000, { flushExecFileSyncImpl });
  lie = true;
  check("git naming another common dir stops the shutdown commit", v.flushSync() === false);
  lie = false;
  check("control: the same vault flushes when git agrees", v.flushSync() === true);
  await v.stop();
});

await block("a missing HEAD", async () => {
  const vault = repo(path.join(dir("nohead"), "vault"), "-b", "work");
  fs.rmSync(path.join(gitDirOf(vault), "HEAD"));
  write(vault);
  const r = await commitVault(vault, "c");
  check("a .git without a HEAD is refused", r.committed === false && r.blockedReason === "untrusted-git");
  check("and no git init writes a new HEAD over it", !fs.existsSync(path.join(gitDirOf(vault), "HEAD")));
});

await block("the cause is seeded at boot", async () => {
  const vault = path.join(dir("seed"), "vault");
  const outer = repo(path.join(dir("seedouter"), "code"));
  fs.mkdirSync(vault);
  fs.writeFileSync(gitDirOf(vault), `gitdir: ${fwd(gitDirOf(outer))}\n`);
  const seeded = { vaultPath: vault, reason: "untrusted-git-answer", rootKey: "seeded", cause: "another cause" };
  const db = { listAllProjects: () => [{ id: "p", name: "p", vaultPath: vault, archivedAt: null }], listRecentEventsByKinds: () => [{ detail: seeded }], appendEvent: () => {} };
  const list = await startVaultVersioners(db, { debounceMs: 3_600_000 });
  check("a reason that changed over a restart files its own event", alerts(vault).length === 1);
  for (const v of list) await v.stop();
});

await block("a good answer resets the count", async () => {
  const vault = repo(path.join(dir("streak"), "vault"));
  const hang = () => new Promise(() => {});
  const deps = { timeoutMs: 20, gitFactory: () => ({ checkIsRepo: hang, revparse: hang, init: hang, raw: hang, add: hang, status: hang, commit: hang }) };
  const fail4 = async () => { for (let i = 0; i < 4; i++) await commitVault(vault, "c", { deps }); };
  await fail4();
  await commitVault(vault, "good");
  await fail4();
  check("4 failures, a good answer, 4 failures: no event", alerts(vault).length === 0);
  await commitVault(vault, "c", { deps });
  check("control: the 5th in a row files one", alerts(vault).length === 1);
});

await block("the walk cannot stat a parent", async () => {
  if (process.platform === "win32") { console.log("SKIP  mount boundaries are not read on win32"); return; }
  const d = dir("parentstat");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  const realStat = fs.statSync;
  fs.statSync = (p, ...a) => {
    if (path.resolve(String(p)) === d) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realStat(p, ...a);
  };
  try { check("an unreadable parent is 'could not be checked'", findDotGitRoot(vault).kind === "unchecked"); }
  finally { fs.statSync = realStat; }
});

await block("an unreadable folder", async () => {
  const d = repo(path.join(dir("unread"), "r"));
  const realStat = fs.statSync;
  fs.statSync = (p, ...a) => {
    if (path.resolve(String(p)) === d) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realStat(p, ...a);
  };
  try { check("verifiedToplevel: unreadable is not 'no repository'", (await verifiedToplevel(d)).kind === "unchecked"); }
  finally { fs.statSync = realStat; }
});

await block("a repo the disk walk cannot read", async () => {
  const d = dir("walk");
  const shared = repo(path.join(d, "shared"));
  const code = repo(path.join(shared, "code"));
  fs.rmSync(path.join(gitDirOf(code), "HEAD"));
  fs.rmSync(path.join(gitDirOf(shared), "HEAD"));
  const realLstat = fs.lstatSync;
  fs.lstatSync = (p, ...a) => {
    if (path.resolve(String(p)) === gitDirOf(code)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realLstat(p, ...a);
  };
  try {
    const r = await checkVaultRepoTripleContainment({ repoPath: code, vaultPath: shared, repos: [] }, {});
    check("a vault over a repo that cannot be read is refused", r.ok === false && r.error.includes("cannot be read"));
  } finally { fs.lstatSync = realLstat; }
});

await block("a commondir in LOOM_HOME", async () => {
  repo(home);
  const d = dir("holder");
  const work = path.join(d, "work");
  const data = path.join(d, "data");
  fs.mkdirSync(work);
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(data, "commondir"), `${fwd(gitDirOf(home))}\n`);
  fs.writeFileSync(gitDirOf(work), `gitdir: ${fwd(data)}\n`);
  write(work);
  const r = await new GitWriter(work).commit("x");
  check(`a commit that would land in LOOM_HOME's repo is refused (${r.ok ? "ok" : r.error})`, r.ok === false && r.error === OPERATIONAL_HOME_GIT_WRITE_ERROR);
  check("and LOOM_HOME's branch did not move", commits(home) === 1);
});

await block("an empty commondir", async () => {
  const d = dir("empty");
  const data = path.join(d, "data.git");
  const work = path.join(d, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", `--separate-git-dir=${data}`);
  check("control: a separate git dir is accepted", (await readDotGit(work)).kind === "ok");
  fs.writeFileSync(path.join(data, "commondir"), "\n");
  check("an empty commondir is 'could not be checked'", (await readDotGit(work)).kind === "unchecked");
});

for (const v of started) await v.stop();
setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
