// Card e96aebf2 — a `.git` that is there but cannot be read (Loom's home's, or a registered repo's) is "unknown",
// not "no repository": it stops every write through git data that lies elsewhere than a plain `.git` folder, and
// nothing else. Through commitVault, the timer, the shutdown flush, the push target and the real push.
// Real git, throwaway folders + LOOM_HOME. Run after build: node test/git-toplevel-unreadable.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = fs.realpathSync.native(useOwnLoomHome("loom-tlx-home-"));
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlx-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

// "Read right denied" for the daemon's own reads of one file, whatever the platform and user; git still reads it.
const denied = new Set();
const fold = (p) => (process.platform === "win32" ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
const realOpen = fs.openSync;
fs.openSync = (p, ...rest) => {
  if (denied.has(fold(p))) throw Object.assign(new Error("denied by the test"), { code: "EACCES" });
  return realOpen(p, ...rest);
};

const { commitVault, setCodeRepoGuardProvider, VaultVersioner, resolveVaultGitTarget } = await import("../dist/vault/versioner.js");
const { GitWriter } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fwd = (p) => p.replace(/\\/g, "/");
let n = 0;
const dir = () => { const d = path.join(base, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
function firstCommit(d) {
  write(d);
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
}
/** A repo at `work` whose git data lies in a folder of its own; returns that folder. */
function separate(work) {
  const data = path.join(dir(), "data.git");
  git(base, "init", "-q", `--separate-git-dir=${data}`, work);
  firstCommit(work);
  return data;
}
const tip = (gitDir, ref = "HEAD") => git(base, `--git-dir=${gitDir}`, "rev-parse", ref);
/** Give `gitDir` somewhere to push to, and say what it received. */
function remoteFor(gitDir) {
  const bare = path.join(dir(), "remote.git");
  git(base, "init", "-q", "--bare", bare);
  git(base, `--git-dir=${gitDir}`, "remote", "add", "origin", bare);
  return () => git(base, `--git-dir=${bare}`, "for-each-ref", "--format=%(objectname)");
}
/** `.git` pointer files are hidden on Windows, which node cannot open for writing: replace them. */
const point = (file, gitDir) => { fs.rmSync(file, { force: true }); fs.writeFileSync(file, `gitdir: ${fwd(gitDir)}\n`); };

let registered = [];
const events = [];
setCodeRepoGuardProvider({ snapshot: () => registered, sharedVaultRoots: () => [], recordEvent: (d) => events.push(d) });
const said = [];
const realWarn = console.warn;
console.warn = (...a) => { said.push(a.join(" ")); };

/** A vault whose `.git` file leads to `data`. */
function pointed(data) {
  const vault = dir();
  point(path.join(vault, ".git"), data);
  write(vault);
  return vault;
}
/** `commitVault`, the timer and the flush must each leave `data` alone. The versioners start while all can be read. */
async function refusedThreeWays(name, data, spoil, restore) {
  const vault = pointed(data);
  const before = tip(data);
  const timer = new VaultVersioner(vault, 3_600_000);
  const flush = new VaultVersioner(vault, 3_600_000);
  restore();
  spoil();
  said.length = 0;
  try {
    const r = await commitVault(vault, "c");
    check(`${name}, commitVault: refused (${JSON.stringify(r)})`, r.committed === false && tip(data) === before);
    await timer.start();
    await timer.commit();
    check(`${name}, the timer: refused`, tip(data) === before);
    await flush.start();
    check(`${name}, the shutdown flush: refused`, flush.flushSync() === false && tip(data) === before);
    check(`${name}: the push target is refused`, (await resolveVaultGitTarget(vault)).ok === false);
  } finally {
    restore();
    await timer.stop();
    await flush.stop();
  }
  return vault;
}
/** An ordinary vault commits, by all three ways, and may be pushed. */
async function ordinaryCommits(name) {
  const vault = dir();
  git(vault, "init", "-q");
  firstCommit(vault);
  const remote = remoteFor(path.join(vault, ".git"));
  write(vault);
  check(`${name}: an ordinary vault commits`, (await commitVault(vault, "c")).committed === true);
  const v = new VaultVersioner(vault, 3_600_000);
  await v.start();
  write(vault);
  await v.commit();
  check(`${name}: and by the timer`, git(vault, "status", "--porcelain") === "");
  write(vault);
  check(`${name}: and by the shutdown flush`, v.flushSync() === true);
  await v.stop();
  check(`${name}: its push target is given`, (await resolveVaultGitTarget(vault)).ok === true);
  const pushed = await new GitWriter(vault).push();
  check(`${name}: and it is pushed (${pushed.ok ? "ok" : pushed.error})`, pushed.ok === true && remote() === tip(path.join(vault, ".git")));
}

// ---- Loom's home, its git data in a separate folder -----------------------------------------------------------
const homeData = separate(home);
const homeRemote = remoteFor(homeData);
const homePointer = path.join(home, ".git");
const pointerBytes = fs.readFileSync(homePointer, "utf8").replace(/[\r\n]+$/, "");
const spoils = {
  denied: [() => denied.add(fold(homePointer)), () => denied.clear()],
  // git strips the trailing line ends; Loom's bounded reader gives up.
  oversize: [
    () => { fs.rmSync(homePointer); fs.writeFileSync(homePointer, `${pointerBytes}${"\n".repeat(8000)}`); },
    () => { fs.rmSync(homePointer); fs.writeFileSync(homePointer, `${pointerBytes}\n`); },
  ],
};

for (const [how, [spoil, restore]] of Object.entries(spoils)) {
  await block(`the home's .git ${how}`, async () => {
    check(`the home's .git ${how}: git still reads it`, (spoil(), git(home, "rev-parse", "--is-inside-work-tree") === "true"));
    restore();
    const vault = await refusedThreeWays(`the home's .git ${how}`, homeData, spoil, restore);
    spoil();
    try {
      const pushed = await new GitWriter(vault).push();
      check(`the home's .git ${how}: the push is refused and names the path (${pushed.ok ? "ok" : pushed.error})`,
        pushed.ok === false && pushed.error.includes(fwd(homePointer).slice(-20)) && /lies elsewhere/.test(pushed.error));
      check(`the home's .git ${how}: nothing reached the remote`, homeRemote() === "");
      await ordinaryCommits(`the home's .git ${how}`);
    } finally { restore(); }
  });
}

// ---- a registered repo, its git data in a separate folder -----------------------------------------------------
await block("a registered repo's .git denied", async () => {
  const work = dir();
  const data = separate(work);
  registered = [{ id: "reg", repoPath: work, vaultPath: "", repos: [] }];
  const pointer = path.join(work, ".git");
  events.length = 0;
  await refusedThreeWays("a registered repo's .git denied", data, () => denied.add(fold(pointer)), () => denied.clear());
  denied.add(fold(pointer));
  try {
    const again = pointed(data);
    said.length = 0;
    await commitVault(again, "c");
    check("the refusal names the path that could not be read, and that the git data lies elsewhere",
      said.some((s) => s.includes(fwd(pointer).slice(-20)) && /lies elsewhere/.test(s)));
    await ordinaryCommits("a registered repo's .git denied");
  } finally { denied.clear(); registered = []; }
});

await block("control: a linked worktree while everything can be read", async () => {
  const main = dir();
  git(main, "init", "-q");
  firstCommit(main);
  const vault = path.join(base, `wt${n++}`);
  git(main, "worktree", "add", "-q", "-b", "side", vault);
  const work = dir();
  separate(work);
  registered = [{ id: "reg", repoPath: work, vaultPath: "", repos: [] }];
  write(vault);
  check("it commits", (await commitVault(vault, "c")).committed === true);
  registered = [];
});

console.warn = realWarn;
setCodeRepoGuardProvider(undefined);
await finishAndExit(failures);
