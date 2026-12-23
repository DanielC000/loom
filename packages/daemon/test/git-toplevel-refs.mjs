// Card e96aebf2 — a config that says the refs live elsewhere (`extensions.refStorage`, git 2.54+) is refused, a
// drive that comes back is seen by a later judgement, two drive letters are two folders, and the HEAD remedy
// counts only branch tips and guesses nothing. Real git, throwaway folders + LOOM_HOME. Run after build:
// node test/git-toplevel-refs.mjs
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-tlf-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlf-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

// Synchronous git children are counted, and the identity (`bigint` stat) of one path can be made to fail or be faked.
const realExecFileSync = childProcess.execFileSync;
let syncCalls = [];
childProcess.execFileSync = (bin, args, opts) => { syncCalls.push(args); return realExecFileSync(bin, args, opts); };
syncBuiltinESMExports();
const fold = (p) => (process.platform === "win32" ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
const gone = new Set();
let fake = () => false;
const realStat = fs.statSync;
fs.statSync = (p, o) => {
  if (o?.bigint && gone.has(fold(p))) throw Object.assign(new Error("gone for the test"), { code: "ENOENT" });
  if (o?.bigint && fake(String(p))) return { dev: 0n, ino: 5n };
  return realStat(p, o);
};
const realReal = fs.realpathSync.native;
fs.realpathSync.native = (p, ...rest) => (fake(String(p)) ? String(p) : realReal(p, ...rest));

const { commitVault, setCodeRepoGuardProvider, VaultVersioner } = await import("../dist/vault/versioner.js");
const { readDotGit, dotGitSteps, judgeNow, redirectRemedy, DiskView } = await import("../dist/git/toplevel.js");
const { stripRepoLocationEnv } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const git = (cwd, ...args) => realExecFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fwd = (p) => p.replace(/\\/g, "/");
let n = 0;
const dir = () => { const d = path.join(base, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
function firstCommit(d) {
  write(d);
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
}
function repo() {
  const d = dir();
  git(d, "init", "-q");
  firstCommit(d);
  return d;
}
const configOf = (d) => path.join(d, ".git", "config");

let registered = [];
let onSnapshot = () => {};
setCodeRepoGuardProvider({ snapshot: () => { onSnapshot(); return registered; }, sharedVaultRoots: () => [], recordEvent: () => {} });
const project = (repoPath) => ({ id: "reg", repoPath, vaultPath: "", repos: [] });

await block("(1) extensions.refStorage", async () => {
  const other = repo();
  const elsewhere = `file://${fwd(path.join(other, ".git")).replace(/^(?!\/)/, "/")}`;
  const cases = {
    "files://": `[extensions]\n\trefStorage = files://${fwd(other)}/.git\n`,
    "reftable://": `[extensions]\n\trefStorage = reftable://${fwd(other)}/.git\n`,
    "upper case": `[EXTENSIONS]\n\tREFSTORAGE = ${elsewhere}\n`,
    "an empty value": "[extensions]\n\trefStorage =\n",
    "a good value after a bad one": "[extensions]\n\trefStorage = files://x\n\trefStorage = files\n",
    "a config over the scan limit": `[extensions]\n\trefStorage = files://x\n${"# pad\n".repeat(60_000)}`,
  };
  for (const [name, text] of Object.entries(cases)) {
    const vault = repo();
    fs.appendFileSync(configOf(vault), text);
    const dot = await readDotGit(vault);
    check(`(1) ${name}: could not be checked (${dot.kind})`, dot.kind === "unchecked" && /refStorage/.test(dot.why));
    write(vault);
    check(`(1) ${name}: not committed`, (await commitVault(vault, "c")).committed === false);
  }
  for (const value of ["files", "reftable"]) {
    const vault = repo();
    fs.appendFileSync(configOf(vault), `[extensions]\n\trefStorage = ${value}\n`);
    syncCalls = [];
    check(`(1) control: ${value} is accepted`, judgeNow(dotGitSteps(vault)).kind === "ok");
    check(`(1) control: ${value} is asked of git`, syncCalls.length === 1 && syncCalls[0].includes("extensions.refStorage"));
  }
  const plain = repo();
  syncCalls = [];
  check("(1) an ordinary vault: accepted, and no git child is started for it", judgeNow(dotGitSteps(plain)).kind === "ok" && syncCalls.length === 0);

  const env = { GIT_REFERENCE_BACKEND: "files://x", KEEP: "1" };
  stripRepoLocationEnv(env);
  check("(1) GIT_REFERENCE_BACKEND is stripped with the other repo-location variables", !("GIT_REFERENCE_BACKEND" in env) && env.KEEP === "1");

  const [major, minor] = /(\d+)\.(\d+)/.exec(git(base, "--version")).slice(1).map(Number);
  if (major < 2 || (major === 2 && minor < 54)) {
    console.log(`SKIP  (1) the run with a git that follows refStorage: needs 2.54, this is ${major}.${minor}`);
    return;
  }
  const vault = repo();
  git(vault, "config", "core.repositoryformatversion", "1");
  git(vault, "config", "extensions.refStorage", `files://${fwd(other)}/.git`);
  const before = git(other, "rev-parse", "main");
  write(vault);
  check("(1) real git: not committed", (await commitVault(vault, "c")).committed === false);
  check("(1) real git: the other repo's branch did not move", git(other, "rev-parse", "main") === before);
});

await block("(2) a registered repo that comes back between two judgements", async () => {
  // The vault's `.git` leads to the registered repo's own separate git data.
  const work = dir();
  const data = path.join(dir(), "data.git");
  git(base, "init", "-q", `--separate-git-dir=${data}`, work);
  firstCommit(work);
  const vault = dir();
  fs.writeFileSync(path.join(vault, ".git"), `gitdir: ${fwd(data)}\n`);
  registered = [project(work)];
  const top = fold(path.parse(work).root);
  const before = git(base, `--git-dir=${data}`, "rev-parse", "main");
  const status = () => git(vault, "status", "--porcelain");

  write(vault);
  let call = 0;
  onSnapshot = () => { if (++call === 1) gone.add(top); else if (call === 3) gone.clear(); };
  const r = await commitVault(vault, "c");
  onSnapshot = () => {};
  gone.clear();
  check(`(2) commitVault refuses once it is back (${JSON.stringify(r)})`, r.committed === false && git(base, `--git-dir=${data}`, "rev-parse", "main") === before);
  check("(2) and nothing was staged", /^\?\?/m.test(status()) && !/^A/m.test(status()));

  const v = new VaultVersioner(vault, 3_600_000, undefined, {
    flushExecFileSyncImpl: (bin, args, opts) => { if (args.includes("add")) gone.clear(); return realExecFileSync(bin, args, opts); },
  });
  await v.start();
  gone.add(top);
  const flushed = v.flushSync();
  gone.clear();
  check("(2) the shutdown flush refuses once it is back", flushed === false && git(base, `--git-dir=${data}`, "rev-parse", "main") === before);
  await v.stop();
  registered = [];
});

await block("(3) two drive letters", async () => {
  if (process.platform !== "win32") { console.log("SKIP  (3) drive letters are win32 only"); return; }
  fake = (p) => /^(y:|z:|\\\\nohost)/i.test(p);
  const look = new DiskView();
  check("(3) the same file id on two drive letters: different", look.compare("Y:\\a", "Z:\\a") === "different" && look.sameFile("Y:\\a", "Z:\\a") === "different");
  check("(3) nor is one inside the other", look.atOrUnder("Y:\\a\\b", "Z:\\a") === false);
  check("(3) control: a share spelling and a drive letter stay compared by identity", look.compare("Y:\\a", "\\\\nohost\\share\\a") === "same");
  check("(3) control: one drive stays compared by identity", look.compare("Y:\\a", "Y:\\b") === "same");
  fake = () => false;
});

const command = (text) => /Run `(node -e .*)`\.$/.exec(text)?.[1];
const junkHead = (d) => fs.writeFileSync(path.join(d, ".git", "HEAD"), "junk\n");

await block("(4) the HEAD remedy", async () => {
  const packed = repo();
  git(packed, "branch", "a\u00a0b");
  git(packed, "pack-refs", "--all");
  junkHead(packed);
  check("(4) a packed branch with a no-break space is listed", redirectRemedy(packed).includes("a\u00a0b"));

  const unlogged = repo();
  fs.rmSync(path.join(unlogged, ".git", "logs", "HEAD"));
  junkHead(unlogged);
  const guess = redirectRemedy(unlogged);
  check("(4) no HEAD log: called a guess, with no ready command", /is a guess/.test(guess) && command(guess) === undefined);

  // HEAD last stood on a commit the branch once held and no longer does.
  const vault = repo();
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "two");
  const sha = git(vault, "rev-parse", "HEAD");
  git(vault, "checkout", "-q", "--detach");
  git(vault, "branch", "-f", "main", `${sha}~1`);
  junkHead(vault);
  const text = redirectRemedy(vault);
  check("(4) a commit only a branch's log names is in no branch", text.includes(sha) && /in no branch yet/.test(text) && command(text) === undefined);
});

setCodeRepoGuardProvider(undefined);
await finishAndExit(failures);
