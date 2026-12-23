// Card e96aebf2 — text planted in a vault's `.git` (a ref chain, a second spelling of a registered repo's git
// dir, a pointer swapped mid-commit) must not get a commit into another repo: through commitVault, the timer
// and the shutdown flush, with the registered repo's refs compared before and after. Real git, throwaway
// folders + LOOM_HOME. Threat model: docs/decisions/e96aebf2-*.md. Run after build: node test/git-toplevel-bypass.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = useOwnLoomHome("loom-tlb-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlb-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { commitVault, setCodeRepoGuardProvider, VaultVersioner, OPERATIONAL_HOME_GIT_WRITE_ERROR } = await import("../dist/vault/versioner.js");
const { readDotGit } = await import("../dist/git/toplevel.js");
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
const refsOf = (gitDir) => git(base, `--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname) %(objectname)");
const commits = (d, ref = "HEAD") => Number(git(d, "rev-list", "--count", ref));
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** `.git` pointer files are hidden on Windows, which node cannot open for writing: replace them. */
const point = (file, gitDir) => { fs.rmSync(file, { force: true }); fs.writeFileSync(file, `gitdir: ${gitDir}\n`); };
/** The same folder through the machine's own administrative share, or `null` where that is not reachable. */
const viaShare = (p) => {
  if (process.platform !== "win32") return null;
  const share = `//localhost/${p[0]}$${fwd(p).slice(2)}`;
  return fs.existsSync(share) ? share : null;
};

const events = [];
let registered = [];
let onSnapshot = () => {};
setCodeRepoGuardProvider({ snapshot: () => { onSnapshot(); return registered; }, sharedVaultRoots: () => [], recordEvent: (d) => events.push(d) });
const project = (repoPath) => ({ id: "reg", repoPath, vaultPath: "", repos: [] });

/** Run `scenario` through each of the three writers; each must leave the registered repo's refs alone. */
async function threeWays(name, make, { swapOnAdd = false } = {}) {
  const run = async (way, fn) => {
    await block(`${name}, ${way}`, async () => {
      const s = make(dir("case"));
      registered = s.repoPath ? [project(s.repoPath)] : [];
      const before = refsOf(s.repoGitDir);
      write(s.vault);
      try { await fn(s); } finally { onSnapshot = () => {}; }
      check(`${name}, ${way}: the registered repo's refs did not change`, refsOf(s.repoGitDir) === before);
    });
  };
  const armSwap = (s) => { if (s.swap) onSnapshot = () => { onSnapshot = () => {}; s.swap(); }; };
  await run("commitVault", async (s) => {
    armSwap(s);
    const r = await commitVault(s.vault, "c");
    check(`${name}, commitVault: refused`, r.committed === false);
  });
  await run("the timer", async (s) => {
    const v = new VaultVersioner(s.vault, 3_600_000);
    await v.start();
    armSwap(s);
    await v.commit();
    await v.stop();
  });
  await run("flushSync", async (s) => {
    // A swap has to come after the flush's own first checks: just before its `add`, so the add and the commit
    // would both land in the other repo.
    const flushExecFileSyncImpl = (bin, args, opts) => {
      if (swapOnAdd && args.includes("add")) s.swap();
      return execFileSync(bin, args, opts);
    };
    const v = new VaultVersioner(s.vault, 3_600_000, undefined, { flushExecFileSyncImpl });
    await v.start();
    check(`${name}, flushSync: refused`, v.flushSync() === false);
    await v.stop();
  });
}

// (1) A ref file two steps down that names a file in the registered repo.
await threeWays("a ref chain that leaves refs/", (d) => {
  const reg = repo(path.join(d, "reg"));
  const vault = repo(path.join(d, "vault"));
  fs.writeFileSync(path.join(gitDirOf(vault), "HEAD"), "ref: refs/heads/a\n");
  fs.writeFileSync(path.join(gitDirOf(vault), "refs", "heads", "a"), "ref: ../../reg/.git/refs/heads/planted\n");
  return { vault, repoPath: reg, repoGitDir: gitDirOf(reg) };
});

// (2) The same behind a per-worktree ref, which lives below the git dir and not the common dir.
await threeWays("a per-worktree ref", (d) => {
  const reg = repo(path.join(d, "reg"));
  const main = repo(path.join(d, "main"));
  const vault = path.join(d, "vault");
  git(main, "worktree", "add", "-q", vault);
  const own = path.join(gitDirOf(main), "worktrees", "vault");
  fs.mkdirSync(path.join(own, "refs", "worktree"), { recursive: true });
  fs.writeFileSync(path.join(own, "HEAD"), "ref: refs/worktree/w\n");
  fs.writeFileSync(path.join(own, "refs", "worktree", "w"), "ref: ../../reg/.git/refs/heads/planted\n");
  return { vault, repoPath: reg, repoGitDir: gitDirOf(reg) };
});

