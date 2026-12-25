// Card e96aebf2 — what happens around a refusal: a hanging git never freezes the daemon, one failure is one
// episode, a repair is noticed without an edit (tick and shutdown), the printed remedies work as printed,
// and the `.git` is judged again right before `add` and `commit`. Real git, throwaway folders + LOOM_HOME.
// Run after build: node test/git-toplevel-repair.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-tlp-home-");
requireHermeticEnv();

const base = fs.realpathSync.native(mkdtempManaged("loom-tlp-"));
const globalCfg = path.join(base, "gitconfig");
fs.writeFileSync(globalCfg, "[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");
process.env.GIT_CONFIG_GLOBAL = globalCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_EDITOR", "GIT_PAGER", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[k];

const { commitVault, startVaultVersioners, setCodeRepoGuardProvider, VaultVersioner } = await import("../dist/vault/versioner.js");
const { readDotGit, redirectRemedy } = await import("../dist/git/toplevel.js");
const { boundedSimpleGit } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
/** One block's throw is that block's failure, not the end of the run. */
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
const commits = (gitDir) => Number(git(base, `--git-dir=${gitDir}`, "rev-list", "--count", "HEAD"));
const write = (d) => fs.writeFileSync(path.join(d, `n${n++}.md`), "note\n");
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (fn()) return true;
  return false;
};

const events = [];
setCodeRepoGuardProvider({ snapshot: () => [], sharedVaultRoots: () => [], recordEvent: (d) => events.push(d) });
const eventsFor = (vault, reason) => events.filter((e) => e.vaultPath === vault && e.reason === reason);

