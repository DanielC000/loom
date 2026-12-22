import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The sweep's REAL wiring and its race safety, against real git + a real Db (no daemon boot):
//   (W) SessionService.sweepLockedInitializingWorktreesOnce keeps a `locked initializing` worktree a session
//       row references (any state) and reaps one no row references.
//   (L) a sweep started while a createWorktree `worktree add` is in flight (its `initializing` marker is on
//       disk) cannot reap it: the add runs inside the same canonical lock, so the sweep only lists after the add
//       finished (marker gone) and finds nothing to reap.
//   (T) the deferred cleanup retry of an EARLIER failed add, firing after a re-spawn on the same deterministic
//       path completed, finds the path unlocked and leaves the fresh worktree alone.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand, argsAfterConfig } from "./_git-argv.mjs";

useOwnLoomHome("lwis-home-");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, resolveWorktreePath, sweepLockedInitializingWorktrees, hasPendingAddCleanupRetry, normForCompare } = await import("../dist/git/worktrees.js");
const { withCanonicalIndexLock } = await import("../dist/git/repo-lock.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { simpleGit: realSimpleGit } = await import("simple-git");
registerForCleanup(WORKTREES_DIR);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const adminDirFor = (repo, wt) => path.join(repo, ".git", "worktrees", path.basename(wt));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, deadlineMs = 20_000) => { const end = Date.now() + deadlineMs; while (Date.now() < end) { if (cond()) return true; await sleep(25); } return cond(); };
const mkRepo = () => {
  const repo = mkdtempManaged("lwis-repo-");
  execSync("git init -q && git config user.email a@b && git config user.name t && git commit -q --allow-empty -m init", { cwd: repo });
  return repo;
};

// ---------------- (W) real Db + SessionService ----------------
{
  const db = new Db();
  const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
  class SeamHost extends createSeamHost(PtyHost) {}
  const svc = new SessionService(db, new SeamHost(events), new OrchestrationControl());
  const repo = mkRepo();
  const root = mkdtempManaged("lwis-root-");
  const now = new Date().toISOString();
  db.insertProject({ id: "projW", name: "W", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "agW", projectId: "projW", name: "Dev", startupPrompt: "DEV", position: 0, profileId: null });
  const mk = (n) => {
    const wt = path.join(root, `w${n}`);
    git(repo, `worktree add -q -b bw${n} "${wt}"`);
    fs.writeFileSync(path.join(adminDirFor(repo, wt), "locked"), "initializing");
    return wt;
  };
  const wtKept = mk(1), wtReaped = mk(2), wtClaimed = mk(3), wtLate = mk(4);
  db.insertSession({ id: "sessW1", projectId: "projW", agentId: "agW", engineSessionId: null, title: null, cwd: wtKept, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", worktreePath: wtKept });
  check("(W) setup: the db lists the row's worktree path", db.listSessionWorktreePaths().some((r) => r.worktreePath === wtKept));
  // an in-flight spawn's claim exists BEFORE its session row does (decision a5d9c458)
  svc.claimedWorktreePaths.add(normForCompare(wtClaimed));
  // ownership is live: false now, true the moment a row appears (no snapshot taken ahead of the lock)
  const ownedBefore = svc.isWorktreePathOwnedForInitializingSweep(wtLate);
  db.insertSession({ id: "sessW4", projectId: "projW", agentId: "agW", engineSessionId: null, title: null, cwd: wtLate, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", worktreePath: wtLate });
  const ownedAfter = svc.isWorktreePathOwnedForInitializingSweep(wtLate);
  check("(W) ownership is read live: a row inserted after the first read flips the answer", ownedBefore === false && ownedAfter === true);
  const reaped = await svc.sweepLockedInitializingWorktreesOnce(root);
  check("(W) a path with a (non-live) session row is KEPT", fs.existsSync(adminDirFor(repo, wtKept)) && fs.existsSync(wtKept));
  check("(W) a path no session row references is REAPED", !fs.existsSync(adminDirFor(repo, wtReaped)) && reaped === 1);
  check("(W) a path in claimedWorktreePaths (no row yet) is KEPT", fs.existsSync(adminDirFor(repo, wtClaimed)) && fs.existsSync(wtClaimed));
  check("(W) a path whose row was inserted after the first ownership read is KEPT", fs.existsSync(adminDirFor(repo, wtLate)) && fs.existsSync(wtLate));
  db.close();
}

// ---------------- (L) sweep vs an in-flight add ----------------
{
  const repo = mkRepo();
  const log = [];
  let gate; const gateP = new Promise((r) => { gate = r; });
  let wtPath;
  const addFactory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add") {
          wtPath = argsAfterConfig(args)[2];
          await real.raw(args);
          const marker = path.join(adminDirFor(repoPathArg, wtPath), "locked");
          fs.writeFileSync(marker, "initializing"); // git's own marker while an add is in flight
          log.push("add-locked");
          await gateP; // the add is "still running"
          fs.unlinkSync(marker); // add finished: git clears its lock
          log.push("add-done");
          return "";
        }
        return real.raw(args);
      },
    };
  };
  const sweepFactory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return { raw: async (args) => { if (gitSubSubcommand(args).sub === "worktree") log.push(`sweep-${gitSubSubcommand(args).subSub}`); return real.raw(args); } };
  };
  const cut = createWorktree(repo, "projL", "task-l", {}, undefined, undefined, { gitFactory: addFactory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000 });
  await until(() => log.includes("add-locked"));
  check("(L) setup: the add's `initializing` marker is on disk while the add is in flight", fs.existsSync(path.join(adminDirFor(repo, wtPath), "locked")));
  const sweep = sweepLockedInitializingWorktrees(repo, { ownsPath: () => false, gitFactory: sweepFactory, timeoutMs: 5000 });
  gate();
  await cut; const r = await sweep;
  const firstSweepOp = log.findIndex((e) => e.startsWith("sweep-"));
  check("(L) the sweep touched git only AFTER the in-flight add finished", firstSweepOp > log.indexOf("add-done") && log.indexOf("add-done") !== -1);
  check("(L) the concurrently created worktree survives the sweep", r.reaped.length === 0 && fs.existsSync(path.join(wtPath, ".git")));
}