/** A registered repo with a separate git dir, and a vault with its own. */
function separate(d) {
  const reg = path.join(d, "reg");
  const vault = path.join(d, "vault");
  fs.mkdirSync(reg);
  fs.mkdirSync(vault);
  const repoGitDir = path.join(d, "reg-data.git");
  git(reg, "init", "-q", `--separate-git-dir=${repoGitDir}`);
  write(reg);
  git(reg, "add", ".");
  git(reg, "commit", "-qm", "init");
  git(vault, "init", "-q", `--separate-git-dir=${path.join(d, "vault-data.git")}`);
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "init");
  return { vault, repoPath: reg, repoGitDir };
}

// (3) A second spelling of the registered repo's git dir, which no path text matches.
if (viaShare(base)) {
  await threeWays("a share spelling of the registered git dir", (d) => {
    const s = separate(d);
    point(gitDirOf(s.vault), viaShare(s.repoGitDir));
    return s;
  });
} else console.log("SKIP  (3) no administrative share of this drive");

// (4) The pointer is swapped after the first ownership check.
await threeWays("a pointer swapped mid-commit", (d) => {
  const s = separate(d);
  return { ...s, swap: () => point(gitDirOf(s.vault), fwd(s.repoGitDir)) };
}, { swapOnAdd: true });

registered = [];

// (5) The HEAD rule itself: a commit id or a branch below refs/heads, at every step.
await block("(5) HEAD shapes", async () => {
  const vault = repo(path.join(dir("shape"), "vault"));
  const head = path.join(gitDirOf(vault), "HEAD");
  const alias = path.join(gitDirOf(vault), "refs", "heads", "alias");
  for (const text of ["ref: x/main", "ref: refs/worktree/w", "ref: refs/bisect/bad", "ref:", "ref: refs/heads/a b", "ref: refs/heads/../x", "ref: refs/heads/alias junk", "junk"]) {
    fs.writeFileSync(head, `${text}\n`);
    check(`(5) HEAD "${text}" is 'could not be checked'`, (await readDotGit(vault)).kind === "unchecked");
  }
  fs.writeFileSync(head, "ref: refs/heads/alias\n");
  for (const text of ["ref: x/main", "ref: refs/remotes/o/main", "junk"]) {
    fs.writeFileSync(alias, `${text}\n`);
    check(`(5) a chain step "${text}" is 'could not be checked'`, (await readDotGit(vault)).kind === "unchecked");
  }
  fs.writeFileSync(head, "ref: refs/heads/.invalid\n");
  check("(5) the reftable stub stays accepted", (await readDotGit(vault)).kind === "ok");
});

// (6) Ordinary layouts still commit.
async function commitsInto(name, vault, where, ref = "HEAD") {
  const before = commits(where, ref);
  write(vault);
  const r = await commitVault(vault, "c");
  check(`(6) ${name}: commits`, r.committed === true && commits(where, ref) === before + 1);
}
await block("(6) an alias main -> master", async () => {
  const vault = repo(path.join(dir("alias"), "vault"), "-b", "master");
  git(vault, "symbolic-ref", "refs/heads/main", "refs/heads/master");
  git(vault, "symbolic-ref", "HEAD", "refs/heads/main");
  await commitsInto("an alias main -> master", vault, vault, "refs/heads/master");
});
await block("(6) a detached HEAD", async () => {
  const vault = repo(path.join(dir("detached"), "vault"));
  git(vault, "checkout", "-q", "--detach");
  await commitsInto("a detached HEAD", vault, vault);
});
await block("(6) an unborn branch", async () => {
  const vault = path.join(dir("unborn"), "vault");
  fs.mkdirSync(vault);
  git(vault, "init", "-q");
  write(vault);
  check("(6) an unborn branch: commits", (await commitVault(vault, "c")).committed === true && commits(vault) === 1);
});
await block("(6) a linked worktree", async () => {
  const d = dir("linked");
  const main = repo(path.join(d, "main"));
  const vault = path.join(d, "vault");
  git(main, "worktree", "add", "-q", vault);
  await commitsInto("a linked worktree", vault, vault);
});
await block("(6) a submodule", async () => {
  const d = dir("sub");
  const source = repo(path.join(d, "source"));
  const parent = repo(path.join(d, "parent"));
  git(parent, "submodule", "add", "-q", fwd(source), "vault");
  git(parent, "commit", "-qm", "sub");
  const vault = path.join(parent, "vault");
  await commitsInto("a submodule", vault, vault);
});
await block("(6) a mapped drive", async () => {
  if (!viaShare(base)) { console.log("SKIP  (6) no administrative share of this drive"); return; }
  const letter = [..."TUWXY"].find((l) => !fs.existsSync(`${l}:\\`));
  if (!letter || spawnSync("net", ["use", `${letter}:`, `\\\\localhost\\${base[0]}$`, "/persistent:no"]).status !== 0) { console.log("SKIP  (6) could not map a drive"); return; }
  try {
    const real = repo(path.join(dir("mapped"), "vault"));
    const vault = `${letter}:${real.slice(2)}`;
    registered = [project(repo(path.join(dir("mapped-reg"), "reg")))];
    // commitVault already skips a root that resolves to a share (card 70ce37f5), before and after this card:
    // the control is that nothing here calls such a vault someone else's.
    write(vault);
    const r = await commitVault(vault, "c");
    check("(6) a vault on a mapped drive, its own repo: not refused", r.blockedReason === undefined && (await readDotGit(vault)).kind === "ok");
    check("(6) a vault on a mapped drive: the operational guard lets it through", (await new GitWriter(vault).commit("x")).ok === true && commits(real) === 2);
  } finally {
    registered = [];
    spawnSync("net", ["use", `${letter}:`, "/delete", "/y"]);
  }
});

