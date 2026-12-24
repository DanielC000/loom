import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 81ed9147 — git's own cleanup in a vault: no vault git call starts it, and Loom runs `gc --auto` itself
// only in a repository with no link in its git folder and no unusual cleanup setting. Real git, throwaway
// folders, throwaway LOOM_HOME and global config. Run after build: node test/vault-commit-gc.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { simpleGit } from "simple-git";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-vcg-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-vcg-"));
const fwd = (p) => p.replace(/\\/g, "/");
const globalCfg = path.join(base, "gitconfig");
const IDENTITY = "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n";
fs.writeFileSync(globalCfg, IDENTITY);
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS"]) delete process.env[k];

const { commitVault, VaultVersioner, setCodeRepoGuardProvider } = await import("../dist/vault/versioner.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const events = [];
const registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered,recordEvent: (d) => events.push(d) });
const warnings = [];
const warn = console.warn;
console.warn = (...a) => { warnings.push(a.join(" ")); warn(...a); };

const git = (cwd, ...args) => execFileSync("git", ["-c", `core.hooksPath=${os.devNull}`, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const plainGc = (c) => spawnSync("git", ["gc", "--auto"], { cwd: c.v, encoding: "utf8" });
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));
const packs = (c) => fs.readdirSync(path.join(c.v, ".git/objects/pack")).filter((f) => f.endsWith(".pack")).length;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(50); } return false; };

let n = 0;
function vault(tag) {
  const d = path.join(base, `${tag}-${n++}`);
  const v = path.join(d, "vault");
  const out = path.join(d, "out");
  fs.mkdirSync(v, { recursive: true });
  fs.mkdirSync(out);
  git(v, "init", "-q");
  fs.writeFileSync(path.join(v, "a.md"), "one\n");
  git(v, "add", ".");
  git(v, "commit", "-qm", "one");
  return { d, v, out, mark: fwd(path.join(d, "MARK")) };
}
const cfg = (c, ...kv) => git(c.v, "config", ...kv);
const objectFile = (v, sha) => path.join(v, ".git/objects", sha.slice(0, 2), sha.slice(2));
const change = (c) => { fs.appendFileSync(path.join(c.v, "a.md"), "more\n"); };

/** Unreachable objects in `objects/17`, which is what `gc --auto` counts. */
let serial = 0;
function loose(c, count = 3, ageDays = 40) {
  const made = [];
  while (made.length < count) {
    const body = `x${serial++}\n`;
    if (!crypto.createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex").startsWith("17")) continue;
    const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: c.v, input: body, encoding: "utf8" }).trim();
    const then = new Date(Date.now() - ageDays * 86_400_000);
    fs.utimesSync(objectFile(c.v, sha), then, then);
    made.push(sha);
  }
  return made;
}
/** A repository `gc --auto` has work in. */
function due(c) {
  loose(c);
  cfg(c, "gc.auto", "1");
  cfg(c, "gc.autoDetach", "false");
  cfg(c, "maintenance.autoDetach", "false");
  change(c);
}
const commit = async (c) => { try { return (await commitVault(c.v, "loom: test")).committed; } catch (e) { warn(e); return false; } };

