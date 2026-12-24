// Card e96aebf2 — a REGISTERED repo that cannot be read (a drive that is not there) must not stop vaults from
// committing; a vault whose OWN side cannot be read still does not commit; the collision check asks a dead root
// once per commit and each shared folder once per judgement (file calls are counted, never timed); and a branch
// name with a character git allows (a no-break space) is a branch. Real git, throwaway folders + LOOM_HOME.
// Run after build: node test/git-toplevel-unplugged.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlu-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlu-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

// Every stat and real-path call, before anything that reads files is imported. `deny` makes the IDENTITY of one
// path unreadable (its `bigint` stat only, so the walk for `.git` and git itself still see it).
const calls = [];
const deny = new Set();
const fold = (p) => (process.platform === "win32" ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
const watch = (owner, key) => {
  const real = owner[key];
  const wrapped = function (p, ...rest) {
    calls.push([key, fold(p)]);
    if (key === "statSync" && rest[0]?.bigint && deny.has(fold(p))) throw Object.assign(new Error("denied by the test"), { code: "EACCES" });
    return real.call(this, p, ...rest);
  };
  owner[key] = Object.assign(wrapped, real);
};
for (const key of ["statSync", "lstatSync", "existsSync"]) watch(fs, key);
watch(fs.realpathSync, "native");

const { commitVault, setCodeRepoGuardProvider, VaultVersioner } = await import("../dist/vault/versioner.js");
const { readDotGit } = await import("../dist/git/toplevel.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const block = async (name, fn) => {
  try { await fn(); } catch (e) { check(`${name}: ran to the end (${String(e?.message ?? e).split("\n")[0]})`, false); }
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
const dir = (...tag) => { const d = path.join(base, ...tag, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
function repo(d) {
  git(d, "init", "-q");
  fs.writeFileSync(path.join(d, "f.txt"), "x\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "init");
  return d;
}
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));

/** A path nothing can be asked about: on Windows a drive that is not there, elsewhere a folder below a file. */
function unplugged() {
  if (process.platform !== "win32") {
    const file = path.join(dir(), "a-file");
    fs.writeFileSync(file, "x");
    return path.join(file, "work");
  }
  const letter = "QRSTUVWXYZ".split("").find((l) => !fs.existsSync(`${l}:\\`));
  if (!letter) throw new Error("no unused drive letter");
  return `${letter}:\\work`;
}

let registered = [];
const events = [];
setCodeRepoGuardProvider({ snapshot: () => registered, sharedVaultRoots: () => [], recordEvent: (d) => events.push(d) });
const project = (repoPath, id = "reg") => ({ id, repoPath, vaultPath: "", repos: [] });

/** One commitVault of a fresh note; the calls it made are left in `calls`. */
async function commit(vault) {
  write(vault);
  calls.length = 0;
  return commitVault(vault, "c");
}

await block("(1) a registered repo that is not there", async () => {
  const gone = unplugged();
  registered = [project(path.join(gone, "repo"))];
  const vault = repo(dir());
  const r = await commit(vault);
  check(`(1) commitVault commits (${JSON.stringify(r)})`, r.committed === true);
  const v = new VaultVersioner(vault, 3_600_000);
  await v.start();
  write(vault);
  check("(1) the shutdown flush commits", v.flushSync() === true);
  await v.stop();
  check("(1) no refusal was filed", events.length === 0);
  const apart = dir();
  git(base, "init", "-q", `--separate-git-dir=${path.join(dir(), "data.git")}`, apart);
  check("(1) a repo that is not there stops nobody, git data lying elsewhere included", (await commit(apart)).committed === true);
});

await block("(2) control: the readable repo the vault contains is still refused", async () => {
  const vault = repo(dir());
  const inside = path.join(vault, "code");
  fs.mkdirSync(inside);
  repo(inside);
  registered = [project(path.join(unplugged(), "repo"), "gone"), project(inside)];
  const r = await commit(vault);
  check("(2) refused as a collision", r.committed === false && r.blockedReason === "code-repo-collision");
});

await block("(3) the vault's own side cannot be read", async () => {
  registered = [project(repo(dir()))];
  const vault = repo(dir());
  const before = commits(vault);
  deny.add(fold(vault));
  try {
    const r = await commit(vault);
    check(`(3) not committed (${JSON.stringify(r)})`, r.committed === false && commits(vault) === before);
  } finally { deny.clear(); }
  check("(3) control: readable again, it commits", (await commit(vault)).committed === true);
});

await block("(4) Loom's home cannot be compared", async () => {
  repo(home);
  registered = [];
  const vault = repo(dir());
  const apart = dir();
  git(base, "init", "-q", `--separate-git-dir=${path.join(dir(), "data.git")}`, apart);
  deny.add(fold(path.join(home, ".git")));
  try {
    check("(4) git data lying elsewhere: not committed", (await commit(apart)).committed === false);
    check("(4) an ordinary vault cannot be the home's repo and commits", (await commit(vault)).committed === true);
  } finally { deny.clear(); }
  check("(4) control: readable again, it commits", (await commit(apart)).committed === true);
});

await block("(4b) a registered repo that is there but cannot be identified", async () => {
  const theirs = repo(dir());
  registered = [project(theirs)];
  const apart = dir();
  git(base, "init", "-q", `--separate-git-dir=${path.join(dir(), "data.git")}`, apart);
  const vault = repo(dir());
  deny.add(fold(theirs));
  try {
    const r = await commit(apart);
    check(`(4b) git data lying elsewhere: not committed, it is not 'gone' (${JSON.stringify(r)})`, r.committed === false);
    check("(4b) an ordinary vault still commits", (await commit(vault)).committed === true);
  } finally { deny.clear(); registered = []; }
});

await block("(4c) an owner that cannot be asked is not another owner", async () => {
  const superRepo = repo(dir());
  git(superRepo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo(dir()).replace(/\\/g, "/"), "sub");
  git(superRepo, "config", "-f", path.join(superRepo, ".git", "modules", "sub", "config"), "core.worktree", unplugged().replace(/\\/g, "/"));
  const sub = await readDotGit(path.join(superRepo, "sub"));
  check(`(4c) submodule data whose work tree cannot be asked: not accepted (${sub.why ?? sub.kind})`, sub.kind === "unchecked");
  const main = repo(dir());
  const at = path.join(base, `linked${n++}`);
  git(main, "worktree", "add", "-q", "-b", "m", at);
  fs.writeFileSync(path.join(main, ".git", "worktrees", path.basename(at), "gitdir"), `${path.join(unplugged(), ".git").replace(/\\/g, "/")}\n`);
  const moved = await readDotGit(at);
  check(`(4c) a back pointer that cannot be asked: nothing is claimed about whose data it is (${moved.why ?? moved.kind})`, moved.kind === "unchecked");
});

await block("(4d) git's work tree cannot be compared with the folder", async () => {
  registered = [];
  const outer = repo(dir());
  const vault = path.join(outer, "vault");
  fs.mkdirSync(vault);
  repo(vault);
  git(vault, "config", "core.worktree", "../..");
  deny.add(fold(outer));
  try {
    const r = await commit(vault);
    check(`(4d) could not be checked, never taken for this folder's (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "untrusted-git");
  } finally { deny.clear(); }
});

await block("(5) a dead root is asked once per commit", async () => {
  const gone = unplugged();
  registered = [1, 2, 3].map((i) => project(path.join(gone, `repo${i}`), `s${i}`));
  const vault = repo(dir());
  check("(5) commits", (await commit(vault)).committed === true);
  const under = calls.filter(([, p]) => p === fold(gone) || p.startsWith(fold(gone) + path.sep) || (process.platform === "win32" && p.startsWith(fold(gone).slice(0, 3))));
  // One drive: one call in all. Below a file every candidate shares the root "/", so each costs its own: its
  // identity, then the stat that says why there is none.
  const most = process.platform === "win32" ? 1 : 2 * registered.length;
  check(`(5) ${under.length} file calls under it, at most ${most}: ${under.map((c) => c.join(" ")).join(" | ")}`, under.length >= 1 && under.length <= most);
});

await block("(6) folders the registered repos share are asked per judgement, not per repo", async () => {
  const shared = dir("w", "a", "b", "c");
  const make = (count) => Array.from({ length: count }, (_, i) => {
    const d = path.join(shared, `r${n++}`);
    fs.mkdirSync(d);
    git(d, "init", "-q");
    return project(d, `m${i}`);
  });
  const vault = repo(dir());
  const asked = async (list) => {
    registered = list;
    check("(6) commits", (await commit(vault)).committed === true);
    const count = (p) => calls.filter(([k, q]) => k === "statSync" && q === fold(p)).length;
    return { shared: count(shared), vault: count(vault) };
  };
  // A vault's first commit of the day also packs it, which looks at its folder again: spend that before counting.
  await asked([]);
  const one = await asked(make(1));
  const ten = await asked(make(10));
  check(`(6) the shared folder: ${one.shared} stats with 1 repo, ${ten.shared} with 10`, one.shared >= 1 && ten.shared === one.shared);
  check(`(6) the vault's own folder: ${one.vault} stats with 1 repo, ${ten.vault} with 10`, ten.vault === one.vault);
});

await block("(7) a branch name with a no-break space", async () => {
  registered = [];
  const vault = repo(dir());
  const branch = "notes\u00a0main";
  git(vault, "checkout", "-q", "-b", branch);
  const r = await commit(vault);
  check(`(7) commits (${JSON.stringify(r)})`, r.committed === true && git(vault, "rev-parse", "--abbrev-ref", "HEAD") === branch);
  fs.writeFileSync(path.join(vault, ".git", "HEAD"), "ref: refs/heads/two words\n");
  check("(7) control: a space, which git refuses in a name, is refused", (await commit(vault)).committed === false);
});

await finishAndExit(failures);
