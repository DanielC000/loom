import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 81ed9147 — the ways a vault repository starts a program besides its filters: a lazy fetch, a merge
// driver replayed by rerere, and a nested repository's own config (gc's own: vault-commit-gc.mjs). Each row goes
// through commitVault, the timer and flushSync, and each has a control where plain git does run the program.
// Real git, throwaway folders, throwaway LOOM_HOME and global config. Nothing reaches a network.
// Run after build: node test/vault-commit-routes.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { simpleGit } from "simple-git";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-vcr-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-vcr-"));
const fwd = (p) => p.replace(/\\/g, "/");
const globalCfg = path.join(base, "gitconfig");
const IDENTITY = "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n";
fs.writeFileSync(globalCfg, IDENTITY);
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_ALLOW_PROTOCOL", "GIT_NO_LAZY_FETCH"]) delete process.env[k];
// Fixed dates: two fixtures built the same way get the same commit ids, so their trees can be compared.
process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2026-01-02T03:04:05Z";

const { commitVault, VaultVersioner, setCodeRepoGuardProvider } = await import("../dist/vault/versioner.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const events = [];
const registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered, recordEvent: (d) => events.push(d) });
const told = (part) => events.some((e) => e.reason === "untrusted-git-answer" && e.message.includes(part));

const git = (cwd, ...args) => execFileSync("git", ["-c", `core.hooksPath=${os.devNull}`, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(50); } return false; };

let n = 0;
function vault(tag) {
  const d = path.join(base, `${tag}-${n++}`);
  const v = path.join(d, "vault");
  fs.mkdirSync(v, { recursive: true });
  git(v, "init", "-q");
  fs.writeFileSync(path.join(v, "a.md"), "one\n");
  git(v, "add", ".");
  git(v, "commit", "-qm", "one");
  return { d, v, mark: fwd(path.join(d, "MARK")) };
}
const cfg = (c, ...kv) => git(c.v, "config", ...kv);
const planted = (c) => `echo ran >> '${c.mark}'; true`;
const ran = (c) => fs.existsSync(c.mark);
const change = (c) => { fs.writeFileSync(path.join(c.v, "a.md"), "two two\n"); fs.writeFileSync(path.join(c.v, "b.md"), "new\n"); };
const objectFile = (v, sha) => path.join(v, ".git/objects", sha.slice(0, 2), sha.slice(2));

/** The three ways a vault gets committed. Each returns whether a commit was made. */
const doors = {
  commitVault: async (c) => { try { return (await commitVault(c.v, "loom: test")).committed; } catch { return false; } },
  timer: async (c) => {
    const before = commits(c.v);
    const vv = new VaultVersioner(c.v, 100);
    await vv.start();
    await vv.whenReady();
    fs.writeFileSync(path.join(c.v, "t.md"), "t\n");
    const made = await until(() => commits(c.v) !== before || events.some((e) => e.reason === "untrusted-git-answer"), 20_000) && commits(c.v) !== before;
    await vv.stop();
    return made;
  },
  flushSync: async (c) => {
    const vv = new VaultVersioner(c.v, 600_000);
    await vv.start();
    fs.writeFileSync(path.join(c.v, "t.md"), "t\n");
    const made = vv.flushSync();
    await vv.stop();
    return made;
  },
};

/** `arm` builds the fixture, `control` must start the program with plain git on a second copy of it. */
async function route(label, arm, control, expect) {
  const happened = expect.happened ?? ran;
  if (control) {
    const armed = vault("control");
    arm(armed);
    fs.rmSync(armed.mark, { force: true });
    control(armed);
    check(`${label}: control, plain git starts it`, happened(armed));
  }
  for (const [door, run] of Object.entries(doors)) {
    const c = vault(door);
    arm(c);
    fs.rmSync(c.mark, { force: true });
    events.length = 0;
    const before = commits(c.v);
    const made = await run(c);
    check(`${label} / ${door}: nothing ran`, !happened(c));
    if (expect.refused) check(`${label} / ${door}: refused, and the owner is told why`, !made && told(expect.refused));
    else if (expect.nothing) check(`${label} / ${door}: no commit, and none claimed`, !made && commits(c.v) === before);
    else check(`${label} / ${door}: committed`, made);
  }
}
// The committer's own sequence: status, add, status, commit.
const plain = (c) => { for (const a of [["status", "--porcelain"], ["add", "."], ["status", "--porcelain"], ["commit", "-qm", "c"]]) tryGit(c.v, ...a); };

