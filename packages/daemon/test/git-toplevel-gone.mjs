// Card e96aebf2 — a STALE registered project (or Loom home) whose `.git` points at a target that is not there is
// nobody's repo: it must not stop a vault whose git data lies elsewhere. One that cannot be READ still does, and
// a vault's OWN pointer to nowhere still refuses. Real git, throwaway folders + LOOM_HOME.
// Run after build: node test/git-toplevel-gone.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const home = fs.realpathSync.native(useOwnLoomHome("loom-tlg-home-"));
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlg-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n[safe]\n\tdirectory = *\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

// "Read right denied" for the daemon's own reads of one file; `notDir` makes every stat of one path ENOTDIR.
const denied = new Set();
const notDir = new Set();
const fold = (p) => (process.platform === "win32" ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
const realOpen = fs.openSync;
fs.openSync = (p, ...rest) => {
  if (denied.has(fold(p))) throw Object.assign(new Error("denied by the test"), { code: "EACCES" });
  return realOpen(p, ...rest);
};
const notRead = new Set(); // lstat of one path is refused
const realLstat = fs.lstatSync;
fs.lstatSync = (p, ...rest) => {
  if (notRead.has(fold(p))) throw Object.assign(new Error("denied by the test"), { code: "EACCES" });
  return realLstat(p, ...rest);
};
const notResolved = new Set(); // the real path of one folder is refused
const realNative = fs.realpathSync.native;
fs.realpathSync.native = (p, ...rest) => {
  if (notResolved.has(fold(p))) throw Object.assign(new Error("denied by the test"), { code: "EACCES" });
  return realNative(p, ...rest);
};
const realStat = fs.statSync;
fs.statSync = (p, o) => {
  if (notDir.has(fold(p))) throw Object.assign(new Error("below a file"), { code: "ENOTDIR" });
  return realStat(p, o);
};

const { commitVault, setCodeRepoGuardProvider, VaultVersioner } = await import("../dist/vault/versioner.js");
const { GitWriter } = await import("../dist/git/writer.js");
const { DiskView, findDotGitRoot, lostWorktreeHead, redirectRemedy } = await import("../dist/git/toplevel.js");
const { boundedSimpleGit } = await import("../dist/git/bounded.js");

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
function repo() {
  const d = dir();
  git(d, "init", "-q");
  firstCommit(d);
  return d;
}
const commits = (d) => Number(git(d, "rev-list", "--count", "HEAD"));
/** `.git` pointer files are hidden on Windows, which node cannot open for writing: replace them. */
const putPointer = (file, text) => { fs.rmSync(file, { force: true, recursive: true }); fs.writeFileSync(file, text); };

/** The three shapes of a vault whose git data lies elsewhere than its own `.git` folder. */
const vaults = {
  "a linked worktree": () => {
    const main = repo();
    const wt = path.join(base, `wt${n++}`);
    git(main, "worktree", "add", "-q", "-b", `side${n}`, wt);
    return wt;
  },
  "a separate git dir": () => {
    const work = dir();
    git(base, "init", "-q", `--separate-git-dir=${path.join(dir(), "data.git")}`, work);
    firstCommit(work);
    return work;
  },
  "a submodule": () => {
    const lib = repo();
    const sup = repo();
    git(sup, "submodule", "add", "-q", fwd(lib), "sub");
    git(sup, "commit", "-qm", "add sub");
    return path.join(sup, "sub");
  },
};

/** A path nothing is at: on Windows on a drive that is not there, elsewhere below a file. */
function unplugged() {
  if (process.platform !== "win32") {
    const file = path.join(dir(), "a-file");
    fs.writeFileSync(file, "x");
    return path.join(file, "repo.git");
  }
  const letter = "QRSTUVWXYZ".split("").find((l) => !fs.existsSync(`${l}:\\`));
  return `${letter}:/work/repo.git`;
}
/** How a repo at `work` (a new folder) goes stale. */
const stale = {
  "a worktree whose main repo was deleted": (work) => {
    const main = repo();
    git(main, "worktree", "add", "-q", "-b", "gone", work);
    fs.rmSync(main, { recursive: true, force: true });
  },
  "a worktree whose entry was pruned": (work) => {
    const main = repo();
    git(main, "worktree", "add", "-q", "-b", "pruned", work);
    fs.rmSync(path.join(main, ".git", "worktrees", path.basename(work)), { recursive: true, force: true });
  },
  "a pointer to a missing drive": (work) => putPointer(path.join(work, ".git"), `gitdir: ${unplugged()}\n`),
  ...(process.platform === "win32"
    ? { "a pointer to a dead share": (work) => putPointer(path.join(work, ".git"), "gitdir: //localhost/no-such-share-loom/repo.git\n") }
    : {}),
};
/** Pointers that are there and cannot be read: these still stop a vault whose git data lies elsewhere. */
const unreadable = {
  "read-denied": (work) => { putPointer(path.join(work, ".git"), "gitdir: x\n"); denied.add(fold(path.join(work, ".git"))); },
  "oversized": (work) => putPointer(path.join(work, ".git"), `gitdir: ${unplugged()}${"\n".repeat(8000)}`),
  "empty": (work) => putPointer(path.join(work, ".git"), ""),
};
const staleRepo = (make) => { const work = path.join(base, `stale${n++}`); fs.mkdirSync(work); make(work); return work; };

let registered = [];
setCodeRepoGuardProvider({ snapshot: () => registered, sharedVaultRoots: () => [], recordEvent: () => {} });
const project = (repoPath) => ({ id: "reg", repoPath, vaultPath: "", repos: [] });
const realWarn = console.warn;
console.warn = () => {};

/** One vault of each shape, committed by `commitVault` and by the shutdown flush; `expect` says whether it may. */
async function threeShapes(name, spoil, expect, andPush = false) {
  for (const [shape, make] of Object.entries(vaults)) {
    await block(`${name}, ${shape}`, async () => {
      const vault = make();
      const flush = new VaultVersioner(vault, 3_600_000);
      await flush.start();
      let push;
      if (andPush) {
        const bare = path.join(dir(), "remote.git");
        git(base, "init", "-q", "--bare", bare);
        git(vault, "remote", "add", "loomtest", bare);
        git(vault, "config", `branch.${git(vault, "symbolic-ref", "--short", "HEAD")}.remote`, "loomtest");
        git(vault, "config", `branch.${git(vault, "symbolic-ref", "--short", "HEAD")}.merge`, `refs/heads/${git(vault, "symbolic-ref", "--short", "HEAD")}`);
        push = () => new GitWriter(vault).push();
      }
      spoil();
      try {
        let before = commits(vault);
        write(vault);
        const r = await commitVault(vault, "c");
        check(`${name}, ${shape}, commitVault: ${expect ? "commits" : "refused"} (${JSON.stringify(r)})`, commits(vault) === before + (expect ? 1 : 0));
        before = commits(vault);
        write(vault);
        const flushed = flush.flushSync();
        check(`${name}, ${shape}, the shutdown flush: ${expect ? "commits" : "refused"}`, flushed === expect && commits(vault) === before + (expect ? 1 : 0));
        if (push) {
          const pushed = await push();
          check(`${name}, ${shape}, GitWriter.push: ${expect ? "pushes" : "refused"} (${pushed.ok ? "ok" : pushed.error})`, pushed.ok === expect);
        }
      } finally { denied.clear(); await flush.stop(); }
    });
  }
}

// ---- a registered project ------------------------------------------------------------------------------------
for (const [name, make] of Object.entries({ ...stale, ...unreadable })) {
  let work;
  let deny = [];
  await threeShapes(`registered, ${name}`, () => {
    if (work === undefined) { work = staleRepo(make); deny = [...denied]; }
    for (const p of deny) denied.add(p);
    registered = [project(work)];
  }, name in stale);
  registered = [];
}

// ---- Loom's home ---------------------------------------------------------------------------------------------
for (const [name, make] of Object.entries({ ...stale, ...unreadable })) {
  // A fresh folder's worth of `.git`, then moved into the home: `worktree add` needs an empty folder.
  await threeShapes(`the home, ${name}`, () => {
    const work = staleRepo(make);
    const pointer = path.join(work, ".git");
    const wasDenied = denied.has(fold(pointer));
    denied.clear();
    putPointer(path.join(home, ".git"), fs.readFileSync(pointer, "utf8"));
    if (wasDenied) denied.add(fold(path.join(home, ".git")));
  }, name in stale, true);
  fs.rmSync(path.join(home, ".git"), { force: true, recursive: true });
}

// ---- a pruned linked worktree A of the repo the vault B commits into -----------------------------------------
// A's entry `<X>/worktrees/A` is gone but `<X>` is alive: A is still that repo's, for a registered A and for the home.
const linkedOf = (main, at) => { git(main, "worktree", "add", "-q", "-b", `l${n++}`, at); return at; };
const sharing = {
  "linked worktree": () => {
    const main = repo();
    return { main, vault: linkedOf(main, path.join(base, `b${n++}`)), gitDir: path.join(main, ".git") };
  },
  "separate work tree": () => {
    const gitDir = path.join(dir(), "data.git");
    const vault = dir();
    git(base, "init", "-q", `--separate-git-dir=${gitDir}`, vault);
    firstCommit(vault);
    return { main: vault, vault, gitDir };
  },
};
/** The entry of the linked worktree at `work`, as its own pointer names it. */
const entryOf = (work) => fs.readFileSync(path.join(work, ".git"), "utf8").replace(/^gitdir: /, "").trim();
const ruined = {
  "A pruned": { expect: false, spoil: (a) => fs.rmSync(entryOf(a), { recursive: true, force: true }) },
  "A's commondir names nothing": { expect: false, spoil: (a) => fs.writeFileSync(path.join(entryOf(a), "commondir"), `${unplugged()}\n`) },
};

/** `commitVault`, the shutdown flush and (with `push`) GitWriter.push, after `spoil`. */
async function judged(label, vault, spoil, expect, push) {
  const flush = new VaultVersioner(vault, 3_600_000);
  await flush.start();
  spoil();
  try {
    let before = commits(vault);
    write(vault);
    const r = await commitVault(vault, "c");
    check(`${label}, commitVault: ${expect ? "commits" : "refused"} (${JSON.stringify(r)})`, commits(vault) === before + (expect ? 1 : 0));
    before = commits(vault);
    write(vault);
    const flushed = flush.flushSync();
    check(`${label}, the shutdown flush: ${expect ? "commits" : "refused"}`, flushed === expect && commits(vault) === before + (expect ? 1 : 0));
    if (push) {
      const pushed = await push();
      check(`${label}, GitWriter.push: ${expect ? "pushes" : "refused"} (${pushed.ok ? "ok" : pushed.error})`, pushed.ok === expect);
    }
  } finally { denied.clear(); await flush.stop(); }
}
function pushOf(vault) {
  const bare = path.join(dir(), "remote.git");
  git(base, "init", "-q", "--bare", bare);
  git(vault, "remote", "add", "loomtest", bare);
  const branch = git(vault, "symbolic-ref", "--short", "HEAD");
  git(vault, "config", `branch.${branch}.remote`, "loomtest");
  git(vault, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  return () => new GitWriter(vault).push();
}

for (const [shape, make] of Object.entries(sharing)) {
  for (const [how, { expect, spoil }] of Object.entries(ruined)) {
    await block(`registered, ${how}, ${shape}`, async () => {
      const { main, vault } = make();
      const a = linkedOf(main, path.join(base, `a${n++}`));
      registered = [project(a)];
      await judged(`registered, ${how}, ${shape}`, vault, () => spoil(a), expect);
      registered = [];
    });
    await block(`the home, ${how}, ${shape}`, async () => {
      const { main, vault } = make();
      const a = linkedOf(main, path.join(base, `a${n++}`));
      putPointer(path.join(home, ".git"), fs.readFileSync(path.join(a, ".git"), "utf8"));
      fs.writeFileSync(path.join(entryOf(a), "gitdir"), `${fwd(path.join(home, ".git"))}\n`);
      await judged(`the home, ${how}, ${shape}`, vault, () => spoil(a), expect, pushOf(vault));
      fs.rmSync(path.join(home, ".git"), { force: true, recursive: true });
    });
  }
  await block(`A pruned from another living repo, ${shape}`, async () => {
    const { vault } = make();
    const other = linkedOf(repo(), path.join(base, `a${n++}`));
    registered = [project(other)];
    await judged(`A pruned from another living repo, ${shape}`, vault, () => ruined["A pruned"].spoil(other), true);
    registered = [];
  });
}

await block("A's .git is a link to its pruned entry", async () => {
  const { main, vault } = sharing["linked worktree"]();
  const a = linkedOf(main, path.join(base, `a${n++}`));
  const entry = path.resolve(entryOf(a));
  registered = [project(a)];
  await judged("registered, A's .git is a link to its pruned entry", vault, () => {
    fs.rmSync(path.join(a, ".git"), { force: true });
    fs.symlinkSync(entry, path.join(a, ".git"), "junction");
    fs.rmSync(entry, { recursive: true, force: true });
  }, false);
  registered = [];
});

/** A registered, stale linked worktree A, and the vault B: from the same repo unless the row says otherwise. */
async function row(label, expect, build) {
  await block(label, async () => {
    const { vault, a, spoil } = build();
    registered = [project(a)];
    await judged(label, vault, spoil, expect);
    registered = [];
  });
}
const newA = (main) => linkedOf(main, path.join(base, `a${n++}`));
const prune = (a) => () => ruined["A pruned"].spoil(a);
/** Prune A, then give its `.git` this pointer text (`of` gets the entry it named). */
const repoint = (a, of) => () => { const entry = path.resolve(entryOf(a)); prune(a)(); putPointer(path.join(a, ".git"), `gitdir: ${of(entry)}\n`); };
/** Move M's git data to a separate git dir, leaving `<M>/.git` a pointer (or `text`); B's pointer follows. */
const moveGitData = (main, vault, text) => () => {
  const moved = path.join(dir(), "moved.git");
  fs.renameSync(path.join(main, ".git"), moved);
  putPointer(path.join(main, ".git"), text ?? `gitdir: ${moved}\n`);
  putPointer(path.join(vault, ".git"), `gitdir: ${path.join(moved, "worktrees", path.basename(vault))}\n`);
};
const shared = () => sharing["linked worktree"]();

// (A) <X> is a file now
await row("<X> became a pointer to moved git data", false, () => {
  const { main, vault } = shared();
  const a = newA(main);
  return { vault, a, spoil: () => { prune(a)(); moveGitData(main, vault)(); } };
});
/** A stale A whose `<M>/.git` is now `text`; the vault has separate git data of its own, from another repo. */
const movedRow = (label, expect, text) => row(label, expect, () => {
  const { main, vault } = shared();
  const a = newA(main);
  return { vault: vaults["a separate git dir"](), a, spoil: () => { prune(a)(); moveGitData(main, vault, text)(); } };
});
await movedRow("<X> is a malformed file", false, "nonsense\n");
await movedRow("<X> points to a deleted target", true, "gitdir: nowhere-at-all\n");
await movedRow("<X> moved, the vault is from another repo", true);
// <M> became a linked worktree of N: its commondir is followed, so A is N's.
await row("<X> points into another repo's linked worktree", false, () => {
  const main = repo();
  const a = newA(main);
  const host = repo();
  const entryM = path.resolve(entryOf(linkedOf(host, path.join(base, `m${n++}`))));
  const vault = linkedOf(host, path.join(base, `b${n++}`));
  return { vault, a, spoil: () => {
    prune(a)();
    fs.renameSync(path.join(main, ".git"), path.join(dir(), "old.git"));
    putPointer(path.join(main, ".git"), `gitdir: ${fwd(entryM)}\n`);
  } };
});
// (B) the entry is alive: refused elsewhere (above), not for the main checkout
await row("A's commondir names nothing, vault is M's own checkout", true, () => {
  const main = repo();
  const a = newA(main);
  return { vault: main, a, spoil: () => ruined["A's commondir names nothing"].spoil(a) };
});
// (C) one damaged project never stops an ordinary vault
await row("A pruned, vault is M's own checkout", true, () => {
  const main = repo();
  const a = newA(main);
  return { vault: main, a, spoil: prune(a) };
});
await row("control: A's entry alive, vault is M's own checkout", false, () => {
  const main = repo();
  return { vault: main, a: newA(main), spoil: () => {} };
});
await block("the home's worktree pruned from M, vault is M's own checkout", async () => {
  const main = repo();
  const a = newA(main);
  putPointer(path.join(home, ".git"), fs.readFileSync(path.join(a, ".git"), "utf8"));
  fs.writeFileSync(path.join(entryOf(a), "gitdir"), `${fwd(path.join(home, ".git"))}\n`);
  await judged("the home's worktree pruned from M, vault is M's own checkout", main, prune(a), true, pushOf(main));
  fs.rmSync(path.join(home, ".git"), { force: true, recursive: true });
});
// other spellings of the same pointer
await row("a relative pointer", false, () => {
  const { main, vault } = shared();
  const a = newA(main);
  return { vault, a, spoil: repoint(a, (entry) => fwd(path.relative(a, entry))) };
});
if (process.platform === "win32") {
  await row("WORKTREES in capitals with a trailing slash", false, () => {
    const { main, vault } = shared();
    const a = newA(main);
    return { vault, a, spoil: repoint(a, (entry) => `${fwd(path.dirname(path.dirname(entry)))}/WORKTREES/${path.basename(entry)}/`) };
  });
}
await row("<X> is a junction", false, () => {
  const { main, vault } = shared();
  const a = newA(main);
  const link = path.join(base, `j${n++}`);
  fs.symlinkSync(path.join(main, ".git"), link, "junction");
  return { vault, a, spoil: repoint(a, (entry) => fwd(path.join(link, "worktrees", path.basename(entry)))) };
});
await row("a worktree of a submodule", false, () => {
  const sub = vaults["a submodule"]();
  return { vault: newA(sub), a: newA(sub), spoil: () => {} };
});
await row("a pruned worktree of a submodule", false, () => {
  const sub = vaults["a submodule"]();
  const a = newA(sub);
  return { vault: newA(sub), a, spoil: prune(a) };
});
for (const [label, at] of Object.entries({
  "a gone submodule named worktrees/x": () => path.join(repo(), ".git", "modules", "worktrees", "x"),
  "a gone separate git dir at <folder>/worktrees/x": () => path.join(dir(), "worktrees", "x"),
})) {
  await row(label, true, () => {
    const a = dir();
    const gone = at();
    fs.mkdirSync(path.dirname(gone), { recursive: true });
    putPointer(path.join(a, ".git"), `gitdir: ${fwd(gone)}\n`);
    return { vault: vaults["a separate git dir"](), a, spoil: () => {} };
  });
}

await block("the repo A was pruned from cannot be read", async () => {
  const { main, vault, gitDir } = sharing["linked worktree"]();
  const elsewhere = vaults["a separate git dir"]();
  const a = linkedOf(main, path.join(base, `a${n++}`));
  registered = [project(a)];
  ruined["A pruned"].spoil(a);
  notRead.add(fold(path.join(gitDir, "HEAD")));
  try {
    write(elsewhere);
    const r = await commitVault(elsewhere, "c");
    check(`an unreadable <X> is unknown: a vault whose git data lies elsewhere is refused (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "code-repo-collision");
    const plain = repo();
    write(plain);
    check("an unreadable <X> does not stop an ordinary vault", (await commitVault(plain, "c")).committed === true);
  } finally { notRead.clear(); registered = []; }
});

await block("the repo A was pruned from cannot be resolved", async () => {
  const { main, gitDir } = sharing["linked worktree"]();
  const elsewhere = vaults["a separate git dir"]();
  const a = linkedOf(main, path.join(base, `a${n++}`));
  registered = [project(a)];
  ruined["A pruned"].spoil(a);
  notResolved.add(fold(gitDir));
  try {
    write(elsewhere);
    const r = await commitVault(elsewhere, "c");
    check(`an <X> with no real path is unknown, not none (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "code-repo-collision");
  } finally { notResolved.clear(); registered = []; }
});

/** One commit by a vault whose git data lies elsewhere, against one registered repo. */
async function elsewhereAgainst(label, repoPath, vault, expect) {
  registered = [project(repoPath)];
  try {
    write(vault);
    const r = await commitVault(vault, "c");
    check(`${label}: ${expect ? "commits" : "refused"} (${JSON.stringify(r)})`, r.committed === expect);
  } finally { registered = []; }
}
await block("a registered repo whose .git folder names another repo's data (commondir)", async () => {
  const main = repo();
  const theirs = repo();
  fs.writeFileSync(path.join(theirs, ".git", "commondir"), `${fwd(path.join(main, ".git"))}\n`);
  await elsewhereAgainst("its commondir is the vault's repo", theirs, linkedOf(main, path.join(base, `b${n++}`)), false);
});
await block("a registered repo whose .git cannot be looked at", async () => {
  const theirs = repo();
  notRead.add(fold(path.join(theirs, ".git")));
  try { await elsewhereAgainst("unknown, not 'no repo'", theirs, vaults["a separate git dir"](), false); }
  finally { notRead.clear(); }
});
await block("a registered repo whose pointer leads to a folder that is no git dir", async () => {
  const theirs = dir();
  putPointer(path.join(theirs, ".git"), `gitdir: ${fwd(dir())}\n`);
  await elsewhereAgainst("there and unusable is unknown", theirs, vaults["a separate git dir"](), false);
});
await block("a HEAD that cannot be read gets no HEAD command", async () => {
  const main = repo();
  const wt = linkedOf(main, path.join(base, `b${n++}`));
  const own = repo();
  for (const head of [path.join(entryOf(wt), "HEAD"), path.join(own, ".git", "HEAD")]) denied.add(fold(path.resolve(head)));
  try {
    check("linked worktree: no HEAD remedy", lostWorktreeHead(wt) === null);
    const text = redirectRemedy(own);
    check(`plain repo: only 'cannot be read' (${text})`, /HEAD" cannot be read\.$/.test(text));
  } finally { denied.clear(); }
});

await block("a folder with no real path", async () => {
  const d = repo();
  notResolved.add(fold(d));
  try { check("the walk says 'could not be checked', never 'no .git'", findDotGitRoot(d).kind === "unchecked"); }
  finally { notResolved.clear(); }
});

// ---- the vault's OWN pointer ---------------------------------------------------------------------------------
await block("a vault's own pointer to nowhere", async () => {
  const vault = dir();
  putPointer(path.join(vault, ".git"), `gitdir: ${unplugged()}\n`);
  write(vault);
  const r = await commitVault(vault, "c");
  check(`a vault's own pointer to nowhere is still refused (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "untrusted-git");
});

await block("a vault whose own pointer stops being readable after the discovery", async () => {
  const vault = vaults["a separate git dir"]();
  const pointer = fold(path.join(vault, ".git"));
  write(vault);
  // Denied from the moment git has named the common dir: the collision check then has nothing to compare.
  const gitFactory = (p, ms, env) => {
    const g = boundedSimpleGit(p, ms, env);
    const revparse = g.revparse.bind(g);
    g.revparse = async (args) => { const out = await revparse(args); if (args.includes("--git-common-dir")) denied.add(pointer); return out; };
    return g;
  };
  const r = await commitVault(vault, "c", { deps: { gitFactory } });
  denied.clear();
  check(`refused by the collision check itself (${JSON.stringify(r)})`, r.committed === false && r.blockedReason === "code-repo-collision");
});

await block("a path below a file", async () => {
  const p = path.join(dir(), "below");
  notDir.add(fold(p));
  check("a registered path below a file is gone, not unreadable", new DiskView().reach(p) === "gone");
  notDir.clear();
});

console.warn = realWarn;
setCodeRepoGuardProvider(undefined);
await finishAndExit(failures);