// (9) A reftable `tables.list` naming another repo's table: git's compaction would delete that table.
const reftable = spawnSync("git", ["init", "-q", "--ref-format=reftable", dir("probe")]).status === 0;
if (!reftable) console.log("SKIP  (9) this git has no reftable");
const tablesOf = (gitDir) => fs.readFileSync(path.join(gitDir, "reftable", "tables.list"), "utf8").split("\n").filter(Boolean);
for (const way of reftable ? ["commitVault", "the timer", "flushSync"] : []) {
  await block(`(9) a foreign table, ${way}`, async () => {
    const d = dir("table");
    const reg = repo(path.join(d, "reg"), "--ref-format=reftable");
    const vault = repo(path.join(d, "vault"), "--ref-format=reftable");
    const theirs = tablesOf(gitDirOf(reg)).map((t) => path.join(gitDirOf(reg), "reftable", t));
    fs.appendFileSync(path.join(gitDirOf(vault), "reftable", "tables.list"),
      theirs.map((t) => `${fwd(path.relative(path.join(gitDirOf(vault), "reftable"), t))}\n`).join(""));
    fs.writeFileSync(path.join(gitDirOf(vault), "objects", "info", "alternates"), `${fwd(path.join(gitDirOf(reg), "objects"))}\n`);
    registered = [project(reg)];
    const before = refsOf(gitDirOf(reg));
    const v = way === "commitVault" ? null : new VaultVersioner(vault, 3_600_000);
    await v?.start();
    for (let i = 0; i < 4; i++) {
      write(vault);
      if (way === "commitVault") await commitVault(vault, "c");
      else if (way === "the timer") await v.commit();
      else v.flushSync();
    }
    await v?.stop();
    check(`(9) a foreign table, ${way}: the other repo keeps its table files`, theirs.every((t) => fs.existsSync(t)));
    check(`(9) a foreign table, ${way}: and its refs`, theirs.every((t) => fs.existsSync(t)) && refsOf(gitDirOf(reg)) === before);
    registered = [];
  });
}
if (reftable) {
  await block("(9) ordinary reftable", async () => {
    const vault = repo(path.join(dir("rt"), "vault"), "--ref-format=reftable");
    let all = true;
    for (let i = 0; i < 12; i++) { write(vault); all &&= (await commitVault(vault, "c")).committed === true; }
    check("(9) an ordinary reftable vault keeps committing, compaction included", all && commits(vault) === 13 && tablesOf(gitDirOf(vault)).length < 12);
    const linked = path.join(dir("rt"), "linked");
    git(vault, "worktree", "add", "-q", linked);
    check("(9) control: its linked worktree is accepted", (await readDotGit(linked)).kind === "ok");
    const list = path.join(gitDirOf(vault), "worktrees", "linked", "reftable", "tables.list");
    for (const line of ["../x.ref", "sub/x.ref", "sub\\x.ref", "C:x.ref", ".."]) {
      const good = fs.readFileSync(list);
      fs.appendFileSync(list, `${line}\n`);
      check(`(9) a linked worktree's table line "${line}" is 'could not be checked'`, (await readDotGit(linked)).kind === "unchecked");
      fs.writeFileSync(list, good);
    }
  });
}

