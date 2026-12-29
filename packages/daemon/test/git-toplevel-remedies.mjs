// Card e96aebf2 — an `objects` folder linked into Loom's home is refused (a plain folder elsewhere is not), and
// the HEAD remedy never hands out a command that would lose work: not with a branch name a shell would change,
// not when HEAD last stood on a commit no branch holds; a linked worktree with a lost HEAD gets the remedy too.
// Real git, throwaway folders + LOOM_HOME. Run after build: node test/git-toplevel-remedies.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { simpleGit } from "simple-git";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlm-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlm-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { commitVault, setCodeRepoGuardProvider } = await import("../dist/vault/versioner.js");
const { redirectRemedy, lostWorktreeHead } = await import("../dist/git/toplevel.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
const dir = () => { const d = path.join(base, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
function repo(d) {
  git(d, "init", "-q");
  fs.writeFileSync(path.join(d, "f.txt"), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const link = (from, to) => fs.symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");

const said = [];
const warn = console.warn;
console.warn = (...a) => { said.push(a.join(" ")); warn(...a); };
setCodeRepoGuardProvider({ snapshot: () => [], sharedVaultRoots: () => [], recordEvent: () => {} });
const commit = async (vault) => { write(vault); said.length = 0; return commitVault(vault, "c"); };

/** Move the vault's `objects` to `to` and link it back. */
function moveObjects(vault, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(path.join(vault, ".git", "objects"), to);
  link(path.join(vault, ".git", "objects"), to);
}

await block("(1) objects linked into Loom's home", async () => {
  const vault = repo(dir());
  moveObjects(vault, path.join(home, "store"));
  const before = fs.readdirSync(path.join(home, "store")).length;
  const r = await commit(vault);
  check(`(1) refused (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "untrusted-git");
  check("(1) nothing was written into the home", fs.readdirSync(path.join(home, "store")).length === before);
  const other = repo(dir());
  moveObjects(other, path.join(dir(), "store"));
  check("(1) control: a plain folder elsewhere commits", (await commit(other)).committed === true);
});

const command = (text) => /Run `(node -e .*)`\.$/.exec(text)?.[1];

await block("(2) a listed branch name a shell would change", async () => {
  for (const name of ["a$b", "it's", "a`b"]) {
    const vault = repo(dir());
    git(vault, "branch", name);
    fs.writeFileSync(path.join(vault, ".git", "HEAD"), "junk\n");
    const text = redirectRemedy(vault);
    check(`(2) ${name}: by hand, no command`, /by hand/.test(text) && command(text) === undefined);
  }
  const vault = repo(dir());
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), "junk\n");
  check("(2) control: a plain name gets the command", command(redirectRemedy(vault))?.includes("refs/heads/main") === true);
});

await block("(3) a linked worktree whose HEAD is lost", async () => {
  for (const [how, lose] of [["missing", (head) => fs.rmSync(head)], ["damaged", (head) => fs.writeFileSync(head, "junk\n")]]) {
    const main = repo(dir());
    const vault = path.join(base, `wt${n++}`);
    git(main, "worktree", "add", "-q", "-b", "side", vault);
    const entry = path.join(main, ".git", "worktrees", path.basename(vault));
    lose(path.join(entry, "HEAD"));
    const r = await commit(vault);
    check(`(3) ${how}: refused`, r.committed === false && r.blockedReason === "untrusted-git");
    const told = said.join("\n");
    check(`(3) ${how}: the warning carries the HEAD remedy`, /has no usable HEAD/.test(told) && /refs\/heads\/<branch>/.test(told));
    const cmd = command(lostWorktreeHead(vault) ?? "");
    if (cmd) execSync(cmd.replace("<branch>", "side"), { cwd: base, stdio: "pipe" });
    check(`(3) ${how}: the command repairs it, and it commits on side`, !!cmd && (await commit(vault)).committed === true && git(vault, "rev-parse", "--abbrev-ref", "HEAD") === "side");
  }
  const main = repo(dir());
  const vault = path.join(base, `wt${n++}`);
  git(main, "worktree", "add", "-q", "-b", "side", vault);
  const entry = path.join(main, ".git", "worktrees", path.basename(vault));
  fs.writeFileSync(path.join(entry, "gitdir"), `${path.join(dir(), ".git")}\n`);
  fs.rmSync(path.join(entry, "HEAD"));
  check("(3) control: another worktree's entry gets no command to write into it", lostWorktreeHead(vault) === null);
});

// git 2.55 or later says other words for a gitfile whose git dir it refuses ("gitfile does not point to a valid
// repository: <.git file>"; up to 2.54 "not a git repository: <dir>"). Injected, so it runs on any git.
await block("(3n) a lost HEAD, in a newer git's words", async () => {
  const newerGit = (dir) => Object.assign(simpleGit(dir), {
    checkIsRepo: () => Promise.reject(new Error(`fatal: gitfile does not point to a valid repository: ${path.join(dir, ".git")}`)),
  });
  const newerCommit = async (vault) => { write(vault); said.length = 0; return commitVault(vault, "c", { deps: { gitFactory: newerGit } }); };
  for (const [how, lose] of [["missing", (head) => fs.rmSync(head)], ["damaged", (head) => fs.writeFileSync(head, "junk\n")]]) {
    const main = repo(dir());
    const vault = path.join(base, `wt${n++}`);
    git(main, "worktree", "add", "-q", "-b", "side", vault);
    lose(path.join(main, ".git", "worktrees", path.basename(vault), "HEAD"));
    const r = await newerCommit(vault);
    check(`(3n) ${how}: refused`, r.committed === false && r.blockedReason === "untrusted-git");
    const told = said.join("\n");
    check(`(3n) ${how}: the warning carries the HEAD remedy`, /has no usable HEAD/.test(told) && /refs\/heads\/<branch>/.test(told));
  }
  const sound = repo(dir());
  const r = await newerCommit(sound);
  check("(3n) control: a sound repo git threw about gets no remedy and no commit", r.committed === false && !/has no usable HEAD/.test(said.join("\n")));
});

await block("(4) HEAD last stood on a commit no branch holds", async () => {
  const vault = repo(dir());
  git(vault, "checkout", "-q", "--detach");
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "on no branch");
  const sha = git(vault, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), "junk\n");
  const text = redirectRemedy(vault);
  check("(4) names the commit and says it is in no branch", text.includes(sha) && /in no branch yet/.test(text));
  check("(4) hands out no command", command(text) === undefined && !/refs\/heads\//.test(text));
  // Follow the whole text: the id into HEAD by hand, then the step it names.
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), `${/on commit ([0-9a-f]{40})/.exec(text)?.[1]}\n`);
  const step = /run `git ([^`]+)` in the work tree/.exec(text)?.[1];
  if (step) git(vault, ...step.replace("<name>", "kept").split(" "));
  check("(4) following it leaves HEAD on a new branch at that commit", git(vault, "rev-parse", "--abbrev-ref", "HEAD") === "kept" && git(vault, "rev-parse", "HEAD") === sha);
  check("(4) and the next vault commit is on that branch", (await commit(vault)).committed === true && git(vault, "rev-parse", "kept~1") === sha);
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), "junk\n");
  check("(4) control: once a branch holds it, the branches are offered", /kept/.test(redirectRemedy(vault)) && command(redirectRemedy(vault)) !== undefined);
  const tip = repo(dir());
  git(tip, "checkout", "-q", "--detach");
  fs.writeFileSync(path.join(tip, ".git", "HEAD"), "junk\n");
  check("(4) control: detached at a branch's tip gets the command", command(redirectRemedy(tip)) !== undefined);
});

await block("(5) more branches than are listed", async () => {
  const vault = repo(dir());
  for (let i = 0; i < 25; i++) git(vault, "branch", `b${String(i).padStart(2, "0")}`);
  git(vault, "checkout", "-q", "-b", "zz-mine");
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "mine");
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), "junk\n");
  const text = redirectRemedy(vault);
  check("(5) the branch that ends where HEAD stood is listed first", /It holds the branches "zz-mine", /.test(text) && / and more\. /.test(text));
});

console.warn = warn;
await finishAndExit(failures);
