import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2f7474ed — node-pty@1.1.0's win32 non-DLL ConPTY kill() must never `process.kill()` a stale,
// spawn-time pid ~5 s after the tree died (the pid Windows may have handed to an unrelated process).
//
// SECTIONS
//  A. (any platform) source scan: no bare `<x>.pty.kill()` outside the `killPtyIdentitySafe` chokepoint, and
//     every known hard-kill site routes through it. Positive control: the scanner flags a synthetic bare kill.
//  B. (any platform) fail-closed behaviour of the helper on FAKE pty objects with process.platform forced to win32.
//  C. (win32) node-pty parity pin: WindowsPtyAgent.prototype._getConsoleProcessList exists and kill() calls it.
//  D. (win32) REAL pty: the instrument sees the stale kill when the helper is bypassed (positive control, same
//     run) and sees NOTHING through the helper; the helper's tree (tracked by pid + creationTime) is dead.
//
// SAFETY: this test spawns and observes ONLY its own ptys. `process.kill` is replaced by a RECORDER for the whole
// run and never executes a kill — no pid is ever signalled by this file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-2f74-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
requireHermeticEnv();

const { killPtyIdentitySafe, _resetKillPtyIdentitySafeWarnForTest, enumerateWin32SweepRows } = await import("../dist/pty/host.js");
const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- A. source scan
function stripComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1"); }
/** Count bare `pty.kill(` / `pty?.kill(` / `pty.destroy(` calls (any receiver ending in `pty`: `live.pty`, a local, a param; WindowsTerminal.destroy() calls kill()) in already-comment-stripped TS source. */
const BARE_KILL_RE = /\bpty\??\.(kill|destroy)\s*\(/g;
function bareKills(src) { return (src.match(BARE_KILL_RE) ?? []).length; }
/** Remove the ONE allowlisted chokepoint (the body of `killPtyIdentitySafe`, which must itself hold exactly one such call). */
function splitChokepoint(src) {
  const m = src.match(/export function killPtyIdentitySafe\([\s\S]*?\r?\n\}\r?\n/);
  if (!m) return { rest: src, inside: 0 };
  return { rest: src.replace(m[0], ""), inside: bareKills(m[0]) };
}
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}
check("[A control] the scanner flags a synthetic bare `live.pty.kill()`", bareKills(stripComments("live.killed = true;\nlive.pty.kill();\n")) === 1);
check("[A control] the scanner ignores a commented-out bare kill", bareKills(stripComments("// live.pty.kill();\n/* live.pty.kill(); */\n")) === 0);
for (const [form, code] of [
  ["local `pty.kill()`", "function f(pty) { pty.kill(); }"],
  ["optional `live.pty?.kill()`", "live.pty?.kill();"],
  ["aliased local `const pty = live.pty; pty.kill()`","const pty = live.pty; pty.kill();"],
  ["`live.pty.destroy()`", "live.pty.destroy();"],
  ["`pty.destroy()` on a param", "function f(pty) { pty.destroy(); }"],
]) check(`[A control] the scanner flags a synthetic bypass: ${form}`, bareKills(stripComments(code)) === 1);
const srcRoot = path.join(here, "..", "src");
const hostSrcFull = stripComments(fs.readFileSync(path.join(srcRoot, "pty", "host.ts"), "utf8"));
const choke = splitChokepoint(hostSrcFull);
check(`[A] the allowlisted chokepoint killPtyIdentitySafe holds EXACTLY one raw pty kill (found ${choke.inside})`, choke.inside === 1);
const offenders = walk(srcRoot).filter((f) => {
  const s = stripComments(fs.readFileSync(f, "utf8"));
  return bareKills(f === path.join(srcRoot, "pty", "host.ts") ? choke.rest : s) > 0;
});
check(`[A] no bare \`pty.kill()\`/\`pty.destroy()\` anywhere under src/ outside the chokepoint (offenders: ${offenders.map((f) => path.relative(srcRoot, f)).join(", ") || "none"})`, offenders.length === 0);
const hostSrc = hostSrcFull;
const routed = (hostSrc.match(/killPtyIdentitySafe\(live\.pty,/g) ?? []).length;
// stop() hard, escalateGracefulStop stage 3, stopCodex hard branch, stopCodex stage-3 backstop.
check(`[A] host.ts routes all 4 known hard-kill sites through killPtyIdentitySafe (found ${routed})`, routed === 4);

// ---------------------------------------------------------------- B. fail-closed on fake ptys
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
function withPlatform(p, fn) {
  Object.defineProperty(process, "platform", { value: p, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, "platform", realPlatform); }
}
function fakePty(agent) { const f = { kills: 0, kill() { f.kills++; } }; if (agent !== undefined) f._agent = agent; return f; }
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => { warns.push(a.join(" ")); };
try {
  const hook = () => Promise.resolve([4242]);
  const a1 = { _useConptyDll: false, _getConsoleProcessList: hook };
  const f1 = fakePty(a1);
  withPlatform("win32", () => killPtyIdentitySafe(f1, "s1"));
  check("[B] win32 non-DLL: kill() still called exactly once", f1.kills === 1);
  check("[B] win32 non-DLL: hook replaced (no longer the original)", a1._getConsoleProcessList !== hook);
  check("[B] win32 non-DLL: replaced hook resolves [] (node-pty's forEach kills nothing)", JSON.stringify(await a1._getConsoleProcessList()) === "[]");

  const a2 = { _useConptyDll: true, _getConsoleProcessList: hook };
  withPlatform("win32", () => killPtyIdentitySafe(fakePty(a2), "s2"));
  check("[B] win32 DLL path: hook left untouched", a2._getConsoleProcessList === hook);

  const a3 = { _useConptyDll: false, _getConsoleProcessList: hook };
  withPlatform("linux", () => killPtyIdentitySafe(fakePty(a3), "s3"));
  check("[B] non-win32: hook left untouched", a3._getConsoleProcessList === hook);

  _resetKillPtyIdentitySafeWarnForTest(); warns.length = 0;
  const f4 = fakePty({ _useConptyDll: false }); // hook missing (a node-pty bump)
  withPlatform("win32", () => killPtyIdentitySafe(f4, "s4"));
  check("[B] hook missing: kill() still called (fail-closed to node-pty's own behaviour)", f4.kills === 1);
  check("[B] hook missing: a loud warning is logged", warns.length === 1 && /_getConsoleProcessList/.test(warns[0]));
  const f5 = fakePty({ _useConptyDll: false, _getConsoleProcessList: "not-a-function" });
  withPlatform("win32", () => killPtyIdentitySafe(f5, "s5"));
  check("[B] hook not a function: kill() still called, warning logged ONCE only (no second warn)", f5.kills === 1 && warns.length === 1);
  _resetKillPtyIdentitySafeWarnForTest(); warns.length = 0;
  const f6 = fakePty(undefined); // no _agent at all
  let threw = false;
  try { withPlatform("win32", () => killPtyIdentitySafe(f6, "s6")); } catch { threw = true; }
  check("[B] no _agent: never throws, kill() still called, warns", !threw && f6.kills === 1 && warns.length === 1);
} finally { console.warn = origWarn; }

// ---------------------------------------------------------------- C + D. win32 real pty
if (process.platform !== "win32") {
  console.log("WARN  SKIP  pty-hard-stop-win32-no-stale-pid-kill.mjs sections C+D — win32-only (node-pty ConPTY kill path); process.platform !== 'win32' here.");
  console.log(failures === 0 ? "ALL PASS (A+B only)" : `${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

const require = createRequire(import.meta.url);
const { WindowsPtyAgent } = require("node-pty/lib/windowsPtyAgent.js");
check("[C parity] WindowsPtyAgent.prototype._getConsoleProcessList is a function (the hook killPtyIdentitySafe neutralizes)",
  typeof WindowsPtyAgent.prototype._getConsoleProcessList === "function");
check("[C parity] WindowsPtyAgent.prototype.kill still calls _getConsoleProcessList (the stale-pid kill path exists as analysed)",
  /_getConsoleProcessList\s*\(/.test(WindowsPtyAgent.prototype.kill.toString()));
check("[C parity] ...and still falls back to [innerPid] on timeout (the stale pid)",
  /\[\s*_this\._innerPid\s*\]/.test(WindowsPtyAgent.prototype._getConsoleProcessList.toString()));

const { spawn: spawnPty } = require("node-pty");
const kills = []; // { pid, t }
const t0 = performance.now();
const realProcessKill = process.kill;
process.kill =(pid, sig) => { kills.push({ pid, sig, t: performance.now() - t0 }); return true; }; // RECORDER — never kills

async function spawnTree() {
  const p = spawnPty(process.env.ComSpec, ["/d", "/c", "ping -n 120 127.0.0.1 >nul"], { name: "x", cols: 80, rows: 24, useConpty: true, cwd: tmpHome });
  // node-pty >= 1.2 defers the win32 ConPTY connect: `pid` is 0 until the first output.
  await waitUntil(() => p.pid > 0, { timeoutMs: 15000, label: "node-pty reports the root pid" });
  const rootPid = p.pid;
  let tree = [];
  await waitUntil(async () => {
    const rows = await enumerateWin32SweepRows();
    const byParent = new Map();
    for (const r of rows) { (byParent.get(r.ppid) ?? byParent.set(r.ppid, []).get(r.ppid)).push(r); }
    const root = rows.find((r) => r.pid === rootPid);
    if (!root || root.creationTime == null) return false;
    const out = [root]; const q = [rootPid];
    while (q.length) { for (const c of byParent.get(q.shift()) ?? []) { out.push(c); q.push(c.pid); } }
    tree = out;
    return out.length >= 2 && out.every((r) => r.creationTime != null); // root + ping descendant
  }, { timeoutMs: 20000, intervalMs: 200, label: "own pty tree enumerated (root + ping)" });
  const exited = new Promise((r) => p.onExit(() => r(performance.now() - t0)));
  return { p, rootPid, tree: tree.map((r) => ({ pid: r.pid, creationTime: r.creationTime })), exited };
}
async function survivors(tree) {
  const rows = await enumerateWin32SweepRows();
  return tree.filter((t) => rows.some((r) => r.pid === t.pid && r.creationTime === t.creationTime)); // pid AND creation time
}

try {
  const [ctl, fixed, raw] = await Promise.all([spawnTree(), spawnTree(), spawnTree()]);
  check(`[D sanity] all own trees enumerated with >=2 members (control=${ctl.tree.length}, fixed=${fixed.tree.length}, raw=${raw.tree.length})`, ctl.tree.length >= 2 && fixed.tree.length >= 2 && raw.tree.length >= 2);

  // node-pty >= 1.2.0-beta.18's console-list agent catches AttachConsole's failure and answers [], so its own
  // kill() no longer falls back to the dead spawn-time pid after 5 s (the 1.1.0 behaviour this card's hazard
  // came from). The CONTROL therefore re-creates the 1.1.0 outcome on its own instance — the delayed list
  // resolves [innerPid] after ~5 s, exactly what 1.1.0's timeout fallback produced — so the recorder is still
  // proven able to see a stale kill, and the helper is still proven to prevent one. The `raw` tree is the
  // UNMODIFIED installed node-pty with the helper bypassed: its outcome is reported, not asserted.
  ctl.p._agent._getConsoleProcessList = () => new Promise((resolve) => setTimeout(() => resolve([ctl.rootPid]), 5000));

  const killedAt = performance.now() - t0;
  ctl.p.kill();                                    // BYPASS the helper = pre-fix behaviour (positive control)
  raw.p.kill();                                    // installed node-pty, helper bypassed (informational)
  killPtyIdentitySafe(fixed.p, "fixed-session");   // the production chokepoint

  const staleKill = (pid) => kills.some((k) => k.pid === pid && k.t > killedAt);
  // Anchored to the observable: the control's stale kill (~+5 s after the kill) — the same window the fixed one must also have passed.
  let ctlSaw = true;
  await waitUntil(() => staleKill(ctl.rootPid), { timeoutMs: 9000, intervalMs: 100, label: "control: node-pty's stale-pid process.kill observed" }).catch(() => { ctlSaw = false; });
  check("[D control] with the helper BYPASSED the recorder observes node-pty's delayed process.kill on the dead spawn-time pid (instrument can see the bug)", ctlSaw);
  const ctlEvt = kills.find((k) => k.pid === ctl.rootPid && k.t > killedAt);
  const ctlExit = await ctl.exited;
  check(`[D control] that kill landed AFTER the root had already exited (exit +${Math.round(ctlExit - killedAt)}ms, stale kill +${ctlEvt ? Math.round(ctlEvt.t - killedAt) : "?"}ms)`, !!ctlEvt && ctlEvt.t > ctlExit);

  await raw.exited;
  const rawStale = kills.some((k) => k.pid === raw.rootPid && k.t > killedAt);
  check(`[D upstream] (informational) installed node-pty with the helper bypassed ${rawStale ? "STILL issues a delayed stale-pid kill" : "issues no delayed stale-pid kill (observed up to the control's window)"}`, true);

  const fixedExit = await fixed.exited;
  check("[D THE FIX] through the helper NO process.kill was attempted on the fixed session's root pid after the kill (control's window has elapsed)", !staleKill(fixed.rootPid));
  check("[D THE FIX] ...nor on any pid of the fixed tree", !fixed.tree.some((t) => staleKill(t.pid)));
  check(`[D THE FIX] the fixed session's pty root exited promptly (+${Math.round(fixedExit - killedAt)}ms)`, fixedExit - killedAt < 4000);
  const left = await survivors(fixed.tree);
  check(`[D descendants] no live process of the fixed session's own tree survives (pid+creationTime tracked: ${fixed.tree.map((t) => t.pid).join(",")}; survivors: ${left.map((t) => t.pid).join(",") || "none"})`, left.length === 0);
  const ctlLeft = await survivors(ctl.tree);
  check(`[D descendants] (control tree, informational) survivors: ${ctlLeft.map((t) => t.pid).join(",") || "none"}`, true);
} finally {
  process.kill = realProcessKill;
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