/** Every path below `dir` with its content. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort()
    .map((f) => { const p = path.join(dir, f); return fs.statSync(p).isDirectory() ? f : `${f}=${fs.readFileSync(p, "hex")}`; }).join("|");
}

console.log("== an ordinary vault really gets packed");
{
  const c = vault("ordinary");
  due(c);
  check("committed", await commit(c));
  check("...and packed", packs(c) === 1);
  loose(c);
  change(c);
  check("a second commit the same day", await commit(c));
  check("...does not pack again", packs(c) === 1 && fs.readdirSync(path.join(c.v, ".git/objects/17")).length >= 3);
}
{
  const c = vault("flush");
  due(c);
  const vv = new VaultVersioner(c.v, 600_000);
  await vv.start();
  check("flushSync commits", vv.flushSync() === true);
  await vv.stop();
  check("...and never packs", packs(c) === 0);
}
{
  const c = vault("timer");
  due(c);
  const vv = new VaultVersioner(c.v, 100);
  await vv.start();
  await vv.whenReady();
  fs.writeFileSync(path.join(c.v, "t.md"), "t\n");
  check("the timer's commit packs too", await until(() => packs(c) === 1, 20_000));
  await vv.stop();
}
for (const [label, arm] of [
  ["a harmless repository setting", (c) => { cfg(c, "gc.aggressiveDepth", "20"); cfg(c, "maintenance.strategy", "gc"); cfg(c, "pack.windowMemory", "100m"); cfg(c, "repack.writeBitmaps", "false"); }],
  ["a linked worktree of its own", (c) => git(c.v, "worktree", "add", "-q", "--detach", path.join(c.d, "wt"))],
  ["a link below lfs/", (c) => { fs.mkdirSync(path.join(c.v, ".git/lfs")); fs.symlinkSync(c.out, path.join(c.v, ".git/lfs/objects"), "junction"); }],
  // A moved LFS store: gc does not touch it, so it is not followed.
  [".git/lfs itself a link", (c) => { fs.writeFileSync(path.join(c.out, "keep"), "k"); fs.symlinkSync(c.out, path.join(c.v, ".git/lfs"), "junction"); }],
]) {
  const c = vault("still");
  arm(c);
  due(c);
  const before = snapshot(c.out);
  check(`${label}: committed and packed`, (await commit(c)) && packs(c) === 1);
  check(`${label}: nothing outside changed`, snapshot(c.out) === before);
}
{
  const c = vault("eligible");
  due(c);
  registered.push({ id: "p", repoPath: c.v, repos: [], vaultOnly: true, vaultPath: c.v });
  check("a vault that is a project's own repository (kill-confirmed path): committed and packed", (await commit(c)) && packs(c) === 1);
  registered.length = 0;
}
{
  const c = vault("hook-off");
  due(c);
  cfg(c, "hook.x.command", "true");
  cfg(c, "hook.x.event", "pre-auto-gc");
  const trace = path.join(c.d, "trace");
  process.env.GIT_TRACE2_EVENT = trace;
  try { await commit(c); } finally { delete process.env.GIT_TRACE2_EVENT; }
  const packing = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => e.event === "start" && e.argv.includes("gc") && e.argv.includes("--auto")).map((e) => e.argv);
  check("control: the trace saw the packing call", packing.length === 1);
  check("...and it switches the configured hook off by name", packing[0]?.includes("hook.x.enabled=false") === true);
}
{
  const c = vault("gc-fails");
  due(c);
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: (a) => real.status(a), commit: (m) => real.commit(m),
      raw: (a) => (a[0] === "gc" ? Promise.reject(new Error("Auto packing the repository.\nfatal: the real reason\n\n")) : real.raw(a)),
    };
  };
  warnings.length = 0;
  const r = await commitVault(c.v, "loom: test", { deps: { gitFactory } });
  check("a failing gc keeps the commit and logs git's last line", r.committed === true && warnings.some((w) => w.includes("not packing") && w.includes("fatal: the real reason")));
}

console.log("== a git folder that may be shared is not packed");
/** `objects` becomes a link to a store a second repository links to as well, holding old objects of that one
 *  which nothing here reaches. */
function shared(c) {
  const other = vault("other");
  const theirs = loose(other);
  const store = path.join(c.d, "store");
  for (const repo of [c, other]) {
    const mine = path.join(repo.v, ".git/objects");
    fs.cpSync(mine, store, { recursive: true, force: false, preserveTimestamps: true });
    fs.rmSync(mine, { recursive: true, force: true });
    fs.symlinkSync(store, mine, "junction");
  }
  return () => theirs.every((sha) => fs.existsSync(objectFile(other.v, sha)));
}
{
  const armed = vault("control");
  due(armed);
  const kept = shared(armed);
  plainGc(armed);
  check("shared objects: control, plain `gc --auto` deletes the other repository's", !kept());
  for (const [label, arm] of [
    ["objects a link", shared],
    [".git itself a link", (c) => { const to = path.join(c.d, "dotgit"); fs.renameSync(path.join(c.v, ".git"), to); fs.symlinkSync(to, path.join(c.v, ".git"), "junction"); return () => true; }],
  ]) {
    const c = vault("shared");
    due(c);
    const still = arm(c);
    warnings.length = 0;
    const count = commits(c.v);
    check(`${label}: committed`, (await commit(c)) && commits(c.v) === count + 1);
    check(`${label}: not packed, nothing deleted, one line says why`, packs(c) === 0 && still() && warnings.filter((w) => w.includes("not packing") && w.includes("is a link")).length === 1);
  }
}