console.log("== lazy fetch");
function partial(c, url) {
  const tree = git(c.v, "rev-parse", "HEAD^{tree}");
  cfg(c, "core.repositoryformatversion", "1");
  cfg(c, "extensions.partialClone", "p");
  cfg(c, "remote.p.url", url);
  cfg(c, "remote.p.promisor", "true");
  fs.chmodSync(objectFile(c.v, tree), 0o666);
  fs.rmSync(objectFile(c.v, tree));
  change(c);
}
await route("uploadpack", (c) => { partial(c, fwd(c.v)); cfg(c, "remote.p.uploadpack", `${planted(c)}; git-upload-pack`); }, plain, { refused: "does not download" });
await route("sshCommand", (c) => { partial(c, "ssh://nobody@localhost/x"); cfg(c, "core.sshCommand", `${planted(c)}; false`); }, plain, { refused: "does not download" });
await route("uploadpack with core.unsetenvvars", (c) => { partial(c, fwd(c.v)); cfg(c, "remote.p.uploadpack", `${planted(c)}; git-upload-pack`); cfg(c, "core.unsetenvvars", "GIT_ALLOW_PROTOCOL,GIT_NO_LAZY_FETCH"); }, plain, { refused: "does not download" });

console.log("== an honest partial clone");
{
  const origin = vault("origin");
  cfg(origin, "uploadpack.allowFilter", "true");
  for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(origin.v, `n${i}.md`), `note ${i}\n`.repeat(20));
  git(origin.v, "add", ".");
  git(origin.v, "commit", "-qm", "notes");
  fs.writeFileSync(path.join(origin.v, "n1.md"), "newer\n");
  git(origin.v, "commit", "-qam", "newer");
  const d = path.join(base, `clone-${n++}`);
  git(base, "clone", "-q", "--filter=blob:none", pathToFileURL(origin.v).href, d);
  fs.writeFileSync(path.join(d, "n2.md"), "edited\n");
  fs.rmSync(path.join(d, "n3.md"));
  fs.renameSync(path.join(d, "n0.md"), path.join(d, "moved.md"));
  const r = await commitVault(d, "loom: test");
  check("a blobless clone commits with the network off", r.committed === true);
}

console.log("== a merge driver replayed by rerere");
function rerere(c) {
  const f = path.join(c.v, "a.md");
  cfg(c, "rerere.enabled", "true");
  git(c.v, "checkout", "-qb", "side");
  fs.writeFileSync(f, "side\n");
  git(c.v, "commit", "-qam", "side");
  git(c.v, "checkout", "-q", "main");
  fs.writeFileSync(f, "main\n");
  git(c.v, "commit", "-qam", "main");
  tryGit(c.v, "merge", "side");
  const conflicted = fs.readFileSync(f, "utf8");
  fs.writeFileSync(f, "resolved\n");
  git(c.v, "commit", "-qam", "resolved");
  git(c.v, "reset", "-q", "--hard", "HEAD~1");
  tryGit(c.v, "-c", "rerere.enabled=false", "merge", "side");
  tryGit(c.v, "rerere");
  fs.writeFileSync(path.join(c.v, ".git/MERGE_RR"), `${fs.readdirSync(path.join(c.v, ".git/rr-cache"))[0]}\ta.md\0`);
  fs.writeFileSync(f, conflicted);
  fs.writeFileSync(path.join(c.v, ".git/info/attributes"), "*.md merge=x\n");
  cfg(c, "merge.x.driver", `${planted(c)}; exit 1`);
}
await route("rerere", rerere, plain, {});