// (a) A git that never answers does not freeze the daemon while the `.git` is judged.
await block("(a)", async () => {
  const d = dir("hang");
  const data = path.join(d, "super", ".git", "modules", "m");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(path.join(d, "vault"));
  fs.writeFileSync(path.join(d, "vault", ".git"), `gitdir: ${fwd(data)}\n`);
  // A `git` that is node itself, told by a preload to hang when its first argument is `config`.
  const bin = path.join(d, "bin");
  fs.mkdirSync(bin);
  const fake = path.join(bin, process.platform === "win32" ? "git.exe" : "git");
  if (process.platform === "win32") fs.copyFileSync(process.execPath, fake);
  else fs.symlinkSync(process.execPath, fake);
  const marker = path.join(d, "asked");
  const preload = path.join(d, "hang.cjs");
  fs.writeFileSync(preload, `if (require("node:path").basename(process.argv[1] ?? "") === "config") { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }\n`);
  const saved = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  let beats = 0;
  const beat = setInterval(() => beats++, 100);
  let dot;
  try {
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.NODE_OPTIONS = `--require "${fwd(preload)}"`;
    dot = await readDotGit(path.join(d, "vault"));
  } finally {
    clearInterval(beat);
    process.env.PATH = saved.PATH;
    if (saved.NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved.NODE_OPTIONS;
  }
  check("(a) premise: the hanging git was asked", fs.existsSync(marker));
  check("(a) a hanging git answers 'could not be checked'", dot.kind === "unchecked");
  check(`(a) the daemon kept running while it hung (${beats} timer beats)`, beats > 20);
});

// (b) One failure seen by the tick and by a write is one episode.
await block("(b)", async () => {
  const vault = repo(dir("cause"));
  const hang = () => new Promise(() => {});
  const deps = { timeoutMs: 20, gitFactory: () => ({ checkIsRepo: hang, revparse: hang, init: hang, raw: hang, add: hang, status: hang, commit: hang }) };
  const v = new VaultVersioner(vault, 3_600_000, undefined, deps);
  await v.start();
  for (let i = 0; i < 6; i++) {
    await v.commit();
    await commitVault(vault, "write", { deps });
  }
  await v.stop();
  check(`(b) one event across 6 ticks and 6 writes (${eventsFor(vault, "untrusted-git-answer").length})`, eventsFor(vault, "untrusted-git-answer").length === 1);
});

/** Vaults that are refused at start, each with a repair that touches no watched file. */
const BROKEN = {
  "a lost HEAD inside another repo": (d) => {
    const outer = repo(path.join(d, "outer"));
    const vault = repo(path.join(outer, "vault"));
    fs.renameSync(path.join(gitDirOf(vault), "HEAD"), path.join(d, "HEAD.kept"));
    return { vault, repair: () => fs.renameSync(path.join(d, "HEAD.kept"), path.join(gitDirOf(vault), "HEAD")) };
  },
  "a .git file to nowhere": (d) => {
    const vault = path.join(d, "vault");
    fs.mkdirSync(vault);
    fs.writeFileSync(gitDirOf(vault), "gitdir: /nowhere/at/all\n");
    return { vault, repair: () => fs.rmSync(gitDirOf(vault)) };
  },
};

// (c) A repair that touches no watched file is noticed: by the retry, and by the shutdown flush.
await block("(c) retry", async () => {
  const { vault, repair } = BROKEN["a lost HEAD inside another repo"](dir("retry"));
  write(vault);
  const db = { listAllProjects: () => [{ id: "p", name: "p", vaultPath: vault, archivedAt: null }], listRecentEventsByKinds: () => [], appendEvent: () => {} };
  const [v] = await startVaultVersioners(db, { debounceMs: 50 });
  check("(c) retry premise: refused at boot", eventsFor(vault, "untrusted-git-answer").length === 1 && commits(path.join(vault, "..", ".git")) === 1);
  repair();
  check("(c) retry: the repaired vault is committed with no edit", await until(() => commits(gitDirOf(vault)) === 2));
  check("(c) retry: and the alert is cleared", await until(() => eventsFor(vault, "untrusted-git-answer-cleared").length === 1));
  await v.stop();
});
for (const [name, make] of Object.entries(BROKEN)) {
  await block(`(c) flush ${name}`, async () => {
    const { vault, repair } = make(dir("flush"));
    write(vault);
    const v = new VaultVersioner(vault, 3_600_000);
    await v.start();
    check(`(c) flush ${name}: still refused, nothing committed`, v.flushSync() === false);
    repair();
    check(`(c) flush ${name}: repaired, the shutdown flush commits`, v.flushSync() === true && git(vault, "status", "--porcelain") === "");
    // A single "could not be checked" files nothing, so there is nothing to clear for it.
    check(`(c) flush ${name}: no alert is left open`, eventsFor(vault, "untrusted-git-answer-cleared").length === eventsFor(vault, "untrusted-git-answer").length);
    await v.stop();
  });
}

// BASH is Git's: the `bash` of the daemon's PATH is WSL's launcher, which cannot follow a `C:/` path.
const { BASH } = await import("./_follow-bash.mjs");
// (d) A lost HEAD: the remedy names the branches, and its command works as printed in every shell.
const shells = process.platform === "win32" ? ["cmd.exe", "pwsh", "powershell.exe", BASH] : ["/bin/sh", BASH];
const label = (shell) => (shell === BASH ? "bash" : shell);
const has = (shell) => spawnSync(shell, shell === "cmd.exe" ? ["/c", "echo 1"] : ["-c", "echo 1"]).status === 0;
const commandIn = (text) => /`(node [^`]+)`/.exec(text)?.[1] ?? "";
for (const shell of shells) {
  if (!has(shell)) { console.log(`SKIP  (d) ${label(shell)} not available`); continue; }
  await block(`(d) ${label(shell)}`, async () => {
    const d = repo(dir("head"));
    git(d, "branch", "packed-one");
    git(d, "pack-refs", "--all");
    git(d, "branch", "feature/loose");
    fs.rmSync(path.join(gitDirOf(d), "HEAD"));
    const text = redirectRemedy(d);
    check(`(d) ${label(shell)}: names the loose and the packed branches`, ['"feature/loose"', '"main"', '"packed-one"'].every((b) => text.includes(b)));
    check(`(d) ${label(shell)}: says to take the one last used`, text.includes("the one you last worked on"));
    execFileSync(commandIn(text).replace("<branch>", "feature/loose"), { shell, cwd: base, stdio: "pipe" });
    check(`(d) ${label(shell)}: the command puts HEAD back on the chosen branch`, git(d, "symbolic-ref", "HEAD") === "refs/heads/feature/loose");
  });
}
await block("(d) one branch", async () => {
  const d = repo(dir("one"));
  fs.writeFileSync(path.join(gitDirOf(d), "HEAD"), "junk\n");
  execFileSync(commandIn(redirectRemedy(d)), { shell: true, cwd: base, stdio: "pipe" });
  check("(d) one branch: the command needs no editing", git(d, "symbolic-ref", "HEAD") === "refs/heads/main");
});
await block("(d) reftable", async () => {
  if (spawnSync("git", ["init", "-q", "--ref-format=reftable", dir("probe")]).status !== 0) { console.log("SKIP  (d) this git has no reftable"); return; }
  const d = repo(dir("reftable"), "--ref-format=reftable");
  git(d, "checkout", "-qb", "work");
  fs.writeFileSync(path.join(gitDirOf(d), "HEAD"), "junk\n");
  execFileSync(commandIn(redirectRemedy(d)), { shell: true, cwd: base, stdio: "pipe" });
  check("(d) reftable: git keeps the branch it was on", git(d, "symbolic-ref", "HEAD") === "refs/heads/work");
  check("(d) reftable: what is written is git's own stub, no branch name", fs.readFileSync(path.join(gitDirOf(d), "HEAD"), "utf8") === "ref: refs/heads/.invalid\n");
});

// (e) A vault's own history kept in <elsewhere>/.git: rename it and point there, never remove it.
await block("(e)", async () => {
  const d = dir("elsewhere");
  const kept = path.join(d, "store");
  const vault = path.join(d, "vault");
  fs.mkdirSync(vault);
  fs.mkdirSync(kept);
  git(base, "init", "-q", `--separate-git-dir=${path.join(kept, ".git")}`, vault);
  write(vault);
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "init");
  write(vault);
  await commitVault(vault, "refused");
  const text = eventsFor(vault, "untrusted-git-answer")[0]?.message ?? "";
  check("(e) refused, and the text says to rename that folder", text.includes("rename it (for example to notes.git)"));
  check("(e) the text never says to remove it", !/remove/i.test(text));
  // The remedy, literally.
  fs.renameSync(path.join(kept, ".git"), path.join(kept, "notes.git"));
  fs.rmSync(gitDirOf(vault)); // git marks it hidden on Windows, and node cannot open a hidden file for writing
  fs.writeFileSync(gitDirOf(vault), `gitdir: ${fwd(path.join(kept, "notes.git"))}\n`);
  check("(e) after it, the vault commits into the same history", (await commitVault(vault, "after")).committed === true && commits(path.join(kept, "notes.git")) === 2);
});

// (f) A `.git` changed while the commit runs is judged again before `add` and before `commit`.
for (const [when, at] of [["add", 1], ["commit", 2]]) {
  await block(`(f) before ${when}`, async () => {
    const d = dir("window");
    const code = repo(path.join(d, "code"));
    const vault = repo(path.join(d, "vault"));
    write(vault);
    let statuses = 0;
    const gitFactory = (p, ms, env) => {
      const real = boundedSimpleGit(p, ms, env);
      return {
        checkIsRepo: () => real.checkIsRepo(), revparse: (a) => real.revparse(a), init: () => real.init(),
        raw: (a) => real.raw(a), add: (a) => real.add(a), commit: (m) => real.commit(m),
        status: async () => {
          const out = await real.status();
          if (++statuses === at) fs.writeFileSync(path.join(gitDirOf(vault), "commondir"), `${fwd(gitDirOf(code))}\n`);
          return out;
        },
      };
    };
    const r = await commitVault(vault, "window", { deps: { gitFactory } });
    check(`(f) before ${when}: premise — the .git changed mid-call`, statuses >= at);
    check(`(f) before ${when}: refused`, r.committed === false && r.blockedReason === "untrusted-git");
    check(`(f) before ${when}: the code branch did not move`, commits(gitDirOf(code)) === 1);
  });
}

setCodeRepoGuardProvider(undefined);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