console.log("== a worktree on an unplugged drive keeps its git data");
{
  const unplugged = (c) => {
    const wt = path.join(c.d, "wt");
    git(c.v, "worktree", "add", "-q", "--detach", wt);
    fs.renameSync(wt, path.join(c.d, "unplugged"));
    const data = path.join(c.v, ".git/worktrees/wt");
    const then = new Date(Date.now() - 200 * 86_400_000);
    for (const f of [...fs.readdirSync(data).map((x) => path.join(data, x)), data]) fs.utimesSync(f, then, then);
    return data;
  };
  const armed = vault("control");
  due(armed);
  const gone = unplugged(armed);
  plainGc(armed);
  check("control: plain `gc --auto` removes it", !fs.existsSync(gone));
  const c = vault("unplugged");
  due(c);
  const kept = unplugged(c);
  check("committed and packed, and it is still there", (await commit(c)) && packs(c) === 1 && fs.existsSync(kept));
}

console.log("== opted out");
for (const [label, global, local] of [
  ["maintenance.auto=false in the global config", "[maintenance]\n\tauto = false\n", []],
  ["gc.auto=0 in the global config", "[gc]\n\tauto = 0\n", []],
  ["maintenance.auto=false in the repository", "", ["maintenance.auto", "false"]],
  // git alone would pack here: the repository's `gc.auto=1` wins over the owner's 0.
  ["the owner's gc.auto=0 under the repository's own gc.auto", "[gc]\n\tauto = 0\n", []],
]) {
  fs.writeFileSync(globalCfg, IDENTITY + global);
  const c = vault("optout");
  due(c);
  if (label.startsWith("gc.auto")) git(c.v, "config", "--unset", "gc.auto");
  if (local.length) cfg(c, ...local);
  check(`${label}: committed, not packed`, (await commit(c)) && packs(c) === 0);
  fs.writeFileSync(globalCfg, IDENTITY);
}

console.log("== a repository's cleanup settings");
async function setting(label, arm, happened, control = true) {
  if (control) {
    const armed = vault("control");
    due(armed);
    arm(armed);
    plainGc(armed);
    check(`${label}: control, plain \`gc --auto\` does it`, happened(armed));
  }
  const c = vault("setting");
  due(c);
  arm(c);
  warnings.length = 0;
  const before = packs(c);
  check(`${label}: committed`, await commit(c));
  check(`${label}: nothing happened`, !happened(c));
  check(`${label}: not packed, one line says why`, packs(c) === before && warnings.filter((w) => w.includes("not packing")).length === 1);
}
await setting("gc.recentObjectsHook", (c) => cfg(c, "gc.recentObjectsHook", `echo ran >> '${c.mark}'; true`), (c) => fs.existsSync(c.mark));
await setting("gc.repackFilterTo", (c) => {
  git(c.v, "repack", "-q");
  fs.writeFileSync(path.join(c.v, "second.md"), "second\n");
  git(c.v, "add", "second.md");
  git(c.v, "commit", "-qm", "second");
  git(c.v, "repack", "-q");
  // gc filters only on a full repack, which `gc --auto` does when there are too many packs.
  cfg(c, "gc.autoPackLimit", "1");
  cfg(c, "gc.repackFilter", "blob:none");
  cfg(c, "gc.repackFilterTo", fwd(path.join(c.out, "p")));
}, (c) => fs.readdirSync(c.out).length > 0);
{
  const fresh = (c) => {
    c.sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: c.v, input: "fresh\n", encoding: "utf8" }).trim();
    cfg(c, "gc.pruneExpire", "now");
  };
  await setting("gc.pruneExpire=now", fresh, (c) => spawnSync("git", ["cat-file", "-e", c.sha], { cwd: c.v }).status !== 0);
}
for (const [key, value] of [["gc.worktreePruneExpire", "now"], ["gc.reflogExpire", "now"], ["gc.main.reflogExpire", "now"], ["gc.rerereResolved", "0"], ["gc.auto", "yes please"], ["maintenance.strategy", "other"], ["pack.unknownThing", "1"], ["repack.cruftWindow", "x y"],
  // A number can be too large to be harmless: the packing then runs into its time limit, or out of memory.
  ["pack.window", "100000"], ["pack.threads", "1000"], ["pack.depth", "5000"], ["pack.windowMemory", "1500m"], ["pack.deltaCacheSize", "1500m"], ["gc.aggressiveWindow", "100000"]]) {
  const c = vault("key");
  due(c);
  cfg(c, key, value);
  check(`${key}=${value}: committed, not packed`, (await commit(c)) && packs(c) === 0);
}

