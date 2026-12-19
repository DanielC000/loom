import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 1e2bdb9c — the ~/.claude.json trust lock must never delete a NEWER holder's lock.
//
// Two windows, each reproduced deterministically in ONE process through test-only seams:
//  W1 break-then-rm: a waiter judges lock L1 abandoned (dead holder pid), but before it deletes, another
//     process removes L1 and creates a live holder's L2; a bare rmSync(lockPath) then deletes L2 and two
//     writers both "hold" the lock. Driven through `__setLockBreakInterposerForTest` (the instant between
//     the verdict and the removal), for BOTH break sites: withTrustLock (via ensureTrusted) and
//     tryTrustLockOnce (via removeClaudeConfigEntryForWorktree).
//  W2 stale release: a holder whose guarded section outlived the ceiling had its lock broken and re-taken;
//     its release must leave the new holder's lock. Driven by swapping the lock file inside the held span
//     (the lock-hold observer for withTrustLock, the stat seam for tryTrustLockOnce).
// Plus: identity falls back to content when ino is unusable (0n), a mismatch's put-back never clobbers and
// warns on a possible double hold (metadata only), a restored-but-orphaned lock is still breakable, and the
// new holder content stays readable by the PRE-1e2bdb9c parser (mixed-version fleets share one ~/.claude.json).
//
// ⛔ Never touches the real ~/.claude.json: CLAUDE_CONFIG_DIR + HOME are redirected to a scratch root.
// Run after build: node test/trust-lock-break-release-race.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const root = path.join(os.tmpdir(), `lt-race-${Date.now().toString(36)}-${process.pid}`);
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

const cc = await import("../dist/pty/claude-config.js");
const {
  ensureTrusted, shouldBreakLock, removeClaudeConfigEntryForWorktree,
  __setLockBreakInterposerForTest, __setLockRenameSyncForTest, __setLockStatSyncForTest, __setLockLinkSyncForTest,
  __setLockContentReadForTest, __setOpenSyncForTest,
  __setLockHoldObserverForTest, __setStatSyncForTest, __clearKnownStuckIncarnationsForTest,
} = cc;