console.log("== nested repositories");
function nestedRepo(c, { gitlink = true, name = "sub" } = {}) {
  const sub = path.join(c.v, name);
  fs.mkdirSync(sub, { recursive: true });
  git(sub, "init", "-q");
  fs.writeFileSync(path.join(sub, "s.md"), "s\n");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "s");
  if (gitlink) { git(c.v, "add", "."); git(c.v, "commit", "-qm", "gitlink"); }
  return sub;
}
/** `dir/sub` becomes `dir -> real` (a junction on Windows, which git follows like any folder). */
function behindLink(c) {
  nestedRepo(c, { name: "dir/sub" });
  linkFolder(c);
}
/** A relative link, so two vaults built alike commit the same one; a junction has to be absolute. */
function linkFolder(c) {
  fs.renameSync(path.join(c.v, "dir"), path.join(c.v, "real"));
  fs.symlinkSync(process.platform === "win32" ? path.join(c.v, "real") : "real", path.join(c.v, "dir"), "junction");
}
const touchLater =(f, text) => { fs.writeFileSync(f, text); const t = new Date(Date.now() + 5_000); fs.utimesSync(f, t, t); };
function hostileNested(c, options) {
  const sub = nestedRepo(c, options);
  git(sub, "config", "filter.x.clean", `${planted(c)}; cat`);
  fs.writeFileSync(path.join(sub, ".gitattributes"), "*.md filter=x\n");
  touchLater(path.join(sub, "s.md"), "t\n");
  change(c);
}
const modules = (c, ignore) => fs.writeFileSync(path.join(c.v, ".gitmodules"), `[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = ${ignore}\n`);
await route("a dirty gitlink", (c) => hostileNested(c), plain, {});
await route(".gitmodules ignore=none", (c) => { modules(c, "none"); hostileNested(c); }, plain, {});
await route("submodule.sub.ignore=none", (c) => { modules(c, "all"); cfg(c, "submodule.sub.url", "./sub"); cfg(c, "submodule.sub.ignore", "none"); hostileNested(c); }, plain, {});
await route("a new, untracked nested repository", (c) => hostileNested(c, { gitlink: false }), plain, {});

const moveHead = (sub) => { fs.writeFileSync(path.join(sub, "m.md"), "m\n"); git(sub, "add", "."); git(sub, "commit", "-qm", "moved"); };
await route("a moved, dirty gitlink", (c) => { hostileNested(c); moveHead(path.join(c.v, "sub")); touchLater(path.join(c.v, "sub/s.md"), "u\n"); }, plain, {});

console.log("== nothing to commit: `commit` is not run (it would print the long status)");
const onlySkipped = (c) => {
  fs.mkdirSync(path.join(c.v, "out"));
  fs.writeFileSync(path.join(c.v, "out/o.md"), "o\n");
  hostileNested(c);
  fs.rmSync(path.join(c.v, "b.md"));
  git(c.v, "checkout", "-q", "--", "a.md");
  cfg(c, "core.sparseCheckout", "true");
  fs.writeFileSync(path.join(c.v, ".git/info/sparse-checkout"), "/*\n!/out/\n");
  fs.writeFileSync(path.join(c.v, "out/o.md"), "edited\n");
  touchLater(path.join(c.v, "sub/s.md"), "v\n");
};
// The timer and flush doors add a `t.md` of their own, so only `commitVault` can see "nothing to commit".
{
  const armed = vault("control");
  onlySkipped(armed);
  fs.rmSync(armed.mark, { force: true });
  for (const a of [["add", "."], ["commit", "-qm", "c"]]) tryGit(armed.v, ...a);
  check("only a skipped file changed: control, plain `commit` enters the nested repository", ran(armed));
  const c = vault("skipped");
  onlySkipped(c);
  fs.rmSync(c.mark, { force: true });
  const before = commits(c.v);
  const r = await commitVault(c.v, "loom: test");
  check("only a skipped file changed: nothing ran", !ran(c));
  check("...no commit, and none claimed", r.committed === false && commits(c.v) === before);
}
{
  // A merge to conclude: `commit` runs with nothing staged, and then prints no status.
  const c = vault("merge");
  onlySkipped(c);
  const side = git(c.v, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side");
  git(c.v, "merge", "-q", "--no-ff", "--no-commit", "-s", "ours", side);
  fs.rmSync(c.mark, { force: true });
  const r = await commitVault(c.v, "loom: test");
  check("a merge with nothing staged is concluded", r.committed === true && git(c.v, "rev-parse", "HEAD^2") === side);
  check("...and nothing ran", !ran(c));
}

console.log("== nothing to commit, in the states a `commit` could be taken for wanted");
// `onlySkipped`: `status` lists a file that `add` will not stage, so the staged check is what holds `commit` back.
{
  const arm = (c) => { onlySkipped(c); fs.writeFileSync(path.join(c.v, ".git/CHERRY_PICK_HEAD"), `${git(c.v, "rev-parse", "HEAD")}\n`); };
  const armed = vault("control");
  arm(armed);
  fs.rmSync(armed.mark, { force: true });
  for (const a of [["add", "."], ["commit", "-qm", "c"]]) tryGit(armed.v, ...a);
  check("an open cherry-pick, index equal to HEAD: control, plain `commit` enters the nested repository", ran(armed));
  const c = vault("cherry");
  arm(c);
  fs.rmSync(c.mark, { force: true });
  const before = commits(c.v);
  const r = await commitVault(c.v, "loom: test");
  check("...nothing ran, no commit, and none claimed", !ran(c) && r.committed === false && commits(c.v) === before);
}
{
  // Staged by hand under ignore=all, and nothing else: the staged check must still see it.
  const c = vault("staged-ignored");
  modules(c, "all");
  const sub = nestedRepo(c);
  moveHead(sub);
  git(c.v, "add", "-f", "sub");
  const r = await commitVault(c.v, "loom: test");
  check("a staged move under ignore=all is committed", r.committed === true && git(c.v, "rev-parse", "HEAD:sub") === git(sub, "rev-parse", "HEAD"));
}
// The index emptied between the staged check and `commit`: a `commit` without `--allow-empty` prints the status.
{
  const c = vault("race");
  hostileNested(c);
  fs.rmSync(c.mark, { force: true });
  let raced = false;
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: (a) => real.status(a), commit: (m) => real.commit(m),
      raw: (a) => { if (a[0] === "commit") { raced = true; git(c.v, "reset", "-q"); } return real.raw(a); },
    };
  };
  try { await commitVault(c.v, "loom: test", { deps: { gitFactory } }); } catch { /* the mark decides */ }
  check("the index emptied just before `commit` (commitVault): nothing ran", raced && !ran(c));
}
{
  const c = vault("race-flush");
  hostileNested(c);
  let raced = false;
  const flushExecFileSyncImpl = (file, args, options) => {
    if (args.includes("commit")) { raced = true; git(c.v, "reset", "-q"); }
    return execFileSync(file, args, options);
  };
  const vv = new VaultVersioner(c.v, 600_000, undefined, { flushExecFileSyncImpl });
  await vv.start();
  fs.rmSync(c.mark, { force: true });
  vv.flushSync();
  await vv.stop();
  check("the index emptied just before `commit` (flushSync): nothing ran", raced && !ran(c));
}