console.log("== a link in the git folder");
/** `arm` plants the link and returns nothing; everything it can damage is below `c.out`. */
async function link(label, arm, control = true) {
  const build = (tag) => {
    const c = vault(tag);
    due(c);
    arm(c);
    return c;
  };
  try {
    if (control) {
      const armed = build("control");
      const before = snapshot(armed.out);
      plainGc(armed);
      check(`${label}: control, plain \`gc --auto\` changes what is outside`, snapshot(armed.out) !== before);
    }
    const c = build("link");
    const before = snapshot(c.out);
    const count = commits(c.v);
    check(`${label}: committed`, (await commit(c)) && commits(c.v) === count + 1);
    check(`${label}: nothing outside changed`, snapshot(c.out) === before);
    check(`${label}: not packed`, packs(c) === 0);
  } catch (e) {
    if (e.code === "EPERM" && e.syscall === "symlink") console.log(`SKIP  ${label}: this account cannot make a file link`);
    else throw e;
  }
}
const dirLink = (c, to, at) => {
  const p = path.join(c.v, ".git", at);
  fs.rmSync(p, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(to, p, "junction");
};
await link(".git/worktrees", (c) => { fs.mkdirSync(path.join(c.out, "x")); fs.writeFileSync(path.join(c.out, "x/victim"), "v"); dirLink(c, c.out, "worktrees"); });
// Git for Windows 2.54 and later leaves what is behind this junction (2.47 deletes it): no control there.
const [major, minor] = /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8" })).slice(1).map(Number);
const followsNoJunction = process.platform === "win32" && (major > 2 || minor >= 54);
await link(".git/worktrees/x", (c) => { fs.writeFileSync(path.join(c.out, "victim"), "v"); dirLink(c, c.out, "worktrees/x"); }, !followsNoJunction);
// `pack-refs --auto` does nothing below some tens of loose refs.
await link(".git/refs/tags", (c) => {
  const head = git(c.v, "rev-parse", "HEAD");
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(c.out, `v${i}`), `${head}\n`);
  dirLink(c, c.out, "refs/tags");
});
await link(".git/rr-cache/x", (c) => {
  const pre = path.join(c.out, "preimage");
  fs.writeFileSync(pre, "p");
  const then = new Date(Date.now() - 100 * 86_400_000);
  fs.utimesSync(pre, then, then);
  dirLink(c, c.out, `rr-cache/${"a".repeat(40)}`);
});
await link(".git/info", (c) => { fs.writeFileSync(path.join(c.out, "refs"), "keep"); dirLink(c, c.out, "info"); });
await link(".git/gc.pid", (c) => { fs.writeFileSync(path.join(c.out, "pid"), "keep"); fs.symlinkSync(path.join(c.out, "pid"), path.join(c.v, ".git/gc.pid"), "file"); }, process.platform !== "win32");
// Only the top-level `lfs` is left alone: a ref folder of that name is a link like any other.
await link(".git/refs/heads/lfs", (c) => {
  const head = git(c.v, "rev-parse", "HEAD");
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(c.out, `v${i}`), `${head}\n`);
  dirLink(c, c.out, "refs/heads/lfs");
});
await link("a link deep in the git folder",(c) => dirLink(c, c.out, "modules/m/refs"), false);

console.log("== .git/COMMIT_EDITMSG is written by every commit");
try {
  const c = vault("editmsg");
  const victim = path.join(c.out, "victim");
  fs.writeFileSync(victim, "keep");
  fs.rmSync(path.join(c.v, ".git/COMMIT_EDITMSG"), { force: true });
  fs.symlinkSync(victim, path.join(c.v, ".git/COMMIT_EDITMSG"), "file");
  change(c);
  const r = await commitVault(c.v, "loom: test");
  check("a linked COMMIT_EDITMSG is refused", r.committed === false && r.blockedReason === "untrusted-git");
  check("...and the file outside is untouched", fs.readFileSync(victim, "utf8") === "keep");
} catch (e) {
  if (e.code === "EPERM" && e.syscall === "symlink") console.log("SKIP  COMMIT_EDITMSG: this account cannot make a file link");
  else throw e;
}

console.log(failures ? `\n❌ ${failures} FAILED` : "\n✅ ALL PASS");
await finishAndExit(failures ? 1 : 0);