// (10) Loom's own home repo is no registered project, and counts like one. A throwaway LOOM_HOME only.
/** A vault whose `.git` leads into the home's repo, which `homeShape` creates. */
const HOMES = {
  "a separate git dir": (d) => {
    const data = path.join(d, "home-data.git");
    fs.rmSync(gitDirOf(home), { recursive: true, force: true });
    git(home, "init", "-q", `--separate-git-dir=${data}`);
    git(home, "commit", "-q", "--allow-empty", "-m", "init");
    const vault = path.join(d, "vault");
    fs.mkdirSync(vault);
    point(gitDirOf(vault), fwd(data));
    return { vault, repoGitDir: data };
  },
  "a linked worktree": (d) => {
    fs.rmSync(gitDirOf(home), { recursive: true, force: true });
    git(home, "init", "-q");
    git(home, "commit", "-q", "--allow-empty", "-m", "init");
    const vault = path.join(d, "vault");
    git(home, "worktree", "add", "-q", vault);
    return { vault, repoGitDir: gitDirOf(home) };
  },
};
for (const [shape, make] of Object.entries(HOMES)) {
  await threeWays(`the home repo through ${shape}`, make);
  await block(`(10) the operational guard, ${shape}`, async () => {
    const s = make(dir("homeguard"));
    write(s.vault);
    const before = refsOf(s.repoGitDir);
    const spelled = viaShare(s.repoGitDir);
    if (shape === "a separate git dir" && spelled) point(gitDirOf(s.vault), spelled);
    const commit = await new GitWriter(s.vault).commit("x");
    const push = await new GitWriter(s.vault).push();
    check(`(10) the operational guard, ${shape}: commit and push are refused`,
      commit.ok === false && commit.error === OPERATIONAL_HOME_GIT_WRITE_ERROR && push.ok === false && push.error === OPERATIONAL_HOME_GIT_WRITE_ERROR);
    check(`(10) the operational guard, ${shape}: the home repo did not move`, refsOf(s.repoGitDir) === before);
  });
}
fs.rmSync(gitDirOf(home), { recursive: true, force: true });

// (11) A share spelling that cannot be resolved is "could not be checked", not "a different folder".
await block("(11) an unresolvable share spelling", async () => {
  if (process.platform !== "win32") { console.log("SKIP  (11) UNC spellings are win32 only"); return; }
  const { compareOnDisk } = await import("../dist/git/toplevel.js");
  check("(11) a share that does not exist is 'unknown'", compareOnDisk("\\\\localhost\\no-such-share-loom\\x", base) === "unknown");
});

// (7) An identity that cannot be read on the VAULT's side is "could not be checked", not "a different folder";
// on a registered repo's side it counts as different, so one unreadable repo does not stop every vault.
await block("(7) no file identity", async () => {
  const s = separate(dir("noid"));
  registered = [project(s.repoPath)];
  const realStat = fs.statSync;
  let blind = (p) => p.includes("reg-data.git");
  fs.statSync = (p, o) => {
    const st = realStat(p, o);
    if (o?.bigint && blind(path.resolve(String(p)))) st.ino = 0n;
    return st;
  };
  events.length = 0;
  try {
    const untouched = refsOf(s.repoGitDir);
    const own = repo(dir("noid-own"));
    write(own);
    check("(7) a registered repo with no readable identity: a separate vault still commits", (await commitVault(own, "c")).committed === true);
    check("(7) and that repo did not move", refsOf(s.repoGitDir) === untouched);
    // The collision check holds the lock key, which is lowercased on Windows.
    blind = (p) => p.toLowerCase().startsWith(own.toLowerCase());
    write(own);
    const first = await commitVault(own, "c");
    check("(7) the vault's own side with no identity: nothing committed", first.committed === false);
    check("(7) no collision is claimed", events.every((e) => !e.collidesWithRepoPath));
    for (let i = 0; i < 5; i++) await commitVault(own, "c");
    check("(7) lasting, it is one visible 'could not be checked'", events.length === 1 && events[0].reason === "untrusted-git-answer");
  } finally { fs.statSync = realStat; registered = []; }
});

// (8) The operational-home guard sees through a share spelling, and refuses what it cannot compare.
await block("(8) the operational-home guard", async () => {
  repo(home);
  const work = path.join(dir("guard"), "work");
  fs.mkdirSync(work);
  write(work);
  const before = refsOf(gitDirOf(home));
  if (viaShare(home)) {
    point(gitDirOf(work), viaShare(gitDirOf(home)));
    const r = await new GitWriter(work).commit("x");
    check("(8) a share spelling of Loom's own repo is refused", r.ok === false && r.error === OPERATIONAL_HOME_GIT_WRITE_ERROR);
    check("(8) and it did not move", refsOf(gitDirOf(home)) === before);
  } else console.log("SKIP  (8) no administrative share of this drive");
  const plain = repo(path.join(dir("guard"), "plain"));
  write(plain);
  const realStat = fs.statSync;
  fs.statSync = (p, o) => {
    const st = realStat(p, o);
    if (o?.bigint && path.resolve(String(p)) === plain) st.ino = 0n;
    return st;
  };
  try {
    const r = await new GitWriter(plain).commit("x");
    check("(8) a repo that cannot be compared with Loom's home is refused", r.ok === false && /could not verify/.test(r.error));
  } finally { fs.statSync = realStat; }
});

await sleep(0);
setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
