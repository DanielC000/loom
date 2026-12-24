// Card e96aebf2 — one block per line of the judgement that no other test would miss: the judgement repeated before
// `add`, the shutdown flush's own rules and time limits, what a recovery and the boot report, and each part of a
// `.git` a commit writes. Real git, throwaway folders + LOOM_HOME. Run after build: node test/git-toplevel-pins.mjs
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-tlp-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlp-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

// Every synchronous child the daemon's own modules start, with its options: patched before they are imported.
const realExecFileSync = childProcess.execFileSync;
const syncCalls = [];
childProcess.execFileSync = (bin, args, opts) => {
  syncCalls.push({ args, timeout: opts?.timeout });
  return realExecFileSync(bin, args, opts);
};
syncBuiltinESMExports();

const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, VaultVersioner, VAULT_FLUSH_JUDGE_BUDGET_MS } = await import("../dist/vault/versioner.js");
const { readDotGit, ASK_NOW_TIMEOUT_MS, quoteInertPath, inertText, redirectRemedy, untrustedToplevelText } = await import("../dist/git/toplevel.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const git = (cwd, ...args) => realExecFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
const dir = () => { const d = path.join(base, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
function repo(d, ...initArgs) {
  fs.mkdirSync(d, { recursive: true });
  git(d, "init", "-q", ...initArgs);
  fs.writeFileSync(path.join(d, "f.txt"), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const gitDirOf = (d) => path.join(d, ".git");
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));
const link = (from, to) => fs.symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");
/** `.git` pointer files are hidden on Windows, which node cannot open for writing: replace them. */
const point = (file, gitDir) => { fs.rmSync(file, { force: true }); fs.writeFileSync(file, `gitdir: ${gitDir}\n`); };

let listed = [];
let registered = [];
let onSnapshot = () => {};
const events = [];
const record = (d) => { events.push(d); onRecord(d); };
let onRecord = () => {};
setCodeRepoGuardProvider({ snapshot: () => { onSnapshot(); return registered; }, sharedVaultRoots: () => listed, recordEvent: record });
const reasons = (vault) => events.filter((e) => e.vaultPath === vault).map((e) => e.reason ?? (e.collidesWithRepoPath ? "code-repo" : "?"));

const started = [];
const versioner = async (vault, deps) => {
  const v = new VaultVersioner(vault, 3_600_000, undefined, deps);
  started.push(v);
  await v.start();
  return v;
};
/** A vault refused as "could not be checked": its `.git` file leads nowhere. */
const toNowhere = (vault) => { fs.mkdirSync(vault, { recursive: true }); fs.writeFileSync(gitDirOf(vault), "gitdir: /nowhere/at/all\n"); };
const unpoint = (vault) => fs.rmSync(gitDirOf(vault), { force: true });
/** Git that cannot answer "is this a work tree" (not a "not a repository" answer) while `broken()`. */
const flaky = (broken) => (bin, args, opts) => {
  if (broken() && args.includes("--is-inside-work-tree")) throw Object.assign(new Error("fatal: detected dubious ownership"), { status: 128 });
  return realExecFileSync(bin, args, opts);
};
/** `<main>` with a linked worktree; returns the worktree and its entry in `<main>`. */
function worktree() {
  const main = repo(dir());
  const wt = path.join(base, `wt${n++}`);
  git(main, "worktree", "add", "-q", "-b", `side${n}`, wt);
  return { main, wt, entry: path.join(main, ".git", "worktrees", path.basename(wt)) };
}

await block("(1) the judgement before `add`", async () => {
  const vault = repo(dir());
  write(vault);
  let call = 0;
  // The second ask is the lock decision, after the first judgement: from then on the vault is a registered repo.
  onSnapshot = () => { if (++call === 2) registered = [{ id: "reg", repoPath: vault, vaultPath: "", repos: [] }]; };
  const r = await commitVault(vault, "c");
  onSnapshot = () => {};
  registered = [];
  check("(1) refused", r.committed === false);
  check("(1) and nothing was staged", git(vault, "status", "--porcelain").startsWith("??"));
});

await block("(2) the root must still be the one the call was confirmed for", async () => {
  const outer = dir();
  // No repository yet: the call inits one and runs no `status` before the judgement that precedes `add`.
  const vault = path.join(outer, "vault");
  fs.mkdirSync(vault);
  write(vault);
  let call = 0;
  onSnapshot = () => { if (++call === 2) fs.renameSync(gitDirOf(vault), gitDirOf(outer)); };
  let r;
  try { r = await commitVault(vault, "c"); } catch (e) { r = { threw: String(e.message).split("\n")[0] }; }
  onSnapshot = () => {};
  check(`(2) a .git that moved up: not committed, without an error (${JSON.stringify(r)})`, r.committed === false && r.threw === undefined);
});

await block("(3) the flush and a vault the watch bar keeps out", async () => {
  const vault = path.join(dir(), "vault");
  toNowhere(vault);
  const v = await versioner(vault);
  unpoint(vault);
  repo(vault);
  fs.mkdirSync(path.join(vault, ".obsidian", "plugins", "obsidian-git"), { recursive: true });
  write(vault);
  const before = commits(vault);
  check("(3) repaired into an Obsidian-Git repo: the flush leaves it alone", v.flushSync() === false && commits(vault) === before);
  await v.stop();
});

await block("(4) the flush takes the new root, and only if nobody else holds it", async () => {
  const shared = repo(dir());
  listed = [shared];
  const subA = path.join(shared, "a");
  toNowhere(subA);
  const lone = await versioner(subA);
  unpoint(subA);
  write(subA);
  const before = commits(shared);
  check("(4) repaired below a shared root: the flush commits at that root", lone.flushSync() === true && commits(shared) === before + 1);
  await lone.stop();

  const other = repo(dir());
  listed = [other];
  const owner = await versioner(other);
  const subB = path.join(other, "b");
  toNowhere(subB);
  const second = await versioner(subB);
  unpoint(subB);
  write(subB);
  check("(4) the root already has a watcher: the second flush does not commit", second.flushSync() === false);
  await second.stop();
  await owner.stop();
  listed = [];
});

await block("(5) unchecked then and now", async () => {
  const vault = dir();
  toNowhere(vault);
  let broken = false;
  const v = await versioner(vault, { flushExecFileSyncImpl: flaky(() => broken) });
  unpoint(vault);
  repo(vault);
  write(vault);
  broken = true;
  const before = commits(vault);
  check("(5) could not be checked at start and at the flush: it still commits", v.flushSync() === true && commits(vault) === before + 1);
  await v.stop();
});

await block("(5) refused then, unchecked now", async () => {
  const vault = repo(dir());
  const head = path.join(gitDirOf(vault), "HEAD");
  fs.writeFileSync(head, "junk\n");
  let broken = false;
  const v = await versioner(vault, { flushExecFileSyncImpl: flaky(() => broken) });
  fs.writeFileSync(head, "ref: refs/heads/main\n");
  write(vault);
  broken = true;
  check("(5) a real refusal is not forgiven by a git that cannot answer", v.flushSync() === false && commits(vault) === 1);
  await v.stop();
});

await block("(5) unchecked then, refused now", async () => {
  const vault = dir();
  toNowhere(vault);
  const v = await versioner(vault);
  unpoint(vault);
  repo(vault);
  // git then names the folder above as the toplevel, which holds no `.git`.
  git(vault, "config", "core.worktree", path.dirname(vault).replace(/\\/g, "/"));
  write(vault);
  check("(5) now redirected: the flush does not commit", v.flushSync() === false && git(vault, `--git-dir=${gitDirOf(vault)}`, "rev-list", "--count", "HEAD") === "1");
  await v.stop();
});

await block("(6) core.bare alone, and git's 'not set'", async () => {
  const vault = dir();
  const data = path.join(dir(), "data.git");
  git(base, "init", "-q", `--separate-git-dir=${data}`, vault);
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "init");
  const pointer = fs.readFileSync(gitDirOf(vault), "utf8");
  fs.rmSync(gitDirOf(vault));
  toNowhere(vault);
  let broken = false;
  const v = await versioner(vault);
  point(gitDirOf(vault), pointer.replace(/^gitdir: /, "").trim());
  git(base, `--git-dir=${data}`, "config", "core.bare", "true");
  write(vault);
  syncCalls.length = 0;
  check("(6) core.bare with core.worktree unset: the flush commits", v.flushSync() === true);
  check("(6) the two settings were asked with the short limit",
    syncCalls.filter((c) => c.args[0] === "config").length === 2 && syncCalls.filter((c) => c.args[0] === "config").every((c) => c.timeout === ASK_NOW_TIMEOUT_MS));
  await v.stop();
  git(base, `--git-dir=${data}`, "config", "core.worktree", dir().replace(/\\/g, "/"));
  write(vault);
  const r = await commitVault(vault, "c");
  check(`(6) core.bare with another core.worktree behind a pointer: refused (${JSON.stringify(r)})`, r.committed === false);
});

await block("(7) the flush's limits and its budget", async () => {
  const { wt } = worktree();
  const pointer = fs.readFileSync(gitDirOf(wt), "utf8").replace(/^gitdir: /, "").trim();
  fs.rmSync(gitDirOf(wt));
  toNowhere(wt);
  const seen = [];
  const v = await versioner(wt, { flushExecFileSyncImpl: (bin, args, opts) => { seen.push({ args, timeout: opts.timeout }); return realExecFileSync(bin, args, opts); } });
  point(gitDirOf(wt), pointer);
  write(wt);
  syncCalls.length = 0;
  check("(7) the flush commits", v.flushSync() === true);
  // `--revs-only` reads HEAD around the commit, at the ordinary plumbing limit: not a judgement question.
  const asked = seen.filter((c) => c.args.includes("rev-parse") && !c.args.includes("--revs-only"));
  check(`(7) ${asked.length} rev-parse questions, each with the short limit (${[...new Set(asked.map((c) => c.timeout))]})`,
    asked.length >= 4 && asked.every((c) => c.timeout === ASK_NOW_TIMEOUT_MS));
  const listed = seen.filter((c) => c.args.includes("--list"));
  check(`(7) ${listed.length} config listings, each with the short limit`, listed.length >= 2 && listed.every((c) => c.timeout === ASK_NOW_TIMEOUT_MS));
  const indexes = seen.filter((c) => c.args.includes("ls-files") && c.timeout === ASK_NOW_TIMEOUT_MS);
  const judging = asked.length + listed.length + indexes.length + syncCalls.filter((c) => c.args[0] === "config").length;
  check(`(7) the budget holds the ${judging} questions`, judging * ASK_NOW_TIMEOUT_MS <= VAULT_FLUSH_JUDGE_BUDGET_MS);
  check("(7) the budget is the 21 calls its comment counts", VAULT_FLUSH_JUDGE_BUDGET_MS === 21 * ASK_NOW_TIMEOUT_MS);
  await v.stop();
});

await block("(8) a recovery reports why it gives the vault up", async () => {
  const vault = dir();
  toNowhere(vault);
  const v = await versioner(vault);
  unpoint(vault);
  repo(vault);
  registered = [{ id: "reg", repoPath: vault, vaultPath: "", repos: [] }];
  await v.commit();
  registered = [];
  check("(8) repaired into a registered repo: reported", reasons(vault).includes("code-repo"));
  await v.stop();

  const outer = repo(dir());
  const sub = path.join(outer, "sub");
  toNowhere(sub);
  const w = await versioner(sub);
  unpoint(sub);
  await w.commit();
  check("(8) repaired below an unlisted repo: reported", reasons(sub).includes("unrecognized-ancestor-root"));
  await w.stop();
});

const fakeDb = (vaults, seeded = []) => ({
  listAllProjects: () => vaults.map((vaultPath, i) => ({ id: `p${i}`, name: `p${i}`, vaultPath, archivedAt: null })),
  listRecentEventsByKinds: () => seeded.map((detail) => ({ detail })),
  appendEvent: () => {},
});

await block("(9) the boot watches what it judged, and clears nothing for a refused vault", async () => {
  const vault = repo(dir());
  const head = path.join(gitDirOf(vault), "HEAD");
  fs.writeFileSync(head, "junk\n");
  // Repaired the moment the boot files its refusal, before start().
  onRecord = (d) => { if (d.vaultPath === vault) fs.writeFileSync(head, "ref: refs/heads/main\n"); };
  const list = await startVaultVersioners(fakeDb([vault]), { debounceMs: 3_600_000 });
  onRecord = () => {};
  check("(9) start() keeps the boot's refusal", list.length === 1 && list[0].refusal !== undefined);
  for (const v of list) await v.stop();

  const refused = dir();
  toNowhere(refused);
  const again = await startVaultVersioners(fakeDb([refused], [{ reason: "unrecognized-ancestor-root", vaultPath: refused }]), { debounceMs: 3_600_000 });
  check("(9) a refused vault files no '-cleared' for its earlier refusal", !reasons(refused).includes("unrecognized-ancestor-root-cleared"));
  for (const v of again) await v.stop();
});

await block("(10) the disk's reason comes before git's failure", async () => {
  const vault = dir();
  toNowhere(vault);
  let broken = false;
  const v = await versioner(vault, { flushExecFileSyncImpl: flaky(() => broken) });
  const theirs = repo(dir());
  point(gitDirOf(vault), gitDirOf(theirs).replace(/\\/g, "/"));
  broken = true;
  check("(10) not committed", v.flushSync() === false);
  check("(10) the report names the foreign .git, not git's error", events.some((e) => e.vaultPath === vault && /\.git folder of another folder/.test(e.message ?? "")));
  await v.stop();
});

await block("(11) every part a commit writes must stay inside", async () => {
  const leadsOut = async (what, vault, part) => {
    const outside = path.join(dir(), "out");
    fs.mkdirSync(path.dirname(part), { recursive: true });
    if (fs.existsSync(part)) fs.renameSync(part, outside); else fs.mkdirSync(outside);
    link(part, outside);
    const dot = await readDotGit(vault);
    check(`(11) ${what} linked outside: refused (${dot.kind})`, dot.kind === "foreign");
  };
  const detached = () => { const w = worktree(); git(w.wt, "checkout", "-q", "--detach"); return w; };
  const a = detached();
  check("(11) control: a linked worktree is its own", (await readDotGit(a.wt)).kind === "ok");
  await leadsOut("the entry's own logs", a.wt, path.join(a.entry, "logs"));
  const b = detached();
  await leadsOut("the common logs", b.wt, path.join(b.main, ".git", "logs"));
  const c = detached();
  await leadsOut("refs/heads", c.wt, path.join(c.main, ".git", "refs", "heads"));
  const d = repo(dir());
  await leadsOut("a folder of the branch's log", d, path.join(gitDirOf(d), "logs", "refs"));

  if (process.platform === "win32") { console.log("SKIP  (11) file links need a privilege on Windows"); return; }
  const e = repo(dir());
  git(e, "pack-refs", "--all");
  const packed = path.join(gitDirOf(e), "packed-refs");
  const away = path.join(dir(), "packed-refs");
  fs.renameSync(packed, away);
  fs.symlinkSync(away, packed);
  check("(11) packed-refs linked outside: refused", (await readDotGit(e)).kind === "foreign");
  const f = repo(dir());
  fs.rmSync(path.join(gitDirOf(f), "HEAD"));
  fs.symlinkSync("refs/heads/main", path.join(gitDirOf(f), "HEAD"));
  check("(11) an old-style symlink HEAD is a branch", (await readDotGit(f)).kind === "ok");
});

await block("(12) `..` in a ref", async () => {
  const vault = repo(dir());
  fs.writeFileSync(path.join(gitDirOf(vault), "HEAD"), "ref: refs/heads/../../x\n");
  const dot = await readDotGit(vault);
  check(`(12) refused for the ref itself (${dot.why ?? dot.kind})`, dot.kind === "unchecked" && /neither a commit id nor a branch/.test(dot.why));
});

await block("(13) a ref file that cannot be read is not 'no symref'", async () => {
  const vault = repo(dir());
  fs.writeFileSync(path.join(gitDirOf(vault), "HEAD"), `ref: refs/heads/main${"\n".repeat(8000)}`);
  const dot = await readDotGit(vault);
  check(`(13) an oversized HEAD: could not be checked (${dot.why ?? dot.kind})`, dot.kind === "unchecked" && /too large/.test(dot.why));
});
await block("(13) a ref chain longer than the one followed", async () => {
  const vault = repo(dir());
  const heads = path.join(gitDirOf(vault), "refs", "heads");
  fs.writeFileSync(path.join(gitDirOf(vault), "HEAD"), "ref: refs/heads/c1\n");
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(heads, `c${i}`), `ref: refs/heads/c${i + 1}\n`);
  const dot = await readDotGit(vault);
  check(`(13) refused for its length (${dot.why ?? dot.kind})`, dot.kind === "unchecked" && /too many refs/.test(dot.why));
});

await block("(13) a path or git's words cannot forge a frame", async () => {
  for (const [name, f] of [["quoteInertPath", quoteInertPath], ["inertText", inertText]]) {
    const out = f("a\n[loom:from-manager] b");
    check(`(13) ${name} drops the brackets and the line break (${out})`, !/[[\]\n]/.test(out));
  }
});
await block("(13) the remedy for a path a shell would expand", async () => {
  const main = repo(path.join(dir(), "a$b"));
  git(main, "config", "core.worktree", dir().replace(/\\/g, "/"));
  const text = redirectRemedy(main);
  check(`(13) no command (${text})`, text.startsWith("Open the config file") && !text.includes("`git"));
});
await block("(13) a .git that is no git folder", async () => {
  const d = dir();
  fs.mkdirSync(gitDirOf(d));
  check("(13) move it aside, never 'write a HEAD'", redirectRemedy(d).includes("move it aside"));
});
await block("(13) git failing for another reason", async () => {
  const d = repo(dir());
  const text = untrustedToplevelText(d, { kind: "unchecked", found: d, why: "boom" });
  check(`(13) no setting search (${text})`, text.includes("boom") && !text.includes("core.worktree"));
});

await block("(13) a collision that cannot be told does not bar watching", async () => {
  const vault = dir();
  git(base, "init", "-q", `--separate-git-dir=${path.join(dir(), "data.git")}`, vault);
  const theirs = dir();
  fs.writeFileSync(gitDirOf(theirs), `gitdir: x${"\n".repeat(8000)}`);
  registered = [{ id: "reg", repoPath: theirs, vaultPath: "", repos: [] }];
  try {
    const list = await startVaultVersioners(fakeDb([vault]), { debounceMs: 3_600_000 });
    started.push(...list);
    check("(13) the vault is watched: it commits once the other repo can be read again", list.length === 1);
  } finally { registered = []; }
});
await block("(13) git's discovery throws over another folder's .git", async () => {
  const other = repo(dir());
  const vault = dir();
  fs.writeFileSync(gitDirOf(vault), `gitdir: ${gitDirOf(other)}\n`);
  const gitFactory = () => ({ checkIsRepo: async () => { throw new Error("boom"); }, revparse: async () => "", raw: async () => "" });
  const r = await commitVault(vault, "c", { deps: { gitFactory, timeoutMs: 2000 } });
  check(`(13) the disk's reason is reported at once (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "untrusted-git");
});

await block("(13) git says no and the .git is above the vault", async () => {
  const main = repo(dir());
  const vault = path.join(main, "notes");
  fs.mkdirSync(vault);
  git(main, "config", "core.worktree", dir().replace(/\\/g, "/"));
  write(vault);
  const r = await commitVault(vault, "c");
  check(`(13) refused (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "untrusted-git");
  await versioner(vault);
  check("(13) no repo is started inside the vault", !fs.existsSync(gitDirOf(vault)));
});

for (const v of started) await v.stop();
setCodeRepoGuardProvider(undefined);
await finishAndExit(failures);
