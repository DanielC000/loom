import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Locked-initializing reclaim, fix round 3 — against REAL git:
//   (B1) a RESCHEDULED add-cleanup retry cannot reap a worktree a re-spawn took over: the epoch bump on every
//        createWorktree entry + the fail-closed heal (an unreadable lock state refuses the spawn);
//   (C)  the entry cancels a still-pending retry (observable synchronously, whatever S2's duration);
//   (F)  the heal refuses to reuse a dir whose lock state cannot be read;
//   (B2) the heal renames the dir aside BEFORE unlocking: a failed rename (a child process's cwd holds the dir,
//        win32) leaves the lock in place and every later spawn is refused until the rename can succeed;
//   (A)  the set-aside dir's `.git` link is neutralised, so git there cannot touch the live worktree;
//   (M1) a `locked initializing` record is ALWAYS set aside (0-ahead and >0-ahead killed-checkout shapes) — never
//        unlocked-and-reused;
//   (P)  a row minted BEFORE the failing call and resumed in place (no createWorktree entry) is never deleted by the retry;
//   (O)  an overlapping entry before the failing call schedules its retry still owns the path (entry-captured epoch);
//   (R)  one slow `worktree list` is retried in-lock and does not refuse a healthy reuse;
//   (F2) the refusal says it is transient; the canonical lock's own refusals pass through unreworded;
//   (K)  a failed neutralisation of the aside's `.git` link is surfaced on WorktreeInfo;
//   (H2) the add-failure cleanup never force-removes a human-locked record.
import fs from "node:fs";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand, argsAfterConfig } from "./_git-argv.mjs";

