import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// node-pty >= 1.2 defers the win32 ConPTY connect, so `pty.pid` reads 0 for a few ms after spawn(). This test
// pins how PtyHost absorbs that, and that the installed node-pty is a version carrying the
// ptyHandles-race fix (upstream PR #922; the 0xC0000005 daemon crash in the ConPTY kill path).
//
// SECTIONS
//  A. (any platform) version floor: installed node-pty >= 1.2.0-beta.13 (first release with the fix), the
//     daemon dependency is pinned EXACT, and the pnpm patch key/file match the installed version.
//  B. (any platform) source scan: no `pty.pid` / `.pty.pid` read in src/pty/*.ts outside `readPtyPid`.
//     Positive control: the scanner flags a synthetic direct read.
//  C. (any platform) `readPtyPid` unit: 0 / negative / NaN / non-integer / undefined -> null.
//  D. (any platform, fake pty) PtyHost with a pty whose pid is 0 at spawn: live pid is null, NO identity
//     capture is armed, nothing pid-keyed runs; the pid then becomes real -> backfilled exactly once, the
//     identity capture is armed once, with THAT pid, at THAT moment.
//  E. stop BEFORE ready (pid still null): the kill reaches the pty, nothing is reaped/verified with a null
//     or 0 pid, and `process.kill` is never called with 0/null; once the pid becomes real the delayed
//     verify runs with the real pid.
//  F. exit with no pid ever reported (async spawn failure) -> events.onExit carries spawnFailed:true, no
//     reap runs; a normal exit (pid reported) carries no spawnFailed and reaps the real pid.
//
// SAFETY: `process.kill` is replaced by a RECORDER for the whole run and never executes a kill.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-dpid-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_ROOT_REAP_KILL_VERIFY_DELAY_MS = "50"; // shrink the delay, not the mechanism
requireHermeticEnv();

const logLines = []; // every console.log line, so a test can wait on the host's own observable announcements
const realConsoleLog = console.log;
console.log = (...args) => { logLines.push(args.join(" ")); realConsoleLog(...args); };

const killCalls = [];
const realKill = process.kill;
process.kill = (pid, sig) => { killCalls.push({ pid, sig }); return true; };

const { PtyHost, readPtyPid } = await import("../dist/pty/host.js");
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- A. version floor
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : null };
}
/** semver precedence: -1 / 0 / 1 */
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; }
    else if (xn !== yn) return xn ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
const FLOOR = "1.2.0-beta.13";
{
  // positive control: the comparator distinguishes the known-bad 1.1.0 from the floor, and orders prereleases.
  check("A0 comparator: 1.1.0 is below the floor", cmp(parseVersion("1.1.0"), parseVersion(FLOOR)) < 0);
  check("A0 comparator: beta.12 is below, beta.18 and a 1.2.0 GA are at/above the floor",
    cmp(parseVersion("1.2.0-beta.12"), parseVersion(FLOOR)) < 0
    && cmp(parseVersion("1.2.0-beta.18"), parseVersion(FLOOR)) > 0
    && cmp(parseVersion("1.2.0"), parseVersion(FLOOR)) > 0);
  const installed = require("node-pty/package.json").version;
  const iv = parseVersion(installed);
  check(`A1 installed node-pty ${installed} >= ${FLOOR} (carries the #922 ptyHandles lock)`, iv !== null && cmp(iv, parseVersion(FLOOR)) >= 0);
  const daemonPkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));
  check(`A2 daemon dependency on node-pty is pinned EXACT (got ${daemonPkg.dependencies["node-pty"]})`, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(daemonPkg.dependencies["node-pty"]));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "package.json"), "utf8"));
  const patched = rootPkg.pnpm?.patchedDependencies ?? {};
  const patchKey = Object.keys(patched).find((k) => k.startsWith("node-pty@"));
  check(`A3 the pnpm patch key (${patchKey}) names the installed version`, patchKey === `node-pty@${installed}`);
  check("A4 the patch file exists", !!patchKey && fs.existsSync(path.join(here, "..", "..", "..", patched[patchKey])));
}