const mintDeadPid = () => spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
const holder = (pid, nonce, acquiredAt = Date.now()) => JSON.stringify({ pid, acquiredAt, nonce });
const warns = [];
const realWarn = console.warn;
console.warn = (...a) => { warns.push(a.join(" ")); };
let caseN = 0;
function newCase() {
  const dir = path.join(root, `c${++caseN}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.LOOM_TRUST_LOCK_MS = "400";
  warns.length = 0;
  __clearKnownStuckIncarnationsForTest();
  return { dir, claudeJson: path.join(dir, ".claude.json"), lockPath: path.join(dir, ".claude.json.loom-lock"), proj: path.join(root, `proj${caseN}`) };
}
const resetSeams = () => {
  __setLockBreakInterposerForTest(); __setLockRenameSyncForTest(); __setLockStatSyncForTest();
  __setLockHoldObserverForTest(); __setStatSyncForTest(); __setLockLinkSyncForTest();
  __setLockContentReadForTest(); __setOpenSyncForTest();
};
const asideFiles = (dir) => fs.readdirSync(dir).filter((n) => n.includes(".aside-"));
const readLock = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
const settleImmediates = () => new Promise((r) => setImmediate(r));
const trusted = (c) => { try { return JSON.parse(fs.readFileSync(c.claudeJson, "utf8")).projects?.[path.resolve(c.proj).replace(/\\/g, "/")]?.hasTrustDialogAccepted === true; } catch { return false; } };

try {
  const dead1 = mintDeadPid();
  const dead2 = mintDeadPid();
  const L1 = holder(dead1, "l1", 1);
  const LIVE = (n) => holder(process.pid, n);

  // ---- POSITIVE CONTROLS: the seams/fix don't break the ordinary paths -------------------------------
  {
    const c = newCase();
    const r = ensureTrusted(c.proj);
    check("(P1) an ordinary acquire+release: locked, entry trusted, lock removed, no aside junk",
      r.locked === true && trusted(c) && !fs.existsSync(c.lockPath) && asideFiles(c.dir).length === 0);
  }
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, L1);
    const r = ensureTrusted(c.proj);
    check("(P2) a dead holder's lock with NO race is still broken and re-acquired", r.locked === true && trusted(c) && !fs.existsSync(c.lockPath));
  }

  // ---- W1a: break-then-rm at withTrustLock ------------------------------------------------------------
  {
    const c = newCase();
    const L2 = LIVE("l2");
    fs.writeFileSync(c.lockPath, L1);
    let fired = 0;
    __setLockBreakInterposerForTest((lp) => { fired++; fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(W1a) the interposer fired exactly once (the break verdict was reached)", fired === 1);
    check("(W1a) the NEWER holder's lock survives the break (not deleted by the stale verdict)", readLock(c.lockPath) === L2);
    check("(W1a) not claimed as held while a live holder owns it (degraded, fn still ran)", r.locked === false && trusted(c));
    check("(W1a) no aside junk left behind", asideFiles(c.dir).length === 0);
  }

  // ---- W1b: break-then-rm at tryTrustLockOnce ---------------------------------------------------------
  {
    const c = newCase();
    const L2 = LIVE("l2b");
    fs.writeFileSync(c.lockPath, L1);
    let fired = 0;
    __setLockBreakInterposerForTest((lp) => { fired++; fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    removeClaudeConfigEntryForWorktree(path.join(root, "gone-worktree-b"));
    await settleImmediates(); // the prune body runs synchronously inside the setImmediate queued first
    resetSeams();
    check("(W1b) the interposer fired exactly once", fired === 1);
    check("(W1b) tryTrustLockOnce leaves the NEWER holder's lock in place", readLock(c.lockPath) === L2);
    check("(W1b) no aside junk left behind", asideFiles(c.dir).length === 0);
  }

  // ---- W2a: stale release at withTrustLock ------------------------------------------------------------
  {
    const c = newCase();
    const B = LIVE("holder-b");
    __setLockHoldObserverForTest(() => { fs.rmSync(c.lockPath); fs.writeFileSync(c.lockPath, B); });
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(W2a) the write itself ran under the lock", r.locked === true && trusted(c));
    check("(W2a) our release leaves the NEXT holder's lock in place", readLock(c.lockPath) === B);
    check("(W2a) a metadata-only warning names the replaced lock",
      warns.some((w) => /replaced by another holder/.test(w)) && !warns.some((w) => w.includes(root)));
  }

  // ---- W2b: stale release at tryTrustLockOnce ---------------------------------------------------------
  {
    const c = newCase();
    const B = LIVE("holder-b2");
    let swapped = 0;
    __setStatSyncForTest((p, o) => { if (swapped++ === 0) { fs.rmSync(c.lockPath); fs.writeFileSync(c.lockPath, B); } return fs.statSync(p, o); });
    removeClaudeConfigEntryForWorktree(path.join(root, "gone-worktree-b2"));
    await settleImmediates();
    resetSeams();
    check("(W2b) the held span was reached (stat seam fired)", swapped >= 1);
    check("(W2b) releaseTrustLockOnce leaves the NEXT holder's lock in place", readLock(c.lockPath) === B);
  }

  // ---- ino unusable (0n): identity must fall back to content -------------------------------------------
  {
    const c = newCase();
    const L2 = LIVE("l2-ino0");
    fs.writeFileSync(c.lockPath, L1);
    __setLockStatSyncForTest(() => ({ dev: 1n, ino: 0n, mtimeMs: BigInt(Date.now()) }));
    __setLockBreakInterposerForTest((lp) => { fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    ensureTrusted(c.proj);
    resetSeams();
    check("(I1) with ino 0n everywhere, a DIFFERENT content is still recognised as a different holder", readLock(c.lockPath) === L2);
  }
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, L1);
    __setLockStatSyncForTest(() => ({ dev: 1n, ino: 0n, mtimeMs: BigInt(Date.now()) }));
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(I2) POSITIVE CONTROL: with ino 0n and the SAME content the dead holder's lock is broken", r.locked === true && !fs.existsSync(c.lockPath));
  }

  // ---- put-back never clobbers; a possible double hold is warned about (metadata only) -----------------
  {
    const c = newCase();
    const L2 = LIVE("l2-putback");
    const L3 = LIVE("l3-takeover");
    fs.writeFileSync(c.lockPath, L1);
    __setLockBreakInterposerForTest((lp) => { fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    let n = 0;
    __setLockRenameSyncForTest((a, b) => { fs.renameSync(a, b); if (n++ === 0) fs.writeFileSync(a, L3); /* another process re-creates the lock while L2 is aside */ });
    ensureTrusted(c.proj);
    resetSeams();
    check("(E1) a lock created in the aside window is never overwritten by the put-back", readLock(c.lockPath) === L3);
    check("(E1) the possible double hold is warned about, naming the lock file but no directory",
      warns.some((w) => /possible double hold/.test(w) && w.includes(".claude.json.loom-lock") && !w.includes(root)));
    check("(E1) the set-aside copy is dropped", asideFiles(c.dir).length === 0);
  }

  // ---- a restored-but-orphaned lock is still breakable by the existing paths ---------------------------
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, L1);
    // L2's holder released while its lock sat aside (its own rename saw ENOENT) — and has since exited.
    let once = 0;
    __setLockBreakInterposerForTest((lp) => { if (once++ > 0) return; fs.rmSync(lp); fs.writeFileSync(lp, holder(dead2, "orphan-dead")); });
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(O1) a put-back lock whose holder is dead is broken by the dead-pid path and re-acquired", r.locked === true && trusted(c) && !fs.existsSync(c.lockPath));
  }
  {
    const c = newCase();
    fs.writeFileSync(c.lockPath, L1);
    let once = 0;
    __setLockBreakInterposerForTest((lp) => {
      if (once++ > 0) return;
      fs.rmSync(lp); fs.writeFileSync(lp, LIVE("orphan-aged"));
      const t = (Date.now() - 10 * 60_000) / 1000; fs.utimesSync(lp, t, t);
    });
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(O2) a put-back lock with a live-looking pid past the hard ceiling is broken by the ceiling path", r.locked === true && trusted(c) && !fs.existsSync(c.lockPath));
  }

  // ---- X1: the CEILING break must bind to the judged incarnation (CR a40c8b0c, blocking) ------------------
  // An ino-reusing (ext4) or ino-less filesystem is simulated by a constant ino. B breaks the aged lock L1
  // and creates a fresh L2 between C's stat and C's content read, so C's judged identity is L2's. The
  // verdict must be re-run on the moved-aside file: a fresh live L2 is neither aged nor dead -> put back.
  {
    const c = newCase();
    const Lold = holder(process.pid, "old-hung", 1);
    const L2 = LIVE("B-live");
    fs.writeFileSync(c.lockPath, Lold);
    const t = (Date.now() - 10 * 60_000) / 1000; fs.utimesSync(c.lockPath, t, t);
    __setLockStatSyncForTest((p) => { const s = fs.statSync(p, { bigint: true }); return { dev: s.dev, ino: 42n, mtimeMs: s.mtimeMs }; });
    let fired = 0;
    __setLockContentReadForTest((p) => { if (fired++ === 0) { fs.rmSync(c.lockPath); fs.writeFileSync(c.lockPath, L2); } return fs.readFileSync(p, "utf8"); });
    const r = ensureTrusted(c.proj);
    resetSeams();
    check("(X1) the racing swap happened inside the judged window", fired >= 1);
    check("(X1) a FRESH live lock created after the ceiling verdict is NOT deleted (constant ino, same raw)", readLock(c.lockPath) === L2);
    check("(X1) not claimed as held; no aside junk", r.locked === false && asideFiles(c.dir).length === 0);
  }

  // ---- L1: a failed put-back never clobbers and never renames the aside file back -----------------------
  {
    const c = newCase();
    const L2 = LIVE("l2-linkfail");
    fs.writeFileSync(c.lockPath, L1);
    let once = 0;
    __setLockBreakInterposerForTest((lp) => { if (once++ > 0) return; fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    __setLockLinkSyncForTest(() => { throw Object.assign(new Error("EPERM: simulated"), { code: "EPERM" }); });
    ensureTrusted(c.proj);
    resetSeams();
    const asides = asideFiles(c.dir);
    check("(L1) the aside copy of the live holder's lock is LEFT in place (not deleted)", asides.length === 1 && readLock(path.join(c.dir, asides[0])) === L2);
    check("(L1) nothing was renamed back over the path (the path is free again, not L2)", readLock(c.lockPath) !== L2);
    check("(L1) a metadata-only 'not restored / possible double hold' warning is emitted",
      warns.some((w) => /not restored/.test(w) && /possible double hold/.test(w) && w.includes(".claude.json.loom-lock") && !w.includes(root)));
  }

  // ---- U1: an all-unknown owned identity never removes -------------------------------------------------
  {
    const c = newCase();
    // The create succeeds on disk but hands back a bogus fd: fstat and the content write both fail, so the
    // owned identity has neither a usable ino nor content.
    __setOpenSyncForTest((p) => { fs.closeSync(fs.openSync(p, "wx")); return 987654; });
    ensureTrusted(c.proj);
    resetSeams();
    check("(U1) an all-unknown identity is never removed on release (left for the stale-lock paths)", fs.existsSync(c.lockPath));
    check("(U1) and says so in a metadata-only warning", warns.some((w) => /was not released/.test(w)) && !warns.some((w) => w.includes(root)));
  }

  // ---- M1: after a mismatch the stuck-incarnation memo keys the LIVE holder ------------------------------
  {
    const c = newCase();
    const L2 = LIVE("l2-memo");
    fs.writeFileSync(c.lockPath, L1);
    let once = 0;
    __setLockBreakInterposerForTest((lp) => { if (once++ > 0) return; fs.rmSync(lp); fs.writeFileSync(lp, L2); });
    ensureTrusted(c.proj); // waits the whole deadline on the live holder, memoising it
    resetSeams();
    const t0 = performance.now();
    ensureTrusted(path.join(root, "proj-memo-2"));
    const ms = performance.now() - t0;
    check(`(M1) a second call against the same live holder degrades immediately via the memo (${Math.round(ms)}ms, < 200)`, ms < 200);
  }

  // ---- holder content: nonce is an extra key an OLDER parser still reads --------------------------------
  {
    // The pre-1e2bdb9c parser (sha:26bfb8e7 claude-config.ts readLockHolderContent), verbatim logic.
    const oldParse = (raw) => {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
        if (typeof parsed.acquiredAt !== "number") return null;
        return { pid: parsed.pid, acquiredAt: parsed.acquiredAt };
      } catch { return null; }
    };
    const c = newCase();
    const seen = [];
    __setLockHoldObserverForTest(() => seen.push(readLock(c.lockPath)));
    ensureTrusted(c.proj);
    const c2 = newCase();
    __setLockHoldObserverForTest(() => seen.push(readLock(c2.lockPath)));
    ensureTrusted(c2.proj);
    resetSeams();
    const [a, b] = seen.map((s) => ({ raw: s, parsed: s ? JSON.parse(s) : null }));
    check("(C1) the real holder content carries pid, acquiredAt and a string nonce",
      a.parsed?.pid === process.pid && typeof a.parsed?.acquiredAt === "number" && typeof a.parsed?.nonce === "string" && a.parsed.nonce.length >= 8);
    check("(C1) two acquisitions mint distinct nonces", a.parsed?.nonce !== b.parsed?.nonce);
    const o = oldParse(a.raw);
    check("(C1) the PRE-change parser reads the new content as a valid holder with the same pid/acquiredAt",
      o !== null && o.pid === a.parsed.pid && o.acquiredAt === a.parsed.acquiredAt);
    // The CURRENT parser (through shouldBreakLock): the extra key must not make a dead/alive verdict "unknown".
    const lp = path.join(root, "verdict-lock");
    const st = () => fs.statSync(lp, { bigint: true });
    fs.writeFileSync(lp, holder(dead1, "n1", 1));
    check("(C2) current code: new-format content with a dead pid is judged breakable", shouldBreakLock(lp, st()) === true);
    fs.writeFileSync(lp, holder(process.pid, "n2"));
    check("(C2) current code: new-format content with a live pid is NOT breakable", shouldBreakLock(lp, st()) === false);
    check("(C2) the pre-change parser agrees with the current one on both (valid holder, not unknown)",
      oldParse(holder(dead1, "n1", 1)) !== null && oldParse(holder(process.pid, "n2")) !== null);
  }
} finally {
  resetSeams();
  console.warn = realWarn;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const realAfter = fs.existsSync(realClaudeJson) ? fs.readFileSync(realClaudeJson) : null;
  check("the real ~/.claude.json was not touched", (realBefore === null && realAfter === null) || (realBefore !== null && realAfter !== null && realBefore.equals(realAfter)));
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