console.log("== skipped entries and linked folders");
const sparse = (c) => { cfg(c, "core.sparseCheckout", "true"); fs.writeFileSync(path.join(c.v, ".git/info/sparse-checkout"), "/*\n"); };
const skipSub = (c, flag = "--skip-worktree") => git(c.v, "update-index", flag, "sub");
await route("a skip-worktree gitlink, sparse checkout on", (c) => { hostileNested(c); sparse(c); skipSub(c); }, plain, {});
// No control: plain git does not look inside this one today.
await route("an assume-unchanged gitlink", (c) => { hostileNested(c); skipSub(c, "--assume-unchanged"); }, null, {});
/** The gitlink's own folder becomes a link (a junction on Windows) to a folder outside the vault. */
function folderLinked(c) {
  const real = path.join(c.d, "sub-real");
  fs.renameSync(path.join(c.v, "sub"), real);
  fs.symlinkSync(process.platform === "win32" ? real : "../sub-real", path.join(c.v, "sub"), "junction");
}
// Elsewhere git records such a folder as a symlink and reads nothing behind it: no program to start.
if (process.platform === "win32") {
  await route("a gitlink whose folder is a junction", (c) => { hostileNested(c); folderLinked(c); }, plain, {});
  await route("a skip-worktree gitlink behind a junction, sparse checkout on", (c) => { hostileNested(c); folderLinked(c); sparse(c); skipSub(c); }, null, {});
}

