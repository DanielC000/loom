import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Locked-initializing worktree reclaim: a timed-out `git worktree add` leaves a `locked initializing`
// admin record whose add-failure cleanup can itself time out. Proves, against REAL git:
//   (S) sweepLockedInitializingWorktrees reaps ONLY entries that are under the managed root, locked with
//       git's own `initializing` reason, and referenced by no session row — each of those three conditions
//       has its own negative control (flip just that one condition and the entry must survive);
//   (U) createWorktree unlocks its own stale target before prune (a missing-but-locked record at the
//       target no longer fails the spawn);
//   (B) the add-failure cleanup is budgeted like the add (not the 15s ref-op bound);
//   (R) a failed cleanup is retried off the spawn path: createWorktree rejects first, the retry reaps later.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand, argsAfterConfig } from "./_git-argv.mjs";

useOwnLoomHome("lwi-home-");
requireHermeticEnv();
const { createWorktree, resolveWorktreePath, sweepLockedInitializingWorktrees, normForCompare } = await import("../dist/git/worktrees.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { simpleGit: realSimpleGit } = await import("simple-git");
registerForCleanup(WORKTREES_DIR);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const adminDirFor = (repo, wt) => path.join(repo, ".git", "worktrees", path.basename(wt));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Poll an observable condition until it holds or the deadline passes (event-anchored, never a fixed wait). */
const until = async (cond, deadlineMs = 20_000) => { const end = Date.now() + deadlineMs; while (Date.now() < end) { if (cond()) return true; await sleep(50); } return cond(); };

const mkRepo = () => {
  const repo = mkdtempManaged("lwi-repo-");
  execSync("git init -q && git config user.email a@b && git config user.name t && git commit -q --allow-empty -m init", { cwd: repo });
  return repo;
};
let n = 0;
/** A real worktree at `<root>/wt<n>` whose admin record is hand-locked with `reason` (the killed-add shape). */
const mkLocked = (repo, root, reason) => {
  const wt = path.join(root, `wt${++n}`);
  git(repo, `worktree add -q -b b${n} "${wt}"`);
  fs.writeFileSync(path.join(adminDirFor(repo, wt), "locked"), reason);
  return wt;
};

// (S) three conditions, positive + one negative control per condition
{
  const repo = mkRepo();
  const root = mkdtempManaged("lwi-root-");
  const outside = mkdtempManaged("lwi-out-");
  const wtOk = mkLocked(repo, root, "initializing");
  const wtHuman = mkLocked(repo, root, "held by a human for their own reasons");
  const wtOwned = mkLocked(repo, root, "initializing");
  const wtOutside = mkLocked(repo, outside, "initializing");
  const owned = new Set([wtOwned]);
  const r = await sweepLockedInitializingWorktrees(repo, { ownsPath: (p) => owned.has(path.resolve(p)) || owned.has(p), worktreesRoot: root });
  check("(S) positive: unowned + under root + `initializing` entry is reaped", r.reaped.length === 1 && !fs.existsSync(adminDirFor(repo, wtOk)));
  check("(S) control reason: a human-locked entry (other lock reason) SURVIVES", fs.existsSync(adminDirFor(repo, wtHuman)) && fs.existsSync(wtHuman));
  check("(S) control owner: an entry a session row references SURVIVES", fs.existsSync(adminDirFor(repo, wtOwned)) && r.skippedOwned.length === 1);
  check("(S) control root: an entry outside the managed root SURVIVES", fs.existsSync(adminDirFor(repo, wtOutside)) && fs.existsSync(wtOutside));
  // the controls are not vacuous: with the single condition flipped the same fixture IS reaped
  const r2 = await sweepLockedInitializingWorktrees(repo, { ownsPath: () => false, worktreesRoot: root });
  check("(S) control owner flips: once unowned the same entry is reaped", r2.reaped.length === 1 && !fs.existsSync(adminDirFor(repo, wtOwned)));
  const r3 = await sweepLockedInitializingWorktrees(repo, { ownsPath: () => false, worktreesRoot: outside });
  check("(S) control root flips: once its root is the managed root the same entry is reaped", r3.reaped.length === 1 && !fs.existsSync(adminDirFor(repo, wtOutside)));
  fs.writeFileSync(path.join(adminDirFor(repo, wtHuman), "locked"), "initializing");
  const r4 = await sweepLockedInitializingWorktrees(repo, { ownsPath: () => false, worktreesRoot: root });
  check("(S) control reason flips: once locked `initializing` the same entry is reaped", r4.reaped.length === 1 && !fs.existsSync(adminDirFor(repo, wtHuman)));
}

// (K) the shared path normaliser tolerates git's forward-slash porcelain paths and win32 case
{
  const p = mkdtempManaged("lwi-key-");
  check("(K) forward-slash and native spellings of one path share a key", normForCompare(p.replaceAll("\\", "/")) === normForCompare(p));
  check("(K) distinct paths do not share a key", normForCompare(p) !== normForCompare(`${p}-other`));
}

// (H) a HUMAN's lock is never released by createWorktree's heal or fresh-cut pre-unlock
{
  const repo = mkRepo();
  // (H1) dir present + human lock: the reuse branch must not heal (no unlock, no set-aside)
  const target = resolveWorktreePath("projH", "task-h");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b stale-h "${target}"`);
  const marker = path.join(adminDirFor(repo, target), "locked");
  fs.writeFileSync(marker, "held by a human");
  await createWorktree(repo, "projH", "task-h", {}, undefined, undefined, {}).catch(() => {});
  check("(H1) a human-locked reused dir is neither unlocked nor set aside", fs.existsSync(marker) && fs.existsSync(path.join(target, ".git")) && fs.readdirSync(path.dirname(target)).every((n) => !n.includes(".stale-")));
  // (H2) dir gone + human lock: the fresh-cut pre-unlock must not issue an unlock for it
  const target2 = resolveWorktreePath("projH2", "task-h2");
  fs.mkdirSync(path.dirname(target2), { recursive: true });
  git(repo, `worktree add -q -b stale-h2 "${target2}"`);
  fs.writeFileSync(path.join(adminDirFor(repo, target2), "locked"), "held by a human");
  fs.rmSync(target2, { recursive: true, force: true });
  const unlockCalls = [];
  const spy = (repoPathArg) => { const real = realSimpleGit(repoPathArg); return { raw: async (args) => { if (gitSubSubcommand(args).subSub === "unlock") unlockCalls.push(args.join(" ")); return real.raw(args); } }; };
  await createWorktree(repo, "projH2", "task-h2", {}, undefined, undefined, { gitFactory: spy, timeoutMs: 5000, addCleanupRetryDelayMs: 600_000 }).catch(() => {});
  check("(H2) the pre-unlock issued NO unlock for a human-locked target", unlockCalls.length === 0);
  check("(H2) THE OUTCOME: the human-locked record still exists afterwards (the add-failure cleanup did not `remove -f -f` it)",
    fs.existsSync(path.join(adminDirFor(repo, target2), "locked")) && fs.readFileSync(path.join(adminDirFor(repo, target2), "locked"), "utf8").trim() === "held by a human");
}

// (U) a missing-but-locked record at createWorktree's OWN target no longer fails the spawn
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projU", "task-u");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b stale-u "${target}"`);
  fs.writeFileSync(path.join(adminDirFor(repo, target), "locked"), "initializing");
  fs.rmSync(target, { recursive: true, force: true }); // dir gone, record locked: git add refuses "missing but locked"
  let err = null;
  const info = await createWorktree(repo, "projU", "task-u", {}, undefined, undefined, {}).catch((e) => { err = e; return null; });
  check(`(U) createWorktree succeeds over its own stale locked record (err: ${err?.message?.split("\n")[0] ?? "none"})`, err === null && !!info && fs.existsSync(path.join(target, ".git")));
}