useOwnLoomHome("lwif-home-");
requireHermeticEnv();
const { createWorktree, resolveWorktreePath, hasPendingAddCleanupRetry, createWorktreeEpochOf, taskKey } = await import("../dist/git/worktrees.js");
const { sweepLockedInitializingWorktrees } = await import("../dist/git/worktrees.js");
const { withCanonicalIndexLock, RepoQuarantinedError } = await import("../dist/git/repo-lock.js");
const { enterMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { simpleGit: realSimpleGit } = await import("simple-git");
registerForCleanup(WORKTREES_DIR);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const adminDirFor = (repo, wt) => path.join(repo, ".git", "worktrees", path.basename(wt));
const lockFile = (repo, wt) => path.join(adminDirFor(repo, wt), "locked");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, deadlineMs = 20_000) => { const end = Date.now() + deadlineMs; while (Date.now() < end) { if (cond()) return true; await sleep(25); } return cond(); };
const mkRepo = () => {
  const repo = mkdtempManaged("lwif-repo-");
  execSync("git init -q && git config user.email a@b && git config user.name t && git commit -q --allow-empty -m init", { cwd: repo });
  return repo;
};
/** A real worktree at createWorktree's own deterministic path, hand-locked `reason` — the killed-add residue shape. */
const mkResidue = (repo, proj, task, reason = "initializing") => {
  const target = resolveWorktreePath(proj, task);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b res-${proj} "${target}"`);
  fs.writeFileSync(lockFile(repo, target), reason);
  return target;
};
const asidesOf = (target) => fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith(`${path.basename(target)}.stale-`)).map((n) => path.join(path.dirname(target), n));

// ---------------- (B1) a rescheduled retry must not reap a re-spawned worktree ----------------
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projB1", "task-b1");
  let listMode = "ok"; // "ok" | "fail"
  let armed = false; let removeFailed = false; let s2 = null; let s2Err = null; let s2Info = null;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add" && !removeFailed) {
          const p = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(lockFile(repoPathArg, p), "initializing");
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "remove" && !removeFailed) { removeFailed = true; throw new Error("git worktree remove exceeded 100ms (simulated slow cleanup)"); }
        if (sub === "worktree" && subSub === "list") {
          if (armed) {
            // This is retry #1's `worktree list`, inside the canonical lock it holds: the re-spawn S2 enters NOW
            // (its entry finds no pending timer — it already fired), then this list fails under "load".
            armed = false;
            s2 = createWorktree(repo, "projB1", "task-b1", {}, undefined, undefined, opts).then((i) => { s2Info = i; }, (e) => { s2Err = e; });
            listMode = "fail";
            throw new Error("git worktree list exceeded 100ms (simulated load)");
          }
          if (listMode === "fail") throw new Error("git worktree list exceeded 100ms (simulated load)");
        }
        return real.raw(args);
      },
    };
  };
  const opts = { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 300 };
  await createWorktree(repo, "projB1", "task-b1", {}, undefined, undefined, opts).catch(() => {});
  check("(B1) setup: the failed add left a pending retry, the dir and a `locked initializing` record", hasPendingAddCleanupRetry(target) && fs.existsSync(path.join(target, ".git")) && fs.existsSync(lockFile(repo, target)));
  const PRECIOUS = path.join(target, "PRECIOUS.txt");
  fs.writeFileSync(PRECIOUS, "uncommitted work");
  armed = true;
  await until(() => s2 !== null); // retry #1 fired, took the lock, and S2 entered
  check("(B1) setup: the re-spawn entered while retry #1 held the lock", s2 !== null);
  await s2;
  listMode = "ok"; // load subsides: a still-armed retry (attempt 2) would now read the lock and reap
  // Event-anchored drain: wait for any pending retry timer to fire, then serialise behind its sweep via the canonical lock.
  await until(() => !hasPendingAddCleanupRetry(target), 5000);
  await withCanonicalIndexLock(repo, async () => {});
  check("(B1) the re-spawn was REFUSED (fail closed: its lock state was unreadable), never reused the residue", s2Err !== null && s2Info === null && /lock state/.test(s2Err.message));
  check("(B1) THE DATA: the uncommitted file in the worktree survives the rescheduled retry", fs.existsSync(PRECIOUS) && fs.existsSync(path.join(target, ".git")));
  check("(B1) the record was not removed either", fs.existsSync(adminDirFor(repo, target)));
}

// ---------------- (C) re-entry cancels a pending retry, whatever the re-spawn's duration ----------------
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projC", "task-c");
  let failed = false;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add" && !failed) {
          const p = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(lockFile(repoPathArg, p), "initializing");
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "remove" && !failed) { failed = true; throw new Error("simulated slow cleanup"); }
        return real.raw(args);
      },
    };
  };
  const opts = { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 600_000 };
  await createWorktree(repo, "projC", "task-c", {}, undefined, undefined, opts).catch(() => {});
  const pendingBefore = hasPendingAddCleanupRetry(target);
  const epochBefore = createWorktreeEpochOf(target);
  const s2 = createWorktree(repo, "projC", "task-c", {}, undefined, undefined, opts);
  // Synchronous observation at entry — independent of how long S2 then runs.
  check("(C) setup: a retry was pending before the re-spawn", pendingBefore === true);
  check("(C) the re-spawn's ENTRY cancelled the pending retry", hasPendingAddCleanupRetry(target) === false);
  check("(C) every entry bumps the path's epoch", createWorktreeEpochOf(target) === epochBefore + 1);
  await s2.catch(() => {});
}

// ---------------- (F) an unreadable lock state refuses the reuse ----------------
{
  const repo = mkRepo();
  const target = mkResidue(repo, "projF", "task-f");
  fs.writeFileSync(path.join(target, "KEEP.txt"), "x");
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return { raw: async (args) => { if (gitSubSubcommand(args).subSub === "list") throw new Error("git worktree list exceeded 100ms (simulated load)"); return real.raw(args); } };
  };
  let err = null; let info = null;
  await createWorktree(repo, "projF", "task-f", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000 }).then((i) => { info = i; }, (e) => { err = e; });
  check(`(F) createWorktree REFUSES instead of reusing a dir of unknown lock state (err: ${err?.message?.split("\n")[0]?.slice(0, 100) ?? "none"})`, info === null && /lock state/.test(err?.message ?? ""));
  check("(F) the dir and its lock are untouched", fs.existsSync(path.join(target, "KEEP.txt")) && fs.existsSync(lockFile(repo, target)) && asidesOf(target).length === 0);
}

// ---------------- (A) heal sets the dir aside and neutralises its `.git` link ----------------
{
  const repo = mkRepo();
  const target = mkResidue(repo, "projA", "task-a");
  fs.writeFileSync(path.join(target, "WORK.txt"), "partial");
  const info = await createWorktree(repo, "projA", "task-a", {}, undefined, undefined, {});
  const asides = asidesOf(target);
  check("(A) the residue was set aside (exactly one aside) and surfaced on WorktreeInfo", asides.length === 1 && info.setAsideWorktree === asides[0]);
  check("(A) the aside's own `.git` link is gone (renamed `.git.stale`) so git there cannot reach the live index", asides.length === 1 && !fs.existsSync(path.join(asides[0], ".git")) && fs.existsSync(path.join(asides[0], ".git.stale")));
  check("(A) the aside still holds the uncommitted file; the live worktree is a fresh cut with its own `.git`", asides.length === 1 && fs.existsSync(path.join(asides[0], "WORK.txt")) && !fs.existsSync(path.join(target, "WORK.txt")) && fs.existsSync(path.join(target, ".git")));
  check("(A) the record ends unlocked", !fs.existsSync(lockFile(repo, target)));
}

// ---------------- (M1) a `locked initializing` record is ALWAYS set aside, even when a session row once referenced the path ----------------
// Real-git replica of a killed checkout: tracked files missing from the dir, no admin `index`, a leftover admin
// `index.lock`. Reusing it either throws on that index.lock (0-ahead branch: a permanent per-task outage, since the
// unlock already erased the marker) or "succeeds" with files missing (>0-ahead branch).
for (const ahead of [false, true]) {
  const tag = ahead ? "ahead" : "zero";
  const repo = mkdtempManaged("lwif-m1-");
  execSync("git init -q && git config user.email a@b && git config user.name t", { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "a"); fs.writeFileSync(path.join(repo, "b.txt"), "b");
  execSync("git add a.txt b.txt && git commit -q -m base", { cwd: repo });
  const target = resolveWorktreePath(`projM1${tag}`, `task-m1-${tag}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b loom/${taskKey(`task-m1-${tag}`)} "${target}"`);
  if (ahead) { fs.writeFileSync(path.join(target, "c.txt"), "c"); git(target, "add c.txt"); git(target, "-c user.email=a@b -c user.name=t commit -q -m own-work"); }
  fs.writeFileSync(lockFile(repo, target), "initializing");
  fs.rmSync(path.join(target, "b.txt")); // the killed checkout never wrote it
  fs.rmSync(path.join(adminDirFor(repo, target), "index"), { force: true });
  fs.writeFileSync(path.join(adminDirFor(repo, target), "index.lock"), "");
  const res = await createWorktree(repo, `projM1${tag}`, `task-m1-${tag}`, {}, undefined, undefined, {}).then((i) => ({ i }), (e) => ({ e }));
  const asides = asidesOf(target);
  check(`(M1 ${tag}) the spawn SUCCEEDS (err: ${res.e?.message?.split("\n")[0]?.slice(0, 100) ?? "none"})`, !!res.i);
  check(`(M1 ${tag}) the residue was set aside (one aside, surfaced) — never reused`, asides.length === 1 && res.i?.setAsideWorktree === asides[0]);
  check(`(M1 ${tag}) the live worktree is a COMPLETE fresh checkout (b.txt present, no phantom deletion)`, fs.existsSync(path.join(target, "a.txt")) && fs.existsSync(path.join(target, "b.txt")) && git(target, "status --porcelain") === "");
  check(`(M1 ${tag}) the poisoned admin index.lock is gone and the record is unlocked`, !fs.existsSync(path.join(adminDirFor(repo, target), "index.lock")) && !fs.existsSync(lockFile(repo, target)));
  if (ahead) check("(M1 ahead) the branch's own commit survives in the fresh checkout", fs.existsSync(path.join(target, "c.txt")));
  // the NEXT spawn is not a permanent outage either
  const again = await createWorktree(repo, `projM1${tag}`, `task-m1-${tag}`, {}, undefined, undefined, {}).then((i) => ({ i }), (e) => ({ e }));
  check(`(M1 ${tag}) a later spawn on the same task also succeeds (no per-task outage)`, !!again.i);
}

// ---------------- (O) an OVERLAPPING entry (before the failing call schedules its retry) still owns the path ----------------
// A's add fails; while it is in flight B enters (epoch +1) and is then refused. A's retry must carry A's ENTRY epoch,
// so it abandons; capturing the epoch at schedule time (after B's bump) would let it reap B's worktree dir.
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projO", "task-o");
  const PRECIOUS = path.join(target, "PRECIOUS.txt");
  let listFails = false; let started = false; let b = null;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add" && !started) {
          started = true;
          const p = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(lockFile(repoPathArg, p), "initializing");
          fs.writeFileSync(PRECIOUS, "uncommitted work");
          listFails = true; // B (and A's own cleanup) cannot read the lock state
          b = createWorktree(repo, "projO", "task-o", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000 }).then((i) => ({ i }), (e) => ({ e }));
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "list" && listFails) throw new Error("git worktree list exceeded 100ms (simulated load)");
        return real.raw(args);
      },
    };
  };
  await createWorktree(repo, "projO", "task-o", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 400 }).catch(() => {});
  const pendingAtFailure = hasPendingAddCleanupRetry(target); // observed at A's own settle, before B's refusal can take any time under load
  const bRes = await b;
  listFails = false; // load subsides: A's retry can now read the lock and (wrongly) reap
  check("(O) setup: B entered during A's add and was refused; A left a pending retry", !!bRes.e && pendingAtFailure);
  await until(() => !hasPendingAddCleanupRetry(target), 5000);
  await withCanonicalIndexLock(repo, async () => {}); // event-anchored drain: serialise behind the retry's sweep
  check("(O) THE DATA: the uncommitted file survives A's retry (its entry epoch is stale)", fs.existsSync(PRECIOUS) && fs.existsSync(path.join(target, ".git")));
}

// ---------------- (P) a row minted BEFORE the failing call, brought back IN PLACE, is never deleted by the retry ----------------
// The epoch only covers createWorktree entries after the failing call. A pre-existing row resumed/recycled in place
// (worker_resume/recycle/merge-confirm: existsSync only, no createWorktree entry) writes into the killed-add residue
// during the retry window; the retry must see the row (ownsWorktreePath) and leave the dir. Control: the same shape
// with no row-aware predicate DOES lose the file, so the survival below is the predicate's doing, not a no-op retry.
for (const rowReferencesPath of [true, false]) {
  const tag = rowReferencesPath ? "owned" : "control";
  const repo = mkRepo();
  const target = resolveWorktreePath(`projP${tag}`, `task-p-${tag}`);
  const REUSER = path.join(target, "REUSER-WORK.txt");
  let removeFailed = false; let retryListSeen = false;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const { sub, subSub } = gitSubSubcommand(args);
        if (sub === "worktree" && subSub === "add" && !removeFailed) {
          const p = argsAfterConfig(args)[2];
          await real.raw(args);
          fs.writeFileSync(lockFile(repoPathArg, p), "initializing");
          throw new Error("git worktree add exceeded 250ms (git child killed)");
        }
        if (sub === "worktree" && subSub === "remove" && !removeFailed) { removeFailed = true; throw new Error("git worktree remove exceeded 100ms (simulated slow cleanup)"); }
        if (sub === "worktree" && subSub === "list" && removeFailed) retryListSeen = true; // the retry's own sweep, inside its canonical lock
        return real.raw(args);
      },
    };
  };
  const opts = { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 400,
    ...(rowReferencesPath ? { ownsWorktreePath: (p) => path.resolve(p) === path.resolve(target) } : {}) };
  await createWorktree(repo, `projP${tag}`, `task-p-${tag}`, {}, undefined, undefined, opts).catch(() => {});
  check(`(P ${tag}) setup: the add and its cleanup both failed, a retry is pending`, removeFailed && hasPendingAddCleanupRetry(target) && fs.existsSync(path.join(target, ".git")));
  fs.writeFileSync(REUSER, "in-place reuser's uncommitted work"); // no createWorktree entry: the epoch is untouched
  check(`(P ${tag}) setup: the reuser entered no createWorktree call (epoch still the failing call's own)`, createWorktreeEpochOf(target) === 1);
  await until(() => retryListSeen, 10_000); // event-anchored: the retry reached its in-lock list
  await withCanonicalIndexLock(repo, async () => {}); // serialise behind the retry's sweep
  const survived = fs.existsSync(REUSER) && fs.existsSync(path.join(target, ".git"));
  if (rowReferencesPath) check("(P owned) THE DATA: the reuser's file survives the retry (a row references the path)", survived);
  else check("(P control) with no row predicate the retry DOES delete the reuser's work (the shape is real)", !survived);
}

// ---------------- (R) one slow `worktree list` does not refuse a healthy reuse (m3) ----------------
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projR", "task-r");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b loom/${taskKey("task-r")} "${target}"`);
  let listCalls = 0;
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return { raw: async (args) => { if (gitSubSubcommand(args).subSub === "list" && ++listCalls === 1) throw new Error("git worktree list exceeded 100ms (simulated load)"); return real.raw(args); } };
  };
  const res = await createWorktree(repo, "projR", "task-r", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000 }).then((i) => ({ i }), (e) => ({ e }));
  check(`(R) a single list failure is retried in-lock: the healthy reuse succeeds (err: ${res.e?.message?.split("\n")[0]?.slice(0, 100) ?? "none"})`, !!res.i && listCalls >= 2);
}