console.log("== nested repositories are committed as `add .` commits them");
const shapes = {
  "a moved HEAD": (c) => moveHead(nestedRepo(c)),
  "a moved HEAD under ignore=all": (c) => { modules(c, "all"); moveHead(nestedRepo(c)); },
  "a moved and dirty one": (c) => { const s = nestedRepo(c); moveHead(s); touchLater(path.join(s, "s.md"), "t\n"); },
  "a deleted folder": (c) => fs.rmSync(nestedRepo(c), { recursive: true, force: true }),
  "a new, untracked one": (c) => { nestedRepo(c, { gitlink: false }); },
  "a folder that lost its .git": (c) => fs.rmSync(path.join(nestedRepo(c), ".git"), { recursive: true, force: true }),
  "a gitlink replaced by a file": (c) => { const s = nestedRepo(c); fs.rmSync(s, { recursive: true, force: true }); fs.writeFileSync(s, "a file now\n"); },
  "names with spaces, brackets and a leading colon-like char": (c) => { moveHead(nestedRepo(c, { name: "a b [x]" })); nestedRepo(c, { name: "(y)" }); },
  "skip-worktree, folder present": (c) => { nestedRepo(c); git(c.v, "update-index", "--skip-worktree", "sub"); },
  "skip-worktree, moved": (c) => { moveHead(nestedRepo(c)); git(c.v, "update-index", "--skip-worktree", "sub"); },
  "skip-worktree, folder gone": (c) => { const s = nestedRepo(c); git(c.v, "update-index", "--skip-worktree", "sub"); fs.rmSync(s, { recursive: true, force: true }); },
  "assume-unchanged, moved": (c) => { moveHead(nestedRepo(c)); git(c.v, "update-index", "--assume-unchanged", "sub"); },
  "skip-worktree, sparse checkout on": (c) => { moveHead(nestedRepo(c)); sparse(c); skipSub(c); },
  "the gitlink's folder is a link": (c) => { nestedRepo(c); folderLinked(c); },
  "below a folder that became a link": (c) => behindLink(c),
  "a moved one below a folder that became a link": (c) => { behindLink(c); moveHead(path.join(c.v, "real/sub")); },
  "a conflicted gitlink": (c) => {
    moveHead(nestedRepo(c));
    const [now, then] = [git(path.join(c.v, "sub"), "rev-parse", "HEAD"), git(path.join(c.v, "sub"), "rev-parse", "HEAD~1")];
    execFileSync("git", ["update-index", "--index-info"], { cwd: c.v, input: `0 ${"0".repeat(40)}\tsub\n160000 ${then} 1\tsub\n160000 ${then} 2\tsub\n160000 ${now} 3\tsub\n` });
  },
};
const tree = (v) => `${git(v, "rev-parse", "HEAD^{tree}")} ${git(v, "ls-files", "-s", "-v")}`;
for (const [label, shape] of Object.entries(shapes)) {
  const old = vault("old");
  shape(old);
  change(old);
  const added = tryGit(old.v, "add", ".");
  if (added.status === 0) git(old.v, "commit", "-qm", "c");
  for (const door of ["commitVault", "flushSync"]) {
    const c = vault(door);
    shape(c);
    change(c);
    let made = false;
    if (door === "commitVault") { try { made = (await commitVault(c.v, "loom: test")).committed; } catch { /* compared below */ } }
    else {
      const vv = new VaultVersioner(c.v, 600_000);
      await vv.start();
      made = vv.flushSync();
      await vv.stop();
    }
    check(`${label} / ${door}: same tree and index as \`add .\``, tree(c.v) === tree(old.v) && (added.status === 0 || !made));
  }
}
await route("a dirty gitlink below a folder that became a link", (c) => { hostileNested(c, { name: "dir/sub" }); linkFolder(c); }, null, {});

