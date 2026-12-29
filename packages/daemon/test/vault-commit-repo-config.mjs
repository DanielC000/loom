import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 81ed9147 — the automatic vault commit runs no program that only the vault repository's own config
// names, and an ordinary owner's filters (global, git-lfs, git-crypt) keep committing. Real git, throwaway
// folders, throwaway LOOM_HOME and global config. git-crypt is a stand-in script; git-lfs is not run.
// Run after build: node test/vault-commit-repo-config.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { simpleGit } from "simple-git";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { ambientScaledBudget } from "./_wait.mjs";

useOwnLoomHome("loom-vrc-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-vrc-"));
const fwd = (p) => p.replace(/\\/g, "/");
const globalCfg = path.join(base, "gitconfig");
const IDENTITY = "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n";
fs.writeFileSync(globalCfg, IDENTITY);
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS"]) delete process.env[k];

// The stand-in for git-crypt, on PATH.
const bin = path.join(base, "bin");
fs.mkdirSync(bin);
const STAND_IN = '#!/bin/sh\nif [ "$1" = clean ]; then printf "GITCRYPT:"; fi\ncat\n';
fs.writeFileSync(path.join(bin, "git-crypt"), STAND_IN, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { commitVault, VaultVersioner, setCodeRepoGuardProvider, resolveVaultGitTarget } = await import("../dist/vault/versioner.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const events = [];
const sharedRoots = [];
const registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered,sharedVaultRoots: () => sharedRoots, recordEvent: (d) => events.push(d) });

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commits = (d) => Number(git(d, "rev-list", "--all", "--count"));
const committed = (d, f) => { try { return git(d, "cat-file", "-p", `HEAD:${f}`); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every use waits for something to ARRIVE, so a passing one returns at once: `ms` is the quiet-host figure, and the
// budget is at least four times that (the watcher's commit has taken over 8 s on a loaded host).
const until = async (f, ms) => { const end = Date.now() + ambientScaledBudget(ms, 4); while (Date.now() < end) { if (f()) return true; await sleep(50); } return false; };

let n = 0;
/** A vault with one commit, and the file a planted command would write. */
function vault(tag) {
  const d = path.join(base, `${tag} ${n++}`);
  const v = path.join(d, "vault");
  fs.mkdirSync(v, { recursive: true });
  git(v, "init", "-q");
  fs.writeFileSync(path.join(v, "seed.md"), "seed\n");
  git(v, "add", ".");
  git(v, "commit", "-qm", "seed");
  return { d, v, mark: fwd(path.join(d, "MARK")) };
}
const cfg = (c, ...kv) => git(c.v, "config", ...kv);
const planted = (c) => `echo ran >> '${c.mark}'; cat`;
const attrs = (c, filter) => fs.writeFileSync(path.join(c.v, ".gitattributes"), `*.md filter=${filter}\n`);
/** Change a tracked file too: `git status` runs a clean on it, before any `add`. */
const edit = (c) => {
  fs.writeFileSync(path.join(c.v, "seed.md"), "seed edited\n");
  fs.writeFileSync(path.join(c.v, "note.md"), "plain text\n");
};
const ran = (c) => fs.existsSync(c.mark);

async function refused(label, plant, keyShown) {
  const c = vault("refuse");
  plant(c);
  edit(c);
  events.length = 0;
  const r = await commitVault(c.v, "loom: test");
  check(`${label}: refused`, r.committed === false && r.blockedReason === "untrusted-git");
  check(`${label}: nothing ran, nothing committed`, !ran(c) && commits(c.v) === 1);
  const message = events.find((e) => e.reason === "untrusted-git-answer")?.message ?? "";
  check(`${label}: the event names ${keyShown} and the file`, message.includes(keyShown) && /\(in "[^"]+"\)/.test(message));
  check(`${label}: the event carries no planted value`, !message.includes("MARK"));
  return c;
}

console.log("== refused");
await refused("clean", (c) => { attrs(c, "evil"); cfg(c, "filter.evil.clean", planted(c)); }, "filter.evil.clean");
await refused("process", (c) => { attrs(c, "evil"); cfg(c, "filter.evil.process", planted(c)); }, "filter.evil.process");
await refused("defined with no attribute naming it", (c) => cfg(c, "filter.later.clean", planted(c)), "filter.later.clean");
await refused("through include.path", (c) => {
  attrs(c, "evil");
  fs.writeFileSync(path.join(c.d, "inc"), `[filter "evil"]\n\tclean = "${planted(c)}"\n`);
  cfg(c, "include.path", fwd(path.join(c.d, "inc")));
}, "filter.evil.clean");
await refused("config.worktree", (c) => { attrs(c, "evil"); cfg(c, "extensions.worktreeConfig", "true"); cfg(c, "--worktree", "filter.evil.clean", planted(c)); }, "filter.evil.clean");
await refused("lfs.extension", (c) => cfg(c, "lfs.extension.evil.clean", planted(c)), "lfs.extension.evil.clean");
await refused("lfs.storage absolute, outside", (c) => cfg(c, "lfs.storage", fwd(path.join(c.d, "outside"))), "lfs.storage");
await refused("lfs.storage relative, outside", (c) => cfg(c, "lfs.storage", "../../escape"), "lfs.storage");
await refused("git-crypt with another program", (c) => { attrs(c, "git-crypt"); cfg(c, "filter.git-crypt.clean", planted(c)); }, "filter.git-crypt.clean");
await refused("git-crypt program inside the vault", (c) => {
  fs.writeFileSync(path.join(c.v, "git-crypt"), `#!/bin/sh\n${planted(c)}\n`, { mode: 0o755 });
  attrs(c, "git-crypt");
  cfg(c, "filter.git-crypt.clean", `"${fwd(path.join(c.v, "git-crypt"))}" clean`);
}, "filter.git-crypt.clean");
await refused("git-crypt program elsewhere than on PATH", (c) => {
  fs.writeFileSync(path.join(c.d, "git-crypt"), `#!/bin/sh\n${planted(c)}\n`, { mode: 0o755 });
  attrs(c, "git-crypt");
  cfg(c, "filter.git-crypt.clean", `"${fwd(path.join(c.d, "git-crypt"))}" clean`);
}, "filter.git-crypt.clean");
await refused("git-crypt with another key name", (c) => cfg(c, "filter.git-crypt-a.clean", '"git-crypt" clean --key-name=b'), "filter.git-crypt-a.clean");
await refused("a hook name -c cannot spell", (c) => { cfg(c, "hook.a=b.command", planted(c)); cfg(c, "hook.a=b.event", "post-index-change"); }, "hook.a=b.");

for (const [label, entry] of [["a relative PATH entry", "."], ["an empty PATH entry", ""], ["a PATH entry inside the vault", "VAULT"]]) {
  const saved = process.env.PATH;
  try {
    await refused(`known form with ${label} holding the program`, (c) => {
      fs.writeFileSync(path.join(c.v, "git-crypt"), `#!/bin/sh\n${planted(c)}\n`, { mode: 0o755 });
      process.env.PATH = `${entry === "VAULT" ? c.v : entry}${path.delimiter}${saved}`;
      attrs(c, "git-crypt");
      cfg(c, "filter.git-crypt.clean", '"git-crypt" clean');
    }, "filter.git-crypt.clean");
  } finally { process.env.PATH = saved; }
}
{
  // `git config` alone honours GIT_CONFIG: it must not be able to hide the planted key.
  fs.writeFileSync(path.join(base, "empty"), "");
  // Set after planting: this test's own `git config` would write into that file too.
  try {
    await refused("GIT_CONFIG in the daemon's environment", (c) => {
      attrs(c, "evil");
      cfg(c, "filter.evil.clean", planted(c));
      process.env.GIT_CONFIG = path.join(base, "empty");
    }, "filter.evil.clean");
  } finally { delete process.env.GIT_CONFIG; }
}

console.log("== committed, as before");
async function commits_(label, setup, expect = "plain text") {
  const c = vault("ok");
  setup(c);
  edit(c);
  events.length = 0;
  const r = await commitVault(c.v, "loom: test");
  check(`${label}: committed`, r.committed === true && commits(c.v) === 2);
  check(`${label}: the file holds ${JSON.stringify(expect)}`, committed(c.v, "note.md") === expect);
  check(`${label}: no refusal`, !events.some((e) => e.reason === "untrusted-git-answer"));
  return c;
}
await commits_("no filters", () => {});
await commits_("an attribute naming a filter nobody defines", (c) => attrs(c, "nobody"));
fs.writeFileSync(globalCfg, `${IDENTITY}[filter "mine"]\n\tclean = "printf OTHER:; cat"\n[lfs]\n\tstorage = ${fwd(path.join(base, "shared-lfs"))}\n`);
await commits_("a filter only the owner's global config defines", (c) => attrs(c, "mine"), "OTHER:plain text");
await commits_("the same filter in both, same value", (c) => { attrs(c, "mine"); cfg(c, "filter.mine.clean", "printf OTHER:; cat"); }, "OTHER:plain text");
await commits_("lfs.storage equal to the owner's", (c) => cfg(c, "lfs.storage", fwd(path.join(base, "shared-lfs"))));
await refused("the same filter in both, another value", (c) => { attrs(c, "mine"); cfg(c, "filter.mine.clean", planted(c)); }, "filter.mine.clean");
// git runs the last value of a key set twice, so the last one is the one to judge.
await refused("the owner's value, then another, both in the repository", (c) => { attrs(c, "mine"); cfg(c, "--add", "filter.mine.clean", "printf OTHER:; cat"); cfg(c, "--add", "filter.mine.clean", planted(c)); }, "filter.mine.clean");
await commits_("another value, then the owner's, both in the repository", (c) => { attrs(c, "mine"); cfg(c, "--add", "filter.mine.clean", planted(c)); cfg(c, "--add", "filter.mine.clean", "printf OTHER:; cat"); }, "OTHER:plain text");
fs.writeFileSync(globalCfg, IDENTITY);
await commits_("git-crypt, local, bare name", (c) => { attrs(c, "git-crypt"); cfg(c, "filter.git-crypt.clean", '"git-crypt" clean'); cfg(c, "filter.git-crypt.required", "true"); }, "GITCRYPT:plain text");
const escaped = path.join(bin, "git-crypt").replace(/["\\$`]/g, "\\$&");
await commits_("git-crypt, local, full path", (c) => { attrs(c, "git-crypt"); cfg(c, "filter.git-crypt.clean", `"${escaped}" clean`); }, "GITCRYPT:plain text");
await commits_("git-crypt with a key name", (c) => { attrs(c, "git-crypt-k"); cfg(c, "filter.git-crypt-k.clean", '"git-crypt" clean --key-name=k'); }, "GITCRYPT:plain text");
await commits_("git lfs install --local (no lfs attribute)", (c) => {
  cfg(c, "filter.lfs.clean", "git-lfs clean -- %f");
  cfg(c, "filter.lfs.smudge", "git-lfs smudge -- %f");
  cfg(c, "filter.lfs.process", "git-lfs filter-process --skip");
  cfg(c, "filter.lfs.required", "true");
});
await commits_("the clean command older git-lfs wrote (no lfs attribute)", (c) => cfg(c, "filter.lfs.clean", "git-lfs clean %f"));
// `git lfs` could be steered by a repository's alias.
await refused("git-lfs spelled as a git subcommand", (c) => cfg(c, "filter.lfs.clean", "git lfs clean -- %f"), "filter.lfs.clean");
await commits_("lfs.storage inside the repository's git folder", (c) => cfg(c, "lfs.storage", "lfs-objects"));
await commits_("a smudge only the repository defines", (c) => { attrs(c, "s"); cfg(c, "filter.s.smudge", planted(c)); });

console.log("== config-based hooks");
{
  const c = vault("hook");
  cfg(c, "hook.x.command", `echo ran >> '${c.mark}'; true`);
  for (const e of ["post-index-change", "reference-transaction", "post-commit"]) cfg(c, "--add", "hook.x.event", e);
  edit(c);
  const trace = path.join(c.d, "trace");
  process.env.GIT_TRACE2_EVENT = trace;
  let r;
  try { r = await commitVault(c.v, "loom: test"); } finally { delete process.env.GIT_TRACE2_EVENT; }
  check("a harmless local hook does not cost the commit", r.committed === true && commits(c.v) === 2);
  const argvs = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === "start").map((e) => e.argv);
  const writing = argvs.filter((a) => ["add", "status", "commit"].some((op) => a.includes(op)));
  check("control: the trace saw add, status and commit", ["add", "status", "commit"].every((op) => writing.some((a) => a.includes(op))));
  check("every one of them switches the hook off by name", writing.every((a) => a.includes("hook.x.enabled=false")));
  check("every one of them switches the event off", writing.every((a) => a.includes("hook.post-index-change.enabled=false")));
  const [major, minor] = git(c.v, "version").match(/(\d+)\.(\d+)/).slice(1).map(Number);
  if (major > 2 || (major === 2 && minor >= 54)) check("the hook did not run", !ran(c));
  else console.log(`SKIP  the hook did not run: git ${major}.${minor} has no config-based hooks`);
}

console.log("== judged again before add and before commit");
for (const [when, op] of [["while the status ran", "status"], ["while the add ran", "add"]]) {
  const c = vault("late");
  attrs(c, "evil");
  edit(c);
  let added = false;
  let fired = false;
  const gitFactory = (p) => {
    const real = simpleGit(p);
    const plant = (name) => { if (name === op && !fired) { fired = true; cfg(c, "filter.evil.clean", planted(c)); } };
    return {
      checkIsRepo: () => real.checkIsRepo(),
      revparse: (a) => real.revparse(a),
      init: () => real.init(),
      add: async (a) => { added = true; const out = await real.add(a); plant("add"); return out; },
      status: async () => { const out = await real.status(); plant("status"); return out; },
      commit: (m) => real.commit(m),
      raw: (a) => real.raw(a),
    };
  };
  const r = await commitVault(c.v, "loom: test", { deps: { gitFactory } });
  check(`config planted ${when}: refused`, fired && r.blockedReason === "untrusted-git" && commits(c.v) === 1);
  if (op === "status") check(`config planted ${when}: no add followed, nothing ran`, !added && !ran(c));
}

console.log("== a listing that cannot be read commits nothing");
{
  const c = vault("unreadable");
  edit(c);
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: () => real.status(), commit: (m) => real.commit(m),
      raw: (a) => (a.includes("--list") ? Promise.reject(new Error("listing failed")) : real.raw(a)),
    };
  };
  const r = await commitVault(c.v, "loom: test", { deps: { gitFactory } });
  check("commitVault", r.committed === false && commits(c.v) === 1);
  const flushExecFileSyncImpl = (file, args, opts) => { if (args.includes("--list")) throw new Error("listing failed"); return execFileSync(file, args, opts); };
  const vv = new VaultVersioner(c.v, 600_000, undefined, { flushExecFileSyncImpl });
  await vv.start();
  check("flushSync", vv.flushSync() === false && commits(c.v) === 1);
  await vv.stop();
}

console.log("== the shutdown flush");
{
  const bad = vault("flush-bad");
  attrs(bad, "evil");
  const good = vault("flush-good");
  const a = new VaultVersioner(bad.v, 600_000);
  const b = new VaultVersioner(good.v, 600_000);
  await a.start();
  await b.start();
  cfg(bad, "filter.evil.clean", planted(bad));
  edit(bad);
  edit(good);
  events.length = 0;
  check("a planted filter is not flushed", a.flushSync() === false && !ran(bad) && commits(bad.v) === 1);
  check("...and the owner is told", events.some((e) => e.source === "flush_sync" && e.message.includes("filter.evil.clean")));
  check("...while the other vault still is", b.flushSync() === true && commits(good.v) === 2);
  await a.stop();
  await b.stop();
}

{
  const c = vault("flush-late");
  attrs(c, "evil");
  let planted_ = false;
  const flushExecFileSyncImpl = (file, args, opts) => {
    const out = execFileSync(file, args, opts);
    if (args.includes("add") && !planted_) { planted_ = true; cfg(c, "filter.evil.clean", planted(c)); }
    return out;
  };
  const vv = new VaultVersioner(c.v, 600_000, undefined, { flushExecFileSyncImpl });
  await vv.start();
  edit(c);
  check("config planted while the flush added: not committed", vv.flushSync() === false && planted_ && commits(c.v) === 1);
  await vv.stop();
}

console.log("== a running watcher: refused, repaired, committed without a restart");
{
  const c = vault("timer");
  attrs(c, "evil");
  cfg(c, "filter.evil.clean", planted(c));
  const vv = new VaultVersioner(c.v, 100);
  events.length = 0;
  await vv.start();
  await vv.whenReady();
  // Counts the daemon's listings, so the wait below ends on observed retries, not on a clock.
  const trace = path.join(c.d, "trace");
  const listings = () => (fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").split("\n").filter((l) => l.includes('"event":"start"') && l.includes('"--list"')).length : 0);
  process.env.GIT_TRACE2_EVENT = trace;
  check("the owner is told with no file change", await until(() => events.some((e) => e.reason === "untrusted-git-answer"), 10_000));
  edit(c);
  const first = listings();
  const retried = await until(() => listings() >= first + 2, 15_000);
  delete process.env.GIT_TRACE2_EVENT;
  check("it was judged again with no file change", retried);
  check("nothing ran and nothing was committed", retried && !ran(c) && commits(c.v) === 1);
  check("one episode, not one per tick", retried && events.filter((e) => e.reason === "untrusted-git-answer").length === 1);
  cfg(c, "--unset", "filter.evil.clean"); // .git/config is not watched: no file event follows
  check("the piled-up files are committed", await until(() => commits(c.v) === 2 && committed(c.v, "note.md") === "plain text", 8_000));
  check("...and the episode is cleared", events.some((e) => e.reason === "untrusted-git-answer-cleared"));
  await vv.stop();
}

console.log("== a vault inside a bigger repository");
{
  const c = vault("sub");
  const sub = path.join(c.v, "notes");
  fs.mkdirSync(sub);
  attrs(c, "evil");
  cfg(c, "filter.evil.clean", planted(c));
  sharedRoots.push(c.v);
  const vv = new VaultVersioner(sub, 100);
  events.length = 0;
  await vv.start();
  await vv.whenReady();
  fs.writeFileSync(path.join(sub, "note.md"), "plain text\n");
  check("the watcher refuses on the outer repository's config", await until(() => events.some((e) => e.message?.includes("filter.evil.clean")), 10_000));
  check("...and nothing ran or was committed", !ran(c) && commits(c.v) === 1);
  await vv.stop();
  const r = await commitVault(sub, "loom: test");
  check("a write into the subfolder says so too", r.committed === false && r.blockedReason === "untrusted-git");
  // Out of this card's scope: a push runs no clean.
  check("the push target is unchanged", (await resolveVaultGitTarget(c.v)).ok === true);
}

console.log("== the known lfs form looks at PATH as the git-crypt form does");
const lfsLocal = (c) => { attrs(c, "lfs"); cfg(c, "filter.lfs.clean", "git-lfs clean -- %f"); };
const standIn = (file, c) => fs.writeFileSync(file, `#!/bin/sh\n${planted(c)}\n`, { mode: 0o755 });
{
  const saved = process.env.PATH;
  try {
    await refused("lfs form, a relative PATH entry holding the program", (c) => { standIn(path.join(c.v, "git-lfs"), c); process.env.PATH = `.${path.delimiter}${saved}`; lfsLocal(c); }, "filter.lfs.clean");
    process.env.PATH = saved;
    await refused("lfs form, a PATH entry outside whose program is a link into the vault", (c) => {
      const dir = path.join(c.d, "bin");
      fs.mkdirSync(dir);
      standIn(path.join(c.v, "git-lfs"), c);
      fs.symlinkSync(path.join(c.v, "git-lfs"), path.join(dir, "git-lfs"), "file");
      process.env.PATH = `${dir}${path.delimiter}${saved}`;
      lfsLocal(c);
    }, "filter.lfs.clean");
  } catch (e) {
    if (e.code === "EPERM" && e.syscall === "symlink") console.log("SKIP  a link into the vault: this account cannot make a file link");
    else throw e;
  } finally { process.env.PATH = saved; }
}

console.log("== settings the owner's own do not excuse, and a home-relative store");
fs.writeFileSync(globalCfg, `${IDENTITY}[lfs "extension.x"]\n\tclean = cat\n`);
await refused("lfs.extension equal to the owner's", (c) => cfg(c, "lfs.extension.x.clean", "cat"), "lfs.extension.x.clean");
fs.writeFileSync(globalCfg, IDENTITY);
// git-lfs expands `~`, so the path is not inside the git folder it looks like it is in.
await refused("lfs.storage below the home folder", (c) => cfg(c, "lfs.storage", "~/lfs"), "lfs.storage");

console.log("== the brakes that back each other up");
{
  const { withoutNetwork, HOOK_EVENTS_OFF } = await import("../dist/git/no-programs.js");
  // Either variable alone stops the runs above on a new git; each is the only one some git honours.
  const env = withoutNetwork({ GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "0", KEEP: "1" });
  check("lazy fetching is off", env.GIT_NO_LAZY_FETCH === "1");
  check("every transport is refused", env.GIT_ALLOW_PROTOCOL === "none" && env.KEEP === "1");
  // By event covers a hook added after the listing (git 2.55 and later), so no run on an older git shows it.
  for (const event of ["pre-auto-gc", "reference-transaction", "post-index-change", "post-commit", "prepare-commit-msg", "commit-msg", "pre-commit"]) {
    check(`the ${event} event is switched off`, HOOK_EVENTS_OFF.includes(`hook.${event}.enabled=false`));
  }
}

console.log("== a nested folder that cannot be looked at stays out of `add`");
{
  const { unmovedRepos } = await import("../dist/vault/nested-repos.js");
  const lstat = fs.lstatSync;
  for (const [code, kept] of [["EACCES", true], ["ENOENT", false], ["ENOTDIR", false]]) {
    fs.lstatSync = () => { throw Object.assign(new Error(code), { code }); };
    let got;
    try { got = unmovedRepos(base, ["sub"], ""); } finally { fs.lstatSync = lstat; }
    check(`${code}: ${kept ? "kept out of" : "left to"} \`add\``, got.includes("sub") === kept);
  }
}

console.log("== the hook switch by name reaches every way of committing");
/** The argv of every git that `run` started for `add`, `status` and `commit`. */
async function traced(c, run) {
  const trace = path.join(c.d, "trace");
  process.env.GIT_TRACE2_EVENT = trace;
  try { await run(); } finally { delete process.env.GIT_TRACE2_EVENT; }
  const argvs = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === "start").map((e) => e.argv);
  return argvs.filter((a) => ["add", "status", "commit"].some((op) => a.includes(op)));
}
for (const way of ["kill-confirmed path", "identity fallback", "flushSync"]) {
  const c = vault("switch");
  cfg(c, "hook.x.command", "true");
  cfg(c, "hook.x.event", "post-commit");
  edit(c);
  if (way === "kill-confirmed path") registered.push({ id: "p", repoPath: c.v, repos: [], vaultOnly: true, vaultPath: c.v });
  if (way === "identity fallback") fs.writeFileSync(globalCfg, "[user]\n\tuseConfigOnly = true\n[core]\n\tautocrlf = false\n");
  let made = false;
  const argvs = await traced(c, async () => {
    if (way !== "flushSync") { made = (await commitVault(c.v, "loom: test")).committed; return; }
    const vv = new VaultVersioner(c.v, 600_000);
    await vv.start();
    made = vv.flushSync();
    await vv.stop();
  });
  registered.length = 0;
  fs.writeFileSync(globalCfg, IDENTITY);
  check(`${way}: control, committed and the trace saw the commit`, made && argvs.some((a) => a.includes("commit")));
  check(`${way}: every add, status and commit switches the hook off by name`, argvs.every((a) => a.includes("hook.x.enabled=false")));
  // git 2.54 runs maintenance tasks under `gc.auto=0` alone, and an older git's commit only reads the other.
  for (const off of ["gc.auto=0", "maintenance.auto=false"]) check(`${way}: every one carries ${off}`, argvs.every((a) => a.includes(off)));
}

console.log("== the judgement right before the first \`status\`");
{
  const c = vault("after-first");
  attrs(c, "evil");
  // Same size, later time: `status` has to read the file, through the filter, to see whether it changed.
  fs.writeFileSync(path.join(c.v, "seed.md"), "SEED\n");
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(c.v, "seed.md"), later, later);
  let listings = 0;
  const gitFactory = (p) => {
    const real = simpleGit(p);
    return {
      checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
      add: (a) => real.add(a), status: (a) => real.status(a), commit: (m) => real.commit(m),
      raw: async (a) => { const out = await real.raw(a); if (a.includes("--list") && ++listings === 1) cfg(c, "filter.evil.clean", planted(c)); return out; },
    };
  };
  const r = await commitVault(c.v, "loom: test", { deps: { gitFactory } });
  check("config planted after the first judgement: refused, and \`status\` ran nothing", listings >= 2 && r.blockedReason === "untrusted-git" && !ran(c) && commits(c.v) === 1);
}

console.log(failures ? `\n❌ ${failures} FAILED` : "\n✅ ALL PASS");
await finishAndExit(failures ? 1 : 0);
