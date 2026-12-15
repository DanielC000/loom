import "./_guard.mjs";
// Card 7fa86dc2 — the SERVICE wiring of the per-session files sweep (`SessionService.sweepSessionFilesOnce`):
// session-files-gc.mjs proves the module; this proves the glue the module test cannot reach.
// Hermetic: own LOOM_HOME (+ an empty CLAUDE_CONFIG_DIR so the transcript scan never reads a real one), the seam host
// (no real claude), hand-inserted session rows. Proves:
//   1. nothing runs before startWorktreeGcSweeper() arms it (null; files untouched), and reconcileRunsOnBoot no longer
//      kicks the scratch sweep (its outcome record stays "not-started");
//   2. protected-set derivation: a crash-recovery-ELIGIBLE worker and a PARKED worker with an OPEN card are kept (logs +
//      scratch); each has a positive control (same shape without the trigger / with a TERMINAL card is reaped);
//   3. drop-on-overlap: two concurrent calls → exactly one runs, the other is null;
//   4. the transcript-gone arm's 6 h throttle: the first pass runs it, the next skips it;
//   5. a hung log enumeration child still lets the next call run (the running flag clears);
//   6. arming kicks one pass right away (interval > 0) and stopWorktreeGcSweeper() disarms.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-sfgcw-");
requireHermeticEnv();
const claudeCfg = fs.mkdtempSync(path.join(os.tmpdir(), "loom-sfgcw-claude-"));
fs.mkdirSync(path.join(claudeCfg, "projects"), { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeCfg;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { SCRATCH_ROOT_DIR, LOGS_DIR } = await import("../dist/paths.js");
const { getBootScratchGcSweepOutcome, __resetScratchGcSweepOutcomeForTest } = await import("../dist/sessions/scratch-gc.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const DAY_MS = 24 * 60 * 60 * 1000;
const nowMs = Date.now();
const nowIso = new Date(nowMs).toISOString();
const oldIso = new Date(nowMs - 40 * DAY_MS).toISOString();
const eightDaysIso = new Date(nowMs - 8 * DAY_MS).toISOString();
fs.mkdirSync(SCRATCH_ROOT_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

class SeamHost extends createSeamHost(PtyHost) { isAlive() { return false; } }
const mkHost = (db) => new SeamHost({
  onEngineSessionId(id, e) { db.setEngineSessionId(id, e); }, onBusy(id, b) { db.setBusy(id, b); }, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const db = new Db();
const svcOpts = { reapWorktreeProcesses: async () => ({ killedPids: [] }) };
const sessions = new SessionService(db, mkHost(db), new OrchestrationControl(), { ...svcOpts, worktreeGcSweepIntervalMs: 0 });

db.insertProject({ id: "projw", name: "W", repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: nowIso, archivedAt: null, reserved: false, repos: [] });
db.insertAgent({ id: "agentw", projectId: "projw", name: "A", startupPrompt: "", position: 0, profileId: null });
let taskN = 0;
const mkTask = (columnKey) => { const id = `sfw-t${++taskN}`; db.insertTask({ id, projectId: "projw", title: id, body: "", columnKey, position: taskN, priority: "p2", repoKey: null, createdAt: nowIso, updatedAt: nowIso }); return id; };
fs.mkdirSync(path.join(claudeCfg, "projects", "p"), { recursive: true });
// `transcript:true` (default) = the engine transcript still exists, i.e. the session is "resumable": ONLY the age arm can reap it.
function mkSession({ role = "worker", lastActivity = oldIso, taskId = null, processState = "exited", transcript = true } = {}) {
  const id = randomUUID();
  const engineId = randomUUID();
  if (transcript) fs.writeFileSync(path.join(claudeCfg, "projects", "p", `${engineId}.jsonl`), "{}");
  db.insertSession({
    id, projectId: "projw", agentId: "agentw", engineSessionId: engineId, title: null, cwd: os.tmpdir(), processState,
    resumability: "unknown", busy: false, createdAt: lastActivity, lastActivity, lastError: null, role, parentSessionId: null, taskId,
  });
  fs.writeFileSync(path.join(LOGS_DIR, `${id}.log`), "x");
  fs.mkdirSync(path.join(SCRATCH_ROOT_DIR, id), { recursive: true });
  fs.writeFileSync(path.join(SCRATCH_ROOT_DIR, id, "spill.json"), "{}");
  return id;
}
const hasLog = (id) => fs.existsSync(path.join(LOGS_DIR, `${id}.log`));
const hasScratch = (id) => fs.existsSync(path.join(SCRATCH_ROOT_DIR, id));
const kept = (id) => hasLog(id) && hasScratch(id);
const gone = (id) => !hasLog(id) && !hasScratch(id);
async function until(pred, ms = 8000) { const t0 = performance.now(); while (!pred() && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25)); return pred(); }
const event = (kind, workerId, taskId = null) => db.appendEvent({ id: `e-${kind}-${workerId}`, ts: nowIso, managerSessionId: workerId, workerSessionId: workerId, taskId, kind, detail: { source: "test" } });

// ---- fixtures ----
const plainOld = mkSession();
const eligible = mkSession(); event("session_died", eligible);                                  // crash-recovery ELIGIBLE (trigger event, recoverable role, engine id)
const parkedOpen = mkSession({ taskId: mkTask("backlog") }); event("worker_parked", parkedOpen, db.getSession(parkedOpen).taskId);
const parkedTerminal = mkSession({ taskId: mkTask("done") }); event("worker_parked", parkedTerminal, db.getSession(parkedTerminal).taskId);
const youngWorker = mkSession({ lastActivity: new Date(nowMs - 2 * DAY_MS).toISOString() });
const manager = mkSession({ role: "manager" });                                                  // standing: scratch kept; its (old, exited) log is reaped
const transcriptGone1 = mkSession({ lastActivity: eightDaysIso, transcript: false });                             // past the 7d transcript-gone grace, inside the 30d retention

// ===== 1. nothing before arming; reconcileRunsOnBoot no longer kicks the scratch sweep =====
__resetScratchGcSweepOutcomeForTest();
check("1 before arming, sweepSessionFilesOnce is a no-op (null)", (await sessions.sweepSessionFilesOnce()) === null);
check("1 ...and every fixture file is untouched", [plainOld, eligible, parkedOpen, parkedTerminal, youngWorker, manager, transcriptGone1].every(kept));
sessions.reconcileRunsOnBoot();
check("1 reconcileRunsOnBoot no longer starts the scratch sweep (its outcome record is still not-started)", getBootScratchGcSweepOutcome().state === "not-started");
check("1 ...and still deleted nothing", [plainOld, transcriptGone1].every(kept));

// ===== 2 + 4. armed: protected-set derivation + first pass runs the transcript arm =====
sessions.startWorktreeGcSweeper(); // interval 0 → armed, no timer, no kick: the test drives passes deterministically
const first = await sessions.sweepSessionFilesOnce();
check("2 the pass ran once armed", first !== null);
check("2 control: a plain old worker (no trigger, no park) is reaped — logs AND scratch", gone(plainOld));
check("2 a crash-recovery-ELIGIBLE old worker is kept (logs + scratch)", kept(eligible));
check("2 a PARKED worker with an OPEN card is kept (logs + scratch)", kept(parkedOpen));
check("2 control: a parked worker whose card is TERMINAL is reaped", gone(parkedTerminal));
check("2 a young worker is kept", kept(youngWorker));
check("2 a standing manager: scratch kept, old exited log reaped", hasScratch(manager) && !hasLog(manager));
check("4 the FIRST pass ran the transcript-gone arm (an 8d transcript-less dir's scratch was reaped; its 8d log is inside the 30d retention and stays)", !hasScratch(transcriptGone1) && hasLog(transcriptGone1));

// ===== 4. second pass: the transcript arm is throttled (6 h) =====
const transcriptGone2 = mkSession({ lastActivity: eightDaysIso, transcript: false });
const second = await sessions.sweepSessionFilesOnce();
check("4 the next pass ran", second !== null);
check("4 ...but SKIPPED the transcript-gone arm (the same shape of dir survives)", hasScratch(transcriptGone2));

// ===== 3. drop-on-overlap =====
const overlapVictim = mkSession();
const [a, b] = await Promise.all([sessions.sweepSessionFilesOnce(), sessions.sweepSessionFilesOnce()]);
check("3 two concurrent calls: exactly one runs, the other is dropped (null)", (a === null) !== (b === null));
check("3 ...and the one that ran did its work", gone(overlapVictim));

// ===== 5. a hung log enumeration still lets the next call run =====
{
  const hungDb = db;
  const hungSvc = new SessionService(hungDb, mkHost(hungDb), new OrchestrationControl(), {
    ...svcOpts, worktreeGcSweepIntervalMs: 0,
    sessionFilesGcDeps: { logs: { timeoutMs: 400, spawnChild: () => spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }) } },
  });
  hungSvc.startWorktreeGcSweeper();
  const victim = mkSession();
  const t0 = performance.now();
  const h1 = await hungSvc.sweepSessionFilesOnce();
  check("5 a pass with a hung enumeration child RETURNS (bounded) and reports it", h1 !== null && performance.now() - t0 < 8000 && h1.logs?.wedged === 1);
  check("5 ...the log of the victim is untouched and the scratch side of the same pass still ran (it reaped the victim's dir)", hasLog(victim) && !hasScratch(victim) && h1.scratch !== null);
  const h2 = await hungSvc.sweepSessionFilesOnce();
  check("5 the NEXT call is not blocked by the earlier hang (running flag cleared)", h2 !== null);
  hungSvc.stopWorktreeGcSweeper();
  fs.rmSync(path.join(LOGS_DIR, `${victim}.log`), { force: true });
  fs.rmSync(path.join(SCRATCH_ROOT_DIR, victim), { recursive: true, force: true });
}

// ===== 6. arming (interval > 0) kicks a pass right away; stop disarms =====
{
  const armSvc = new SessionService(db, mkHost(db), new OrchestrationControl(), { ...svcOpts, worktreeGcSweepIntervalMs: 3_600_000 });
  const victim = mkSession();
  check("6 constructed but not armed: the victim is untouched", kept(victim));
  armSvc.startWorktreeGcSweeper();
  check("6 arming kicks a pass at once (the victim is reaped without a timer tick)", await until(() => gone(victim)));
  armSvc.stopWorktreeGcSweeper();
  const afterStop = mkSession();
  check("6 after stopWorktreeGcSweeper a call is a no-op (null)", (await armSvc.sweepSessionFilesOnce()) === null && kept(afterStop));
}

sessions.stopWorktreeGcSweeper();
try { db.close(); } catch { /* best-effort: release the sqlite handle so the temp LOOM_HOME can be removed at exit */ }
try { fs.rmSync(claudeCfg, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
console.log(failures === 0 ? "\n✅ ALL PASS — sweepSessionFilesOnce is armed-only, protects crash-recovery-eligible and parked-open-card workers, drops overlap, throttles the transcript arm and survives a hung enumeration." : `\n❌ ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