// ---------------------------------------------------------------- B. no direct pty.pid reads
function stripComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1"); }
const DIRECT_PID_RE = /\bpty\??\.pid\b/g;
{
  const dir = path.join(here, "..", "src", "pty");
  let total = 0; const offenders = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const src = stripComments(fs.readFileSync(path.join(dir, f), "utf8"));
    const n = (src.match(DIRECT_PID_RE) ?? []).length;
    total += n;
    if (n) offenders.push(`${f}:${n}`);
  }
  check("B0 positive control: the scanner flags a synthetic direct read", (stripComments("const x = live.pty.pid;").match(DIRECT_PID_RE) ?? []).length === 1);
  check(`B1 exactly ONE direct pty.pid read in src/pty (inside readPtyPid) — found ${total} (${offenders.join(", ")})`, total === 1 && offenders.length === 1 && offenders[0].startsWith("host.ts"));
  const hostSrc = stripComments(fs.readFileSync(path.join(dir, "host.ts"), "utf8"));
  const body = /export function readPtyPid[\s\S]*?\r?\n}\r?\n/.exec(hostSrc)?.[0] ?? "";
  check("B2 that one read lives inside readPtyPid", (body.match(DIRECT_PID_RE) ?? []).length === 1);
}

// ---------------------------------------------------------------- C. readPtyPid
check("C1 readPtyPid: 0 -> null", readPtyPid({ pid: 0 }) === null);
check("C2 readPtyPid: negative -> null", readPtyPid({ pid: -1 }) === null);
check("C3 readPtyPid: NaN / undefined / non-integer -> null", readPtyPid({ pid: NaN }) === null && readPtyPid({ pid: undefined }) === null && readPtyPid({ pid: 1.5 }) === null);
check("C4 readPtyPid: positive integer passes through", readPtyPid({ pid: 4321 }) === 4321);

// ---------------------------------------------------------------- D/E/F. PtyHost with a deferred-pid fake pty
const fakes = [];
function makeFakePty() {
  let exitCb = null; let dataCb = null;
  const fake = {
    pid: 0, // win32 node-pty >= 1.2: not known until the deferred connect completes
    killed: false,
    write() {},
    onData: (cb) => { dataCb = cb; return { dispose() {} }; },
    onExit: (cb) => { exitCb = cb; return { dispose() {} }; },
    kill: () => { fake.killed = true; },
    resize() {},
    emitData: (d) => { if (dataCb) dataCb(d); },
    fireExit: (code) => { const cb = exitCb; exitCb = null; cb?.({ exitCode: code ?? 0 }); },
  };
  fakes.push(fake);
  return fake;
}

const armed = []; const captured = []; const reaped = []; const verified = []; const exits = [];
class TestHost extends PtyHost {
  createPty() { return makeFakePty(); }
  armRootCreationTime(live) { armed.push(live.pid); }
  async captureRootCreationRow(pid) { captured.push(pid); return null; }
  reapExitedDescendants(rootPid) { reaped.push(rootPid); }
  sweepOrphanedDescendants() {}
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async verifyRootDeadOrForceKill(sessionId, rootPid, trigger) {
    verified.push({ sessionId, rootPid, trigger });
    return { pid: rootPid, dead: true, identityConfirmed: null, forceKilled: false, checkFailed: false, identity: "mismatch" };
  }
}
const events = {
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(sessionId, code, info) { exits.push({ sessionId, code, info }); },
};
const host = new TestHost(events);
const spawn = (sessionId) => {
  host.spawn({
    sessionId, cwd: tmpHome,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {},
  });
  return fakes[fakes.length - 1];
};