// ---------------- (T) deferred cleanup retry vs a re-spawn that REUSES the failed add's dir ----------------
{
  const repo = mkRepo();
  const log = [];
  let phase = "fail"; // first spawn: add dies leaving the marker + a partial dir, and its cleanup fails; re-spawn: plain
  let removeFailed = false;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add" && phase === "fail") {
          const p = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(path.join(adminDirFor(repoPathArg, p), "locked"), "initializing");
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "remove" && phase === "fail" && !removeFailed) { removeFailed = true; throw new Error("git worktree remove exceeded 100ms (simulated slow cleanup)"); }
        if (sub === "worktree" && subSub === "list") log.push("list");
        return real.raw(args);
      },
    };
  };
  const opts = { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 300 };
  const target = resolveWorktreePath("projT", "task-t");
  await createWorktree(repo, "projT", "task-t", {}, undefined, undefined, opts).catch(() => {});
  check("(T) setup: the failed add left a deferred cleanup retry pending and a locked record + dir behind", hasPendingAddCleanupRetry(target) && fs.existsSync(path.join(target, ".git")) && fs.existsSync(path.join(adminDirFor(repo, target), "locked")));
  const UNCOMMITTED = "UNCOMMITTED_WORK.txt";
  fs.writeFileSync(path.join(target, UNCOMMITTED), "precious");
  phase = "ok";
  const info = await createWorktree(repo, "projT", "task-t", {}, undefined, undefined, opts); // re-spawn on the same deterministic path
  // If the retry is still pending (it should not be), let it fire so a bug shows up as lost data, not as a missed wait.
  if (hasPendingAddCleanupRetry(target)) { const before = log.length; await until(() => log.length > before); await withCanonicalIndexLock(repo, async () => {}); }
  const asides = fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith(`${path.basename(target)}.stale-`));
  const preserved = fs.existsSync(path.join(target, UNCOMMITTED)) || asides.some((n) => fs.existsSync(path.join(path.dirname(target), n, UNCOMMITTED)));
  check("(T) the re-spawn is live on the same deterministic path", path.resolve(info.worktreePath) === path.resolve(target) && fs.existsSync(path.join(target, ".git")));
  check("(T) the earlier deferred retry was CANCELLED by the re-spawn", !hasPendingAddCleanupRetry(target));
  check("(T) the uncommitted file survives (kept in place, or set aside — never deleted)", preserved);
  check("(T) reused residue ends UNLOCKED (healed by the re-spawn itself, not left for a sweep)", !git(repo, "worktree list --porcelain").split(/\r?\n\r?\n/).some((blk) => blk.replaceAll("\\", "/").includes(path.basename(target)) && /^locked/m.test(blk)));
  check("(T) the residue was set aside and the live worktree re-cut (the uncommitted file is not in the live tree)", asides.length === 1 && !fs.existsSync(path.join(target, UNCOMMITTED)));
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
