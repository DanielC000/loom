// Card e96aebf2 — a RELATIVE `.git` pointer is resolved from the real folder that holds it, never from the folder
// as spelled: a Loom home reached through a junction must still be found, and a vault reached through one must
// still commit. Real git, throwaway folders; LOOM_HOME is itself a junction.
// Run after build: node test/git-toplevel-spelled.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-tls-home-");
const base = fs.realpathSync.native(mkdtempManaged("loom-tls-"));
// The home's real folder lies two levels deeper than its spelling, so `..` differs between the two.
const home = path.join(base, "super", "deep", "home");
fs.mkdirSync(home, { recursive: true });
process.env.LOOM_HOME = path.join(base, "home-link");
fs.symlinkSync(home, process.env.LOOM_HOME, "junction");
requireHermeticEnv();

const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { commitVault, setCodeRepoGuardProvider, VaultVersioner } = await import("../dist/vault/versioner.js");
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
function repo(d = dir()) {
  git(d, "init", "-q");
  write(d);
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const linkedOf = (main, at = path.join(base, `wt${n++}`)) => { git(main, "worktree", "add", "-q", "-b", `l${n++}`, at); return at; };
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));
const pointerOf = (work) => fs.readFileSync(path.join(work, ".git"), "utf8").replace(/^gitdir: /, "").trim();
/** `.git` pointer files are hidden on Windows, which node cannot open for writing: replace them. */
const repoint = (work, target) => { fs.rmSync(path.join(work, ".git"), { force: true }); fs.writeFileSync(path.join(work, ".git"), `gitdir: ${fwd(target)}\n`); };
const makeRelative = (work) => repoint(work, path.relative(fs.realpathSync.native(work), path.resolve(work, pointerOf(work))));
function pushOf(vault) {
  const bare = path.join(dir(), "remote.git");
  git(base, "init", "-q", "--bare", bare);
  git(vault, "remote", "add", `t${n}`, bare);
  const branch = git(vault, "symbolic-ref", "--short", "HEAD");
  git(vault, "config", `branch.${branch}.remote`, `t${n++}`);
  git(vault, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  return () => new GitWriter(vault).push();
}

setCodeRepoGuardProvider({ snapshot: () => [], sharedVaultRoots: () => [], recordEvent: () => {} });
console.warn = () => {};

async function judged(label, vault, expect) {
  const push = pushOf(vault);
  const flush = new VaultVersioner(vault, 3_600_000);
  await flush.start();
  let before = commits(vault);
  write(vault);
  const r = await commitVault(vault, "c");
  check(`${label}, commitVault: ${expect ? "commits" : "refused"} (${JSON.stringify(r)})`, commits(vault) === before + (expect ? 1 : 0));
  before = commits(vault);
  write(vault);
  const flushed = flush.flushSync();
  check(`${label}, the shutdown flush: ${expect ? "commits" : "refused"}`, flushed === expect && commits(vault) === before + (expect ? 1 : 0));
  const pushed = await push();
  check(`${label}, GitWriter.push: ${expect ? "pushes" : "refused"} (${pushed.ok ? "ok" : pushed.error})`, pushed.ok === expect);
  await flush.stop();
}
const freshHome = () => { fs.rmSync(path.join(base, "super"), { recursive: true, force: true }); fs.mkdirSync(home, { recursive: true }); };

for (const [spelling, rewrite] of Object.entries({ "a relative pointer": makeRelative, "an absolute pointer (control)": () => {} })) {
  await block(`the home a linked worktree with ${spelling}`, async () => {
    freshHome();
    const main = repo();
    linkedOf(main, home);
    rewrite(home);
    await judged(`the home a linked worktree, ${spelling}, from M's main checkout`, main, false);
    await judged(`the home a linked worktree, ${spelling}, from another worktree`, linkedOf(main), false);
  });
}

await block("the home a submodule", async () => {
  freshHome();
  const superRepo = repo(path.join(base, "super"));
  fs.rmSync(home, { recursive: true, force: true });
  git(superRepo, "submodule", "add", "-q", fwd(repo()), "deep/home");
  check("the submodule's own pointer is relative", !path.isAbsolute(pointerOf(home)));
  await judged("the home a submodule, from another worktree of it", linkedOf(home), false);
});
fs.rmSync(path.join(base, "super"), { recursive: true, force: true });
fs.mkdirSync(home, { recursive: true });

await block("a vault spelled through a junction", async () => {
  const real = path.join(base, "x", "y", "vault");
  fs.mkdirSync(path.dirname(real), { recursive: true });
  linkedOf(repo(), real);
  makeRelative(real);
  const link = path.join(base, `vault-link`);
  fs.symlinkSync(real, link, "junction");
  await judged("a vault spelled through a junction with a relative pointer of its own", link, true);
});

setCodeRepoGuardProvider(undefined);
await finishAndExit(failures);
