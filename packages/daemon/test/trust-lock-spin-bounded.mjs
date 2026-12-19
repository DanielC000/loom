import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 1e2bdb9c (CR 3406a1e2 triage) — withTrustLock must never spin: an unstattable lock path and a stale
// lock that cannot be removed both used to `continue` straight back into the acquire, skipping the poll
// sleep AND the deadline — one spawn pinned at 100% CPU forever (a dangling symlink, a directory at the
// lock path, a delete Windows refuses). Both now go through the sleep + deadline, then DEGRADE with the
// same semantics as any busy lock: best-effort runs `fn`, `requireLock` skips it, with a descriptive reason.
//
// A pre-fix spin must FAIL here, not hang the run: every case counts the stat calls the acquire loop
// makes and, after SPIN_LIMIT of them, deletes the lock so a spinning loop can finally acquire and exit
// (the count then proves it spun).
//
// ⛔ Never touches the real ~/.claude.json (CLAUDE_CONFIG_DIR + HOME redirected to a scratch root).
// Run after build: node test/trust-lock-spin-bounded.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const root = path.join(os.tmpdir(), `lt-spin-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(root, "loom-home", "logs"), { recursive: true });
process.env.LOOM_HOME = path.join(root, "loom-home");
const fakeHome = path.join(root, "home");
fs.mkdirSync(fakeHome, { recursive: true });
const saved = Object.fromEntries(["CLAUDE_CONFIG_DIR", "LOOM_TRUST_LOCK_MS", "HOME", "USERPROFILE"].map((k) => [k, process.env[k]]));
// Resolved BEFORE HOME/USERPROFILE point at the fake home (os.homedir() reads them), or the "real file
// untouched" check below would be vacuous.
const realClaudeJson = path.join(os.homedir(), ".claude.json");
const realBefore = fs.existsSync(realClaudeJson) ? fs.readFileSync(realClaudeJson) : null;
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const {
  ensureTrusted, pruneDeadWorktreeClaudeConfigEntries,
  __setLockStatSyncForTest, __setLockRenameSyncForTest, __clearKnownStuckIncarnationsForTest,
} = await import("../dist/pty/claude-config.js");