console.log("== a name that is not UTF-8");
if (process.platform === "win32") console.log("SKIP  Windows names are UTF-16: git cannot be given such a name here");
else {
  const latin1 = (tag) => {
    const c = vault(tag);
    hostileNested(c);
    const bytes = Buffer.concat([Buffer.from(`${c.v}/n`), Buffer.from([0xff])]);
    git(c.v, "rm", "-q", "--cached", "sub");
    fs.renameSync(path.join(c.v, "sub"), bytes);
    git(c.v, "add", ".");
    git(c.v, "commit", "-qm", "latin1");
    // Same size as before, so git has to read the file, through the filter, to see whether it changed.
    const file = Buffer.concat([bytes, Buffer.from("/s.md")]);
    fs.writeFileSync(file, "u\n");
    const later = new Date(Date.now() + 9_000);
    fs.utimesSync(file, later, later);
    fs.writeFileSync(path.join(c.v, "a.md"), "three\n");
    fs.rmSync(c.mark, { force: true });
    return c;
  };
  const armed = latin1("control");
  plain(armed);
  check("an undecodable name: control, plain git starts it", ran(armed));
  const c = latin1("latin1");
  events.length = 0;
  const r = await commitVault(c.v, "loom: test");
  check("a nested repository with an undecodable name: nothing ran", !ran(c));
  check("...and the vault is refused, saying why", r.blockedReason === "untrusted-git" && told("not valid UTF-8"));
}
{
  // Enough nested repositories that their names would not fit one command line.
  const c = vault("many");
  const first = nestedRepo(c, { gitlink: false, name: `n-000-${"x".repeat(90)}` });
  for (let i = 1; i < 100; i++) fs.cpSync(first, path.join(c.v, `n-${String(i).padStart(3, "0")}-${"x".repeat(90)}`), { recursive: true });
  git(c.v, "add", ".");
  git(c.v, "commit", "-qm", "many");
  for (const name of fs.readdirSync(c.v).filter((f) => f.startsWith("n-0"))) moveHead(path.join(c.v, name));
  const r = await commitVault(c.v, "loom: test");
  const changed = git(c.v, "diff", "--name-only", "HEAD~1", "HEAD").split("\n").length;
  check("100 moved nested repositories are all committed", r.committed === true && changed === 100);
  // All 100 unmoved now, so all 100 are kept out of `add`, through the pathspec file.
  fs.writeFileSync(path.join(c.v, "a.md"), "three\n");
  check("...and 100 unmoved ones are kept out of `add` without a long command line", (await commitVault(c.v, "loom: test")).committed === true);
}
for (const [label, eligible] of [["", false], [" (kill-confirmed path)", true]]) {
  const c = vault("half");
  nestedRepo(c);
  change(c);
  registered.length = 0;
  if (eligible) registered.push({ id: "p", repoPath: c.v, repos: [], vaultOnly: true, vaultPath: c.v });
  let failed = false;
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: (a) => real.status(a), commit: (m) => real.commit(m),
      raw: (a) => (a.includes("--pathspec-file-nul") ? ((failed = true), Promise.reject(new Error("add failed"))) : real.raw(a)),
    };
  };
  const before = commits(c.v);
  let threw = false;
  try { await commitVault(c.v, "loom: test", { deps: { gitFactory } }); } catch { threw = true; }
  check(`a failing \`add\` around a nested repository commits nothing${label}`, failed && threw && commits(c.v) === before);
  const r = await commitVault(c.v, "loom: test");
  check(`...and the next commit takes it all${label}`, r.committed === true && git(c.v, "status", "--porcelain") === "");
  registered.length = 0;
}

console.log("== the owner's own config");
{
  fs.writeFileSync(globalCfg, `${IDENTITY}[hook "a=b"]\n\tcommand = true\n\tevent = post-commit\n`);
  const c = vault("owner-hook");
  change(c);
  events.length = 0;
  const r = await commitVault(c.v, "loom: test");
  check("the owner's own unswitchable hook is refused, naming where it stands", r.blockedReason === "untrusted-git" && told("cannot switch off the hook") && told("gitconfig") && !told("stands only in this repository"));
  fs.writeFileSync(globalCfg, IDENTITY);
}

console.log("== a missing object is repaired, and a git too old is told at once");
{
  const c = vault("repair");
  const sha = git(c.v, "rev-parse", "HEAD^{tree}");
  const bytes = fs.readFileSync(objectFile(c.v, sha));
  partial(c, "ssh://nobody@localhost/x");
  const vv = new VaultVersioner(c.v, 100);
  events.length = 0;
  await vv.start();
  await vv.whenReady();
  fs.writeFileSync(path.join(c.v, "t.md"), "t\n");
  check("the watcher says a download is needed", await until(() => told("does not download"), 20_000));
  // Past one retry (24 debounces): the episode is not filed again.
  await sleep(4_000);
  check("...once", events.filter((e) => e.reason === "untrusted-git-answer").length === 1);
  fs.writeFileSync(objectFile(c.v, sha), bytes);
  check("with the object back, the retry commits and clears it", await until(() => commits(c.v) === 2 && events.some((e) => e.reason === "untrusted-git-answer-cleared"), 20_000));
  await vv.stop();

  const old = vault("old-git");
  change(old);
  events.length = 0;
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: (a) => real.status(a), commit: (m) => real.commit(m),
      raw: (a) => (a.includes("--show-scope") ? Promise.reject(new Error("error: unknown option `show-scope'")) : real.raw(a)),
    };
  };
  const r = await commitVault(old.v, "loom: test", { deps: { gitFactory } });
  check("a git without --show-scope is refused visibly at once", r.blockedReason === "untrusted-git" && told("too old"));
}

console.log(failures ? `\n❌ ${failures} FAILED` : "\n✅ ALL PASS");
await finishAndExit(failures ? 1 : 0);
