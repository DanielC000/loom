// A pty that exits with no pid ever reported (node-pty 1.2's deferred ConPTY connect failed, including its
// fixed 5000 ms connect timeout) is recorded with the elapsed time and the host's free memory.
//
//  A. (pure) buildSpawnFailureInfo / describeSpawnFailure: the hint window is [4500, 6000) ms, win32 only,
//     worded as "possibly", never a diagnosis. Negative controls just outside both edges and off-win32.
//  B. (PtyHost, fake pty, fake clock) a no-pid exit ~5 s after spawn carries spawnFailed + spawnFailure with
//     that elapsed time and a positive free-memory figure; an immediate no-pid exit carries no hint; a normal
//     exit and an INTENDED stop carry no spawnFailure.
//  C. (Db + SessionService.onPtyExit) lastError names the elapsed time (and the hint when it matches) and a
//     durable `spawn_failed_no_pid` event is appended with {code, elapsedMs, freeMemBytes, possibleConptyTimeout};
//     a spawnFailed exit WITHOUT spawnFailure still gets the old lastError and no event; an ordinary exit
//     writes neither.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-psfd-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

const { PtyHost } = await import("../dist/pty/host.js");
const { buildSpawnFailureInfo, describeSpawnFailure } = await import("../dist/pty/spawn-failure.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const MB = 1024 * 1024;

// ---------------------------------------------------------------- A. pure
{
  check("A1 4999 ms on win32 -> possible timeout", buildSpawnFailureInfo(4999, 900 * MB, "win32").possibleConptyTimeout === true);
  check("A2 lower edge 4500 ms is inside", buildSpawnFailureInfo(4500, 1, "win32").possibleConptyTimeout === true);
  check("A3 (control) 4499 ms is outside", buildSpawnFailureInfo(4499, 1, "win32").possibleConptyTimeout === false);
  check("A4 (control) 6000 ms is outside (upper edge exclusive)", buildSpawnFailureInfo(6000, 1, "win32").possibleConptyTimeout === false);
  check("A5 (control) an immediate 40 ms failure has no hint", buildSpawnFailureInfo(40, 1, "win32").possibleConptyTimeout === false);
  check("A6 (control) the same 5 s elapsed off win32 has no hint (node-pty's timeout is a Windows path)", buildSpawnFailureInfo(5000, 1, "linux").possibleConptyTimeout === false);
  const hinted = describeSpawnFailure(buildSpawnFailureInfo(5003, 512 * MB, "win32"));
  check("A7 the hinted text carries elapsed ms, free MB and says 'possibly'", /5003ms after spawn/.test(hinted) && /512 MB free/.test(hinted) && /possibly the ConPTY connection timeout/.test(hinted));
  const plain = describeSpawnFailure(buildSpawnFailureInfo(40, 512 * MB, "win32"));
  check("A8 (control) the non-matching text has the numbers and no hint", /40ms after spawn/.test(plain) && /512 MB free/.test(plain) && !/possibly/.test(plain));
}

// ---------------------------------------------------------------- B. PtyHost with a fake pty and a fake clock
const fakes = [];
function makeFakePty() {
  let exitCb = null;
  const fake = {
    pid: 0,
    write() {}, resize() {},
    onData: () => ({ dispose() {} }),
    onExit: (cb) => { exitCb = cb; return { dispose() {} }; },
    kill() {},
    emitData() {},
    fireExit: (code) => { const cb = exitCb; exitCb = null; cb?.({ exitCode: code ?? 0 }); },
  };
  fakes.push(fake);
  return fake;
}
const exits = [];
class TestHost extends PtyHost {
  createPty() { return makeFakePty(); }
  reapExitedDescendants() {}
  sweepOrphanedDescendants() {}
  async captureRootCreationRow() { return null; }
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
}
const host = new TestHost({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(sessionId, code, info) { exits.push({ sessionId, code, info }); },
});
const spawn = (sessionId) => {
  host.spawn({ sessionId, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  return fakes[fakes.length - 1];
};
/** Spawn at a fake t0, fire the exit `afterMs` later on the same fake clock, restore the real clock. */
const exitAfter = (sessionId, afterMs, code = -1) => {
  const realNow = Date.now; const t0 = realNow.call(Date);
  Date.now = () => t0;
  try {
    const fake = spawn(sessionId);
    Date.now = () => t0 + afterMs;
    fake.fireExit(code);
  } finally { Date.now = realNow; }
  return exits.find((e) => e.sessionId === sessionId);
};

{
  const e = exitAfter("psfd-5s", 5003);
  check("B1 a no-pid exit ~5 s after spawn is spawnFailed with spawnFailure.elapsedMs = 5003", e?.info.spawnFailed === true && e.info.spawnFailure?.elapsedMs === 5003);
  check("B2 spawnFailure.freeMemBytes is a positive number from the host", Number.isFinite(e?.info.spawnFailure?.freeMemBytes) && e.info.spawnFailure.freeMemBytes > 0);
  check("B3 the possible-timeout hint matches only on win32", e?.info.spawnFailure?.possibleConptyTimeout === (process.platform === "win32"));

  const quick = exitAfter("psfd-quick", 30, 206);
  check("B4 (control) an immediate no-pid failure carries elapsed ms and NO hint", quick?.info.spawnFailure?.elapsedMs === 30 && quick.info.spawnFailure.possibleConptyTimeout === false);

  const SID = "psfd-normal";
  const fake = spawn(SID);
  fake.pid = 7001;
  fake.fireExit(0);
  check("B5 (control) a normal exit (pid reported) has no spawnFailure", exits.find((x) => x.sessionId === SID)?.info.spawnFailure === undefined);

  const SID2 = "psfd-stopped";
  const fake2 = spawn(SID2);
  host.stop(SID2, "hard");
  fake2.fireExit(0);
  check("B6 (control) an intended stop with no pid has no spawnFailure", exits.find((x) => x.sessionId === SID2)?.info.spawnFailure === undefined);
}

// ---------------------------------------------------------------- C. SessionService.onPtyExit
const db = new Db();
const now = new Date().toISOString();
class SvcHost extends createSeamHost(PtyHost) {}
const svc = new SessionService(db, new SvcHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} }), new OrchestrationControl());
try {
  db.insertProject({ id: "pS", name: "S", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "agS", projectId: "pS", name: "A", startupPrompt: "x", position: 0, profileId: null });
  const mk = (id) => db.insertSession({ id, projectId: "pS", agentId: "agS", engineSessionId: null, title: null, cwd: tmpHome,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker" });
  const evs = (id) => db.listEventsForSession(id).filter((e) => e.kind === "spawn_failed_no_pid");

  mk("sHint");
  svc.onPtyExit("sHint", { spawnFailed: true, code: -1, spawnFailure: { elapsedMs: 5004, freeMemBytes: 300 * MB, possibleConptyTimeout: true } });
  const errHint = db.getSession("sHint")?.lastError ?? "";
  check("C1 lastError keeps the 'spawn failed before it could start' prefix and adds elapsed + free memory", /spawn failed before it could start/.test(errHint) && /5004ms after spawn/.test(errHint) && /300 MB free/.test(errHint));
  check("C2 lastError carries the 'possibly the ConPTY connection timeout' hint when it matches", /possibly the ConPTY connection timeout/.test(errHint));
  const ev = evs("sHint");
  check("C3 exactly one spawn_failed_no_pid event with {code, elapsedMs, freeMemBytes, possibleConptyTimeout}",
    ev.length === 1 && ev[0].detail?.code === -1 && ev[0].detail?.elapsedMs === 5004 && ev[0].detail?.freeMemBytes === 300 * MB && ev[0].detail?.possibleConptyTimeout === true);

  mk("sNoHint");
  svc.onPtyExit("sNoHint", { spawnFailed: true, code: 206, spawnFailure: { elapsedMs: 40, freeMemBytes: 300 * MB, possibleConptyTimeout: false } });
  check("C4 (control) a non-matching failure has the numbers, no hint in lastError", /40ms after spawn/.test(db.getSession("sNoHint")?.lastError ?? "") && !/possibly/.test(db.getSession("sNoHint")?.lastError ?? ""));

  mk("sLegacy");
  svc.onPtyExit("sLegacy", { spawnFailed: true, code: -1 });
  check("C5 (control) spawnFailed without spawnFailure keeps the old lastError and records no event", /spawn failed before it could start/.test(db.getSession("sLegacy")?.lastError ?? "") && evs("sLegacy").length === 0);

  mk("sOk");
  svc.onPtyExit("sOk", { spawnFailed: false, code: 0 });
  check("C6 (control) an ordinary exit writes no lastError and no event", db.getSession("sOk")?.lastError == null && evs("sOk").length === 0);
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