// (B) + (R) cleanup budget and off-spawn-path retry
{
  const repo = mkRepo();
  let wtPath; let removeCalls = 0; const removeBudgets = [];
  const factory = (repoPathArg, blockMs) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add") {
          wtPath = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(path.join(adminDirFor(repoPathArg, wtPath), "locked"), "initializing");
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "remove") {
          removeCalls++; removeBudgets.push(blockMs);
          if (removeCalls === 1) throw new Error("git worktree remove -f -f exceeded 100ms (simulated slow cleanup)");
        }
        return real.raw(args);
      },
    };
  };
  let rejected = null;
  await createWorktree(repo, "projR", "task-r", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 9000, addCleanupRetryDelayMs: 1500 })
    .catch((e) => { rejected = e; });
  check("(B) the add stub path was taken", wtPath !== undefined);
  check("(B) cleanup is budgeted like the add (9000ms), not the 5000ms ref-op bound", removeBudgets[0] === 9000);
  check("(R) createWorktree rejected with the ORIGINAL add error before the retry ran", wtPath !== undefined && /git child killed/.test(rejected?.message ?? "") && removeCalls === 1 && fs.existsSync(adminDirFor(repo, wtPath)));
  const reaped = wtPath !== undefined && await until(() => !fs.existsSync(adminDirFor(repo, wtPath)));
  check("(R) the off-path retry later reaped the leaked locked record", reaped && removeCalls >= 2);
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