const SPIN_LIMIT = 3000;
const DEADLINE_MS = 300;
const enoent = () => Object.assign(new Error("ENOENT: simulated"), { code: "ENOENT" });
const eperm = () => Object.assign(new Error("EPERM: simulated"), { code: "EPERM" });
const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
const warns = [];
const realWarn = console.warn;
console.warn = (...a) => { warns.push(a.join(" ")); };
let n = 0;
function newCase() {
  const dir = path.join(root, `c${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.LOOM_TRUST_LOCK_MS = String(DEADLINE_MS);
  warns.length = 0;
  __clearKnownStuckIncarnationsForTest();
  return { dir, claudeJson: path.join(dir, ".claude.json"), lockPath: path.join(dir, ".claude.json.loom-lock"), proj: path.join(root, `p${n}`), stats: 0 };
}
/** Stat seam: counts calls, delegates to `inner`, and frees the lock after SPIN_LIMIT so a spin terminates. */
function countStat(c, inner) {
  __setLockStatSyncForTest((p) => {
    if (++c.stats === SPIN_LIMIT) { try { fs.rmSync(c.lockPath, { recursive: true, force: true }); } catch { /* */ } }
    return inner(p);
  });
}
const realStat = (p) => fs.statSync(p, { bigint: true });
const trusted = (c) => { try { return JSON.parse(fs.readFileSync(c.claudeJson, "utf8")).projects?.[path.resolve(c.proj).replace(/\\/g, "/")]?.hasTrustDialogAccepted === true; } catch { return false; } };
const timed = (fn) => { const t = performance.now(); const r = fn(); return { r, ms: performance.now() - t }; };
const reset = () => { __setLockStatSyncForTest(); __setLockRenameSyncForTest(); };

try {
  // ---- S1: the lock path cannot be stat'ed (a dangling symlink in effect: create says EEXIST, stat says ENOENT)
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce: "s1" }));
    countStat(c, () => { throw enoent(); });
    const { r, ms } = timed(() => ensureTrusted(c.proj));
    reset();
    check(`(S1) an unstattable lock does not spin: ${c.stats} stat calls (< 200)`, c.stats < 200);
    check(`(S1) it degrades at the deadline, not early and not never (${Math.round(ms)}ms)`, ms >= DEADLINE_MS * 0.8 && ms < 5000);
    check("(S1) best-effort degrade: the write still ran, locked:false, with a descriptive reason",
      r.locked === false && trusted(c) && /could not be inspected/.test(r.reason ?? ""));
  }

  // ---- S1 with requireLock (the bulk prune): skipped, no write -------------------------------------------
  {
    const c = newCase();
    const worktreesRoot = path.join(root, "wt-root");
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const key = path.join(worktreesRoot, "proj", "task-gone").replace(/\\/g, "/");
    fs.writeFileSync(c.claudeJson, JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: true } } }, null, 2));
    const before = fs.readFileSync(c.claudeJson, "utf8");
    fs.writeFileSync(c.lockPath, "");
    countStat(c, () => { throw enoent(); });
    const { r, ms } = timed(() => pruneDeadWorktreeClaudeConfigEntries({ dryRun: false, worktreesRoot }));
    reset();
    check(`(S1r) requireLock + unstattable lock: aborted lock-unavailable, no write, bounded (${c.stats} stats, ${Math.round(ms)}ms)`,
      r.aborted === "lock-unavailable" && fs.readFileSync(c.claudeJson, "utf8") === before && c.stats < 200);
  }

  // ---- S2: a stale lock that cannot be removed (the move-aside is refused) ------------------------------
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, JSON.stringify({ pid: dead, acquiredAt: 1, nonce: "s2" }));
    countStat(c, realStat);
    let renames = 0;
    __setLockRenameSyncForTest(() => { renames++; throw eperm(); });
    const { r, ms } = timed(() => ensureTrusted(c.proj));
    reset();
    check(`(S2) an unremovable stale lock does not spin: ${c.stats} stat / ${renames} rename calls (< 200)`, c.stats < 200 && renames < 200);
    check(`(S2) it degrades at the deadline (${Math.round(ms)}ms)`, ms >= DEADLINE_MS * 0.8 && ms < 5000);
    check("(S2) best-effort degrade: the write ran, locked:false, reason names the failed removal",
      r.locked === false && trusted(c) && /could not be removed/.test(r.reason ?? ""));
    check("(S2) the unremoved stale lock is left in place (never deleted by the degrade)", fs.existsSync(c.lockPath));
  }
  {
    const c = newCase();
    const worktreesRoot = path.join(root, "wt-root2");
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const key = path.join(worktreesRoot, "proj", "task-gone").replace(/\\/g, "/");
    fs.writeFileSync(c.claudeJson, JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: true } } }, null, 2));
    const before = fs.readFileSync(c.claudeJson, "utf8");
    fs.writeFileSync(c.lockPath, JSON.stringify({ pid: dead, acquiredAt: 1, nonce: "s2r" }));
    countStat(c, realStat);
    __setLockRenameSyncForTest(() => { throw eperm(); });
    const r = pruneDeadWorktreeClaudeConfigEntries({ dryRun: false, worktreesRoot });
    reset();
    check(`(S2r) requireLock + unremovable stale lock: aborted lock-unavailable, no write, bounded (${c.stats} stats)`,
      r.aborted === "lock-unavailable" && fs.readFileSync(c.claudeJson, "utf8") === before && c.stats < 200);
  }

  // ---- S2d: a real DIRECTORY at the lock path past the ceiling (rmSync without `recursive` throws on it) ----
  {
    const c = newCase();
    fs.mkdirSync(c.lockPath);
    const old = (Date.now() - 10 * 60_000) / 1000;
    fs.utimesSync(c.lockPath, old, old);
    countStat(c, realStat);
    const { r, ms } = timed(() => ensureTrusted(c.proj));
    reset();
    check(`(S2d) a directory at the lock path terminates promptly without spinning (${c.stats} stats, ${Math.round(ms)}ms)`, c.stats < 200 && ms < 5000);
    check("(S2d) the spawn-path write still completed (never newly fatal)", trusted(c) && typeof r.locked === "boolean");
  }
} finally {
  reset();
  console.warn = realWarn;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const realAfter = fs.existsSync(realClaudeJson) ? fs.readFileSync(realClaudeJson) : null;
  check("the real ~/.claude.json was not touched", (realBefore === null && realAfter === null) || (realBefore !== null && realAfter !== null && realBefore.equals(realAfter)));
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