try {
  // ===== D. spawn with pid 0, then pid becomes real
  {
    const SID = "dpid-backfill";
    const fake = spawn(SID);
    check("D1 pid 0 at spawn: getPid() is undefined (never 0)", host.getPid(SID) === undefined);
    check("D2 no identity capture armed while the pid is unknown", armed.length === 0 && captured.length === 0);
    fake.pid = 6101; // the deferred connect completed
    fake.emitData("hello");
    check("D3 first output backfills the pid", host.getPid(SID) === 6101);
    check("D4 identity capture armed exactly once, with the REAL pid, at backfill", armed.length === 1 && armed[0] === 6101);
    fake.emitData("more"); host.getPid(SID);
    check("D5 a later read/data does not re-arm (backfill is once)", armed.length === 1);
    fake.fireExit(0);
  }

  // ===== E. hard stop BEFORE ready
  {
    const SID = "dpid-stop-before-ready";
    armed.length = 0; verified.length = 0; reaped.length = 0;
    const fake = spawn(SID);
    host.stop(SID, "hard");
    check("E1 the kill reaches the pty even though the pid is unknown", fake.killed === true);
    check("E2 nothing was verified/reaped with an unknown pid, and process.kill never saw 0/null/undefined", verified.length === 0 && reaped.length === 0 && killCalls.every((c) => Number.isInteger(c.pid) && c.pid > 1));
    fake.pid = 6202; // node-pty's deferred connect + deferred kill land
    await waitUntil(() => verified.length === 1, { timeoutMs: 5000, label: "delayed root-verify with the now-known pid" });
    check("E3 the delayed root-verify resolved the pid lazily and ran with the REAL pid", verified[0].rootPid === 6202 && verified[0].trigger === "hard-stop");
    fake.fireExit(0);
    check("E4 the exit reaped the real pid exactly once", reaped.length === 1 && reaped[0] === 6202);
  }

  // ===== E'. hard stop before ready where the pid NEVER arrives (no process was launched)
  {
    const SID = "dpid-stop-never-ready";
    verified.length = 0; reaped.length = 0; exits.length = 0;
    const fake = spawn(SID);
    host.stop(SID, "hard");
    // The verify timer fires after LOOM_ROOT_REAP_KILL_VERIFY_DELAY_MS; the exit below is the observable event
    // that closes the session — the assertion is "nothing was ever verified or reaped", checked AFTER the exit.
    fake.fireExit(1);
    await waitUntil(() => exits.some((e) => e.sessionId === SID), { timeoutMs: 5000, label: "exit delivered" });
    // Anchored to the observable: the scheduled verify timer announces its own "skipped" decision — only after
    // THAT line has the negative claim ("nothing was verified or reaped") had its chance to be falsified.
    await waitUntil(() => logLines.some((l) => l.includes(SID) && l.includes("root-verify skipped")), { timeoutMs: 5000, label: "the scheduled root-verify timer fired and skipped" });
    check("E5 a stop on a pty that never reported a pid verifies/reaps nothing", verified.length === 0 && reaped.length === 0);
    check("E6 an INTENDED stop is not flagged spawnFailed", exits.find((e) => e.sessionId === SID)?.info.spawnFailed === undefined);
  }

  // ===== F. exit without a pid (async spawn failure) vs a normal exit
  {
    const SID = "dpid-spawn-failed";
    reaped.length = 0; exits.length = 0;
    const fake = spawn(SID);
    fake.fireExit(206); // node-pty's onError -> 'exit' with the CreateProcess error code
    const e = exits.find((x) => x.sessionId === SID);
    check("F1 exit with no pid ever reported and no stop requested -> spawnFailed:true", e?.info.spawnFailed === true && e?.info.intended === false);
    check("F2 no reap was attempted for a root that never existed", reaped.length === 0);

    const SID2 = "dpid-normal-exit";
    const fake2 = spawn(SID2);
    fake2.pid = 6303; fake2.emitData("x");
    fake2.fireExit(0);
    const e2 = exits.find((x) => x.sessionId === SID2);
    check("F3 a normal exit does not carry spawnFailed", e2 !== undefined && e2.info.spawnFailed === undefined);
    check("F4 a normal exit reaps the real pid", reaped.length === 1 && reaped[0] === 6303);
  }

  // ===== G. the pid is FIRST read at exit (no onData ever fired): the root is already dead, so no identity
  // capture may be armed (its baseline would be the exit time and a reused pid inside the capture window
  // would pass verification) — creationTime stays null so the orphan-sweep planner fails closed.
  {
    const SID = "dpid-first-read-at-exit";
    armed.length = 0; captured.length = 0; reaped.length = 0;
    const fake = spawn(SID);
    fake.pid = 6404; // connect completed, but no output was ever observed
    fake.fireExit(0);
    check("G1 the exit still reaps the (now-known) pid", reaped.length === 1 && reaped[0] === 6404);
    check("G2 NO identity capture is armed from the exit path", armed.length === 0 && captured.length === 0);
  }

  // ===== H. a canned stub's -1 never leaks out of getPid
  {
    host.seedCanned({ id: "dpid-canned", cwd: tmpHome, geometry: { cols: 80, rows: 24 }, bytes: Buffer.from("x") });
    check("H1 getPid of a canned entry is undefined (never -1)", host.getPid("dpid-canned") === undefined);
  }
} finally {
  process.kill = realKill;
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