// ---------------- (F2) the refusal says it is transient; the canonical lock's own refusals pass through as themselves (m3) ----------------
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projF2", "task-f2");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b loom/${taskKey("task-f2")} "${target}"`);
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return { raw: async (args) => { if (gitSubSubcommand(args).subSub === "list") throw new Error("git worktree list exceeded 100ms (simulated load)"); return real.raw(args); } };
  };
  const res = await createWorktree(repo, "projF2", "task-f2", {}, undefined, undefined, { gitFactory: factory, timeoutMs: 5000 }).then((i) => ({ i }), (e) => ({ e }));
  check("(F2) the unreadable-lock-state refusal names itself transient and says to retry the spawn", /transient/.test(res.e?.message ?? "") && /retry the spawn/.test(res.e?.message ?? ""));
  // The repo is quarantined AFTER createWorktree's own start check but before the heal takes the lock (armed from
  // the HEAD rev-parse that sits between them): the lock's RepoQuarantinedError must not be reworded.
  const qFactory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return { raw: async (args) => { const out = await real.raw(args); if (args[0] === "rev-parse" && args[1] === "HEAD") enterMergeQuarantine(repo, "loom/x", "test quarantine"); return out; } };
  };
  const res2 = await createWorktree(repo, "projF2", "task-f2", {}, undefined, undefined, { gitFactory: qFactory, timeoutMs: 5000 }).then((i) => ({ i }), (e) => ({ e }));
  check(`(F2) a quarantine refusal passes through as RepoQuarantinedError, not reworded (got: ${res2.e?.constructor?.name}: ${res2.e?.message?.split("\n")[0]?.slice(0, 80)})`, res2.e instanceof RepoQuarantinedError && !/could not (read|clear)/.test(res2.e.message));
}

// ---------------- (K) a failed `.git` link neutralisation is surfaced, not just logged (m4) ----------------
{
  const repo = mkRepo();
  const target = mkResidue(repo, "projK", "task-k");
  const orig = fs.renameSync; // the aside's `.git.stale` slot is pre-occupied by a non-empty dir: renaming the link onto it fails everywhere
  const res0 = await (async () => {
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => { if (String(to).endsWith(`${path.sep}.git.stale`)) { fs.mkdirSync(to); fs.writeFileSync(path.join(to, "x"), "x"); } return realRename(from, to); };
    try { return await createWorktree(repo, "projK", "task-k", {}, undefined, undefined, {}).then((i) => ({ i }), (e) => ({ e })); }
    finally { fs.renameSync = orig; }
  })();
  check(`(K) the spawn still succeeds and sets the residue aside (err: ${res0.e?.message?.split("\n")[0]?.slice(0, 100) ?? "none"})`, !!res0.i?.setAsideWorktree);
  check("(K) the failure to neutralise the aside's `.git` link is surfaced on WorktreeInfo", typeof res0.i?.setAsideLinkNotNeutralised === "string" && res0.i.setAsideLinkNotNeutralised.length > 0);
}

// ---------------- (H2) the add-failure cleanup never force-removes a human-locked record ----------------
{
  const repo = mkRepo();
  const target = resolveWorktreePath("projH2", "task-h2");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b stale-h2 "${target}"`);
  fs.writeFileSync(lockFile(repo, target), "held by a human");
  fs.rmSync(target, { recursive: true, force: true }); // dir gone, record human-locked: a fresh add refuses "missing but locked"
  let err = null;
  await createWorktree(repo, "projH2", "task-h2", {}, undefined, undefined, { addCleanupRetryDelayMs: 600_000 }).catch((e) => { err = e; });
  check("(H2) setup: the spawn failed on the human lock", err !== null);
  check("(H2) THE OUTCOME: the human-locked record still exists, with its reason, afterwards", fs.existsSync(lockFile(repo, target)) && fs.readFileSync(lockFile(repo, target), "utf8").trim() === "held by a human");
  check("(H2) no retry was armed for it", !hasPendingAddCleanupRetry(target));
}

// ---------------- (N) the sweep reads ownership AFTER taking the lock (no snapshot before it) ----------------
{
  const repo = mkRepo();
  const root = mkdtempManaged("lwif-root-");
  const wt = path.join(root, "wn");
  git(repo, `worktree add -q -b bn "${wt}"`);
  fs.writeFileSync(lockFile(repo, wt), "initializing");
  const owned = new Set();
  const factory = (repoPathArg) => {
    const real = realSimpleGit(repoPathArg);
    return {
      raw: async (args) => {
        const out = await real.raw(args);
        // The owning row appears AFTER the sweep started (it is inside the lock, past its list read).
        if (gitSubSubcommand(args).subSub === "list") owned.add(path.resolve(wt));
        return out;
      },
    };
  };
  const r = await sweepLockedInitializingWorktrees(repo, { ownsPath: (p) => owned.has(path.resolve(p)), worktreesRoot: root, gitFactory: factory, timeoutMs: 5000 });
  check("(N) a row inserted after the sweep began (before the candidate is judged) keeps the worktree", r.skippedOwned.length === 1 && r.reaped.length === 0 && fs.existsSync(wt) && fs.existsSync(lockFile(repo, wt)));
}

// ---------------- (B2) rename FIRST: a held dir leaves the lock in place (win32: a child's cwd blocks the rename) ----------------
{
  const repo = mkRepo();
  const target = mkResidue(repo, "projB2", "task-b2");
  fs.writeFileSync(path.join(target, "WORK.txt"), "partial");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: target, stdio: "ignore", windowsHide: true });
  const childPid = child.pid;
  const attempt = () => createWorktree(repo, "projB2", "task-b2", {}, undefined, undefined, {}).then((i) => ({ i }), (e) => ({ e }));
  const healed = (r) => !!r.i?.setAsideWorktree && fs.existsSync(path.join(r.i.setAsideWorktree, "WORK.txt")) && !fs.existsSync(lockFile(repo, target));
  const why = (r) => r.e?.message?.split("\n")[0]?.slice(0, 120) ?? "none";
  try {
    check("(B2) setup: a child process holds the residue dir as its cwd", typeof childPid === "number");
    const first = await attempt();
    if (process.platform === "win32") {
      check(`(B2) spawn 1 is REFUSED (rename failed; err: ${first.e?.message?.split("\n")[0]?.slice(0, 120) ?? "none"})`, !!first.e && !first.i);
      check("(B2) THE LOCK IS STILL PRESENT after the failed rename (never unlocked first)", fs.existsSync(lockFile(repo, target)) && asidesOf(target).length === 0);
      const second = await attempt();
      check("(B2) spawn 2 is ALSO refused — the residue is never silently reused", !!second.e && !second.i && fs.existsSync(lockFile(repo, target)) && fs.existsSync(path.join(target, "WORK.txt")));
    } else {
      // A cwd-held dir renames off win32, so spawn 1 already heals.
      check(`(B2) spawn 1 heals despite the cwd holder and sets the residue aside (err: ${why(first)})`, healed(first));
      console.log("SKIP  (B2) the refusal legs need a rename a cwd holder can block — win32 only");
    }
  } finally {
    try { process.kill(childPid); } catch { /* already gone */ }
    // Probe able to see a live process: signal 0 throws ESRCH once the captured pid is gone.
    await until(() => { try { process.kill(childPid, 0); return false; } catch { return true; } }, 10_000);
  }
  if (process.platform === "win32") { // elsewhere spawn 1 already healed; there is nothing left to set aside
    const third = await attempt();
    check(`(B2) once the dir is free the heal succeeds and sets it aside (err: ${why(third)})`, healed(third));
  }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
