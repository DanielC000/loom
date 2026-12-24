import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 7fa86dc2 — per-session log + scratch retention (`sessions/session-files-gc.ts` + the scratch-gc.ts age arm).
// Hermetic: a real Db + temp LOOM_HOME, injected seams (isPtyAlive / spawnChild / removeDir / transcriptIds), no
// live claude, no daemon. The log tree is read/unlinked by a REAL killable child process (never the libuv threadpool).
// Proves:
//   1. a log of an old exited row (both `.log` and `.log.1`) IS removed; a young row, a live row, a starting row,
//      a `none` row, a protected row and a pty-alive row are NEVER removed;
//   2. only `<v4-uuid>.log[.1]` names are ever considered (daemon-output.log*, self-update.log, non-uuid names kept);
//   3. a NO-ROW log is aged out by file mtime (old removed, young kept) unless a live pty holds its id (a human REST
//      shell has no row); a no-row scratch dir is untouched;
//   4. retention 0 disables every age arm; the per-pass cap defers the remainder;
//   5. a never-settling UNLINK child is killed (the process is really gone), the pass returns, the stuck file is
//      remembered and a SECOND pass never offers it again while still reaping the rest; a never-settling ENUMERATION
//      child is killed too and the next pass works;
//   6. liveness is RE-CHECKED immediately before the delete (selection said idle, delete time says alive → kept);
//   7. scratch age arm: a RESUMABLE (transcript present) old dir is reaped by age; a standing-role (manager/platform/
//      setup/assistant) row, a PLAIN role:null row, a `none`-state row, a protected row, a live row, a young row and a
//      no-row dir are kept; run-role IS reaped; a wedged scratch removal is never retried in this process;
//   8. the transcript-gone arm is unchanged and skippable (`skipTranscriptArm`);
//   9. `runSessionFilesGcPass` logs exactly ONE summary line;
//  10. config: default 30, platform override reaches resolveConfig, the human validator accepts 0 and rejects 3651 /
//      the agent-facing project validators reject the key; isStandingRole's membership.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-sfgc-${process.pid}`);
fs.mkdirSync(tmpHome, { recursive: true });
process.env.LOOM_HOME = tmpHome;
// The sweep looks a second time, directly, before it deletes for a missing transcript: give it fixture roots that
// exist (and hold nothing), never the real ones. An absent root would read as "could not look".
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-fixture");
process.env.CODEX_HOME = path.join(tmpHome, "codex-fixture");
fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, "projects"), { recursive: true });
fs.mkdirSync(path.join(process.env.CODEX_HOME, "sessions"), { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { sweepSessionLogs, runSessionFilesGcPass, defaultSpawnLogChild, SESSION_LOG_GC_MAX_SESSIONS_PER_PASS } =await import("../dist/sessions/session-files-gc.js");
const { sweepUnresumableScratchDirs, __resetWedgedSessionFilePathsForTest } = await import("../dist/sessions/scratch-gc.js");
const { SCRATCH_ROOT_DIR, LOGS_DIR } = await import("../dist/paths.js");
const { resolveConfig, isStandingRole } = await import("@loom/shared");
const { validatePlatformConfigOverride, validatePlatformConfigPatch, validateProjectConfigOverride, validateAgentProjectConfigOverride } = await import("../dist/mcp/platform.js");

fs.mkdirSync(SCRATCH_ROOT_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

const db = new Db();
const nowIso = new Date().toISOString();
db.insertProject({ id: "proj1", name: "P", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: nowIso, archivedAt: null });
db.insertAgent({ id: "agent1", projectId: "proj1", name: "A", startupPrompt: "", position: 0 });

const DAY_MS = 24 * 60 * 60 * 1000;
const nowMs = Date.now();
const RETENTION_MS = 30 * DAY_MS;
const oldIso = new Date(nowMs - 40 * DAY_MS).toISOString();
const youngIso = new Date(nowMs - 2 * DAY_MS).toISOString();
const noPty = () => false;
const none = new Set();
const ageArm = { retentionMs: RETENTION_MS, protectedIds: none };

function row({ id, processState = "exited", lastActivity = oldIso, role = "worker", engineSessionId = randomUUID() }) {
  db.insertSession({
    id, projectId: "proj1", agentId: "agent1", engineSessionId, title: null, cwd: tmpHome, processState,
    resumability: "unknown", busy: false, createdAt: lastActivity, lastActivity, lastError: null, role, parentSessionId: null,
  });
  return engineSessionId;
}
function logs(id, withRotated = true) {
  fs.writeFileSync(path.join(LOGS_DIR, `${id}.log`), "x");
  if (withRotated) fs.writeFileSync(path.join(LOGS_DIR, `${id}.log.1`), "y");
}
const logExists = (id, suffix = ".log") => fs.existsSync(path.join(LOGS_DIR, `${id}${suffix}`));
const rmLogs = (id) => { for (const s of [".log", ".log.1"]) fs.rmSync(path.join(LOGS_DIR, `${id}${s}`), { force: true }); };
function scratch(id) {
  const d = path.join(SCRATCH_ROOT_DIR, id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "spill.json"), "{}");
  return d;
}
const opts = (extra = {}) => ({ retentionMs: RETENTION_MS, protectedIds: none, isPtyAlive: noPty, ...extra });
// A REAL process that never exits on its own — stands in for a wedged enumeration/unlink child.
const hangingChild = () => spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
// Probe whether a pid is alive (a live probe is shown below against this very process, so a "gone" result is meaningful).
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(pred, ms = 5000) { const t0 = performance.now(); while (!pred() && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25)); return pred(); }
check("0 probe sanity: the pid probe sees this live process", pidAlive(process.pid) === true);

// ===================================== 1 + 2: per-session logs =====================================
{
  const oldId = randomUUID(), youngId = randomUUID(), liveId = randomUUID(), startingId = randomUUID(), noneId = randomUUID();
  const protId = randomUUID(), ptyId = randomUUID();
  row({ id: oldId }); row({ id: youngId, lastActivity: youngIso });
  row({ id: liveId, processState: "live" }); row({ id: startingId, processState: "starting" }); row({ id: noneId, processState: "none" });
  row({ id: protId }); row({ id: ptyId });
  for (const id of [oldId, youngId, liveId, startingId, noneId, protId, ptyId]) logs(id);
  // Non-session-log shapes that must survive by construction.
  fs.writeFileSync(path.join(LOGS_DIR, "daemon-output.log"), "d");
  fs.writeFileSync(path.join(LOGS_DIR, "daemon-output.log.1"), "d");
  fs.writeFileSync(path.join(LOGS_DIR, "self-update.log"), "d");
  fs.writeFileSync(path.join(LOGS_DIR, "not-a-uuid.log"), "d");
  fs.writeFileSync(path.join(LOGS_DIR, `${oldId}.log.2`), "d"); // only .log / .log.1 are session-log shapes

  const r = await sweepSessionLogs(db, opts({ protectedIds: new Set([protId]), isPtyAlive: (id) => id === ptyId }), { nowMs });
  check("1 old exited row: .log removed", !logExists(oldId));
  check("1 old exited row: .log.1 removed", !logExists(oldId, ".log.1"));
  check("1 young row kept", logExists(youngId) && logExists(youngId, ".log.1"));
  check("1 live row kept", logExists(liveId));
  check("1 starting row kept", logExists(startingId));
  check("1 a `none`-state row is kept (anything not `exited` counts as live)", logExists(noneId));
  check("1 protected row kept", logExists(protId));
  check("1 pty-alive row kept (row says exited)", logExists(ptyId));
  check("2 daemon-output.log / .log.1 / self-update.log / non-uuid name untouched",
    ["daemon-output.log", "daemon-output.log.1", "self-update.log", "not-a-uuid.log"].every((f) => fs.existsSync(path.join(LOGS_DIR, f))));
  check("2 a `.log.2` is not a session-log shape and is kept", logExists(oldId, ".log.2"));
  check("1 counters: removed 2 files / 1 session, skippedLive 4, skippedProtected 1, skippedYoung 1",
    r.removedFiles === 2 && r.removedSessions === 1 && r.skippedLive === 4 && r.skippedProtected === 1 && r.skippedYoung === 1);
}

// ===================================== 3: no-row logs by mtime =====================================
{
  const oldNoRow = randomUUID(), youngNoRow = randomUUID(), oldNoRowPty = randomUUID(), scratchNoRow = randomUUID();
  logs(oldNoRow, false); logs(youngNoRow, false); logs(oldNoRowPty, false);
  const oldDate = new Date(nowMs - 40 * DAY_MS);
  for (const id of [oldNoRow, oldNoRowPty]) fs.utimesSync(path.join(LOGS_DIR, `${id}.log`), oldDate, oldDate);
  scratch(scratchNoRow);
  const r = await sweepSessionLogs(db, opts({ isPtyAlive: (id) => id === oldNoRowPty }), { nowMs });
  check("3 no-row log with old mtime removed", !logExists(oldNoRow));
  check("3 no-row log with young mtime kept", logExists(youngNoRow));
  check("3 no-row log whose id has a LIVE PTY is kept (human REST shells have no row)", logExists(oldNoRowPty));
  check("3 skippedNoRowYoung counted", r.skippedNoRowYoung >= 1);
  const s = await sweepUnresumableScratchDirs(db, { transcriptIds: new Set(), nowMs, ageArm });
  check("3 a no-row scratch dir is untouched even with the age arm on", fs.existsSync(path.join(SCRATCH_ROOT_DIR, scratchNoRow)) && !s.reaped.includes(scratchNoRow));
  fs.rmSync(path.join(SCRATCH_ROOT_DIR, scratchNoRow), { recursive: true, force: true });
  rmLogs(youngNoRow); rmLogs(oldNoRowPty);
}

// ===================================== 4: retention 0 + per-pass cap =====================================
{
  const id = randomUUID();
  row({ id }); logs(id);
  const r0 = await sweepSessionLogs(db, opts({ retentionMs: 0 }), { nowMs });
  check("4 retention 0 removes nothing (logs)", logExists(id) && r0.removedFiles === 0 && r0.scanned === 0);
  const s0 = await runSessionFilesGcPass(db, { retentionDays: 0, protectedIds: none, isPtyAlive: noPty, includeTranscriptArm: false, log: () => {} }, { logs: { nowMs }, scratch: { nowMs, transcriptIds: new Set() } });
  check("4 retention 0 removes nothing through the full pass", logExists(id) && s0.logs.removedFiles === 0);
  const r1 = await sweepSessionLogs(db, opts({ maxSessions: 0 }), { nowMs });
  check("4 maxSessions cap defers the remainder (deferredByCap counted, file kept)", logExists(id) && r1.deferredByCap >= 1 && r1.removedFiles === 0);
  check("4 the production per-pass cap is a bounded constant", Number.isInteger(SESSION_LOG_GC_MAX_SESSIONS_PER_PASS) && SESSION_LOG_GC_MAX_SESSIONS_PER_PASS > 0 && SESSION_LOG_GC_MAX_SESSIONS_PER_PASS <= 5000);
  await sweepSessionLogs(db, opts(), { nowMs });
  check("4 an uncapped pass then reaps it", !logExists(id));
}

// ===================================== 5: hung children are killed, stuck files never re-offered =====================================
{
  __resetWedgedSessionFilePathsForTest();
  const ids = Array.from({ length: 4 }, () => randomUUID());
  for (const id of ids) { row({ id }); logs(id, false); }
  const present = () => ids.filter((id) => logExists(id));
  const pids = [];
  // "list" = the module's REAL enumeration child; "unlink" = a real process that never answers.
  const hungUnlink = (mode, dir) => {
    if (mode === "list") return defaultSpawnLogChild(mode, dir);
    const c = hangingChild(); pids.push(c.pid); return c;
  };
  const t0 = performance.now();
  const r = await sweepSessionLogs(db, opts(), { nowMs, timeoutMs: 800, spawnChild: hungUnlink });
  check("5 the pass RETURNS despite a never-answering unlink child", performance.now() - t0 < 5000);
  check("5 the hung unlink child was KILLED (its pid is gone)", pids.length === 1 && (await until(() => !pidAlive(pids[0]), 4000)));
  check("5 counted wedged, nothing removed, every file still on disk", r.wedged === 1 && r.removedFiles === 0 && present().length === ids.length);
  // Second pass, REAL children both ways: if the stuck file were offered again a real unlink would remove it.
  const r2 = await sweepSessionLogs(db, opts(), { nowMs });
  check("5 the SECOND pass skips exactly the file the first child was stuck on (it stays on disk)", r2.skippedWedged === 1 && present().length === 1);
  check("5 ...and still reaps the rest", r2.removedFiles === ids.length - 1);
  for (const id of ids) rmLogs(id);
  __resetWedgedSessionFilePathsForTest();

  // Realistic stuck attribution: the unlink child reports N=2 files then hangs → names[0..1] count as removed, ONLY names[2] is marked wedged.
  __resetWedgedSessionFilePathsForTest();
  const sids = Array.from({ length: 5 }, () => randomUUID());
  for (const id of sids) { row({ id }); logs(id, false); }
  const rec = path.join(tmpHome, "partial-unlink.json");
  const partialChild = (mode, dir) => {
    if (mode === "list") return defaultSpawnLogChild(mode, dir);
    const prog = `const fs=require("fs");let b="";process.stdin.setEncoding("utf8");process.stdin.on("data",d=>{b+=d;});process.stdin.on("end",()=>{const L=JSON.parse(b);fs.writeFileSync(${JSON.stringify(rec)},JSON.stringify(L.map(x=>x[0])));for(const x of L.slice(0,2))process.stdout.write(x[0]+"\\tok\\n");setInterval(()=>{},1000);});`;
    return spawn(process.execPath, ["-e", prog], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  };
  const rp = await sweepSessionLogs(db, opts(), { nowMs, timeoutMs: 1500, spawnChild: partialChild });
  const offered = JSON.parse(fs.readFileSync(rec, "utf8"));
  check("5 partial child: the 2 reported files count as removed and exactly one child is wedged", rp.removedFiles === 2 && rp.wedged === 1 && offered.length === 5);
  // the fixture reported ok WITHOUT deleting, so the 2 'ok' files are still on disk; pass 2 (real children) must skip ONLY offered[2].
  const rp2 = await sweepSessionLogs(db, opts(), { nowMs });
  const stuckName = offered[2];
  check("5 partial child: the next pass skips exactly names[2] (it stays on disk) and reaps the other four", rp2.skippedWedged === 1 && fs.existsSync(path.join(LOGS_DIR, stuckName)) && sids.filter((id) => logExists(id)).length === 1);
  for (const id of sids) rmLogs(id);
  __resetWedgedSessionFilePathsForTest();

  // A file touched between enumeration and unlink (a resumed session reopened it) is KEPT and counted.
  const cid = randomUUID(), did = randomUUID();
  row({ id: cid }); row({ id: did }); logs(cid, false); logs(did, false);
  const touchBetween = (mode, dir) => {
    if (mode === "unlink") { const t = new Date(nowMs); fs.utimesSync(path.join(LOGS_DIR, `${cid}.log`), t, t); }
    return defaultSpawnLogChild(mode, dir);
  };
  const rc = await sweepSessionLogs(db, opts(), { nowMs, spawnChild: touchBetween });
  check("5 a file whose mtime moved between list and unlink is KEPT, counted skippedChanged", logExists(cid) && rc.skippedChanged === 1 && rc.errors === 0);
  check("5 ...while the untouched file is removed", !logExists(did) && rc.removedFiles === 1);
  rmLogs(cid);

  // Hung ENUMERATION: killed, returns, and the very next pass (real child) works — the caller's running flag can clear.
  const id = randomUUID(); row({ id }); logs(id);
  const hungPids = [];
  const t1 = performance.now();
  const rl = await sweepSessionLogs(db, opts(), { nowMs, timeoutMs: 400, spawnChild: () => { const c = hangingChild(); hungPids.push(c.pid); return c; } });
  check("5 a hung ENUMERATION child is killed and the pass returns promptly", performance.now() - t1 < 5000 && rl.wedged === 1 && rl.removedFiles === 0 && (await until(() => !pidAlive(hungPids[0]), 4000)));
  const rn = await sweepSessionLogs(db, opts(), { nowMs });
  check("5 the next pass (real child) then reaps normally", !logExists(id) && rn.removedFiles === 2);
}

// ===================================== 6: liveness re-checked before delete =====================================
{
  const id = randomUUID();
  row({ id }); logs(id);
  let n = 0;
  // 1st call = selection (idle), later calls = the pre-delete re-check (now alive).
  const flips = (x) => (x === id ? ++n > 1 : false);
  const r = await sweepSessionLogs(db, opts({ isPtyAlive: flips }), { nowMs });
  check("6 selected as idle but alive at delete time → log kept", logExists(id) && r.removedFiles === 0 && r.skippedLive >= 1);
  rmLogs(id);

  const sid = randomUUID();
  row({ id: sid }); scratch(sid);
  let m = 0;
  const sFlip = (x) => (x === sid ? ++m > 1 : false);
  const s = await sweepUnresumableScratchDirs(db, { transcriptIds: new Set(), nowMs, ageArm, isPtyAlive: sFlip });
  check("6 scratch: selected idle but alive at delete time → dir kept", fs.existsSync(path.join(SCRATCH_ROOT_DIR, sid)) && !s.reaped.includes(sid) && s.skippedLive >= 1);
  fs.rmSync(path.join(SCRATCH_ROOT_DIR, sid), { recursive: true, force: true });

  // The pre-delete pty check is UNCONDITIONAL: it also guards the transcript-gone arm (no ageArm at all).
  const tid = randomUUID();
  row({ id: tid, lastActivity: new Date(nowMs - 8 * DAY_MS).toISOString() }); scratch(tid);
  const tr = await sweepUnresumableScratchDirs(db, { transcriptIds: new Set(), nowMs, isPtyAlive: (x) => x === tid });
  check("6 scratch: a pty-alive session is kept by the transcript-gone arm too (isPtyAlive is its own dependency)", fs.existsSync(path.join(SCRATCH_ROOT_DIR, tid)) && !tr.reaped.includes(tid));
  fs.rmSync(path.join(SCRATCH_ROOT_DIR, tid), { recursive: true, force: true });
}

// ===================================== 7: scratch age arm =====================================
{
  __resetWedgedSessionFilePathsForTest();
  const mk = (role, extra = {}) => { const id = randomUUID(); const eng = row({ id, role, ...extra }); scratch(id); return { id, eng }; };
  const resumableWorker = mk("worker");      // transcript present → ONLY the age arm can reap it
  const reviewer = mk("run");
  const plain = mk(null);                    // the owner's own terminals: excluded
  const manager = mk("manager"), platform = mk("platform"), setup = mk("setup"), assistant = mk("assistant");
  const noneState = mk("worker", { processState: "none" });
  const young = mk("worker", { lastActivity: youngIso });
  const live = mk("worker", { processState: "live" });
  const prot = mk("worker");
  const all = [resumableWorker, reviewer, plain, manager, platform, setup, assistant, noneState, young, live, prot];
  const transcriptIds = new Set(all.map((x) => x.eng));

  // Positive control: WITHOUT the age arm the resumable dirs survive (the legacy 9775559c behaviour), so the reaps below are the arm's doing.
  const legacy = await sweepUnresumableScratchDirs(db, { transcriptIds, nowMs });
  check("7 control: no ageArm → a resumable old worker dir is NOT reaped (legacy behaviour unchanged)", fs.existsSync(path.join(SCRATCH_ROOT_DIR, resumableWorker.id)) && legacy.reapedByAge.length === 0);

  const r = await sweepUnresumableScratchDirs(db, { transcriptIds, nowMs, ageArm: { retentionMs: RETENTION_MS, protectedIds: new Set([prot.id]) } });
  const has = (x) => fs.existsSync(path.join(SCRATCH_ROOT_DIR, x.id));
  check("7 resumable old worker reaped BY AGE", !has(resumableWorker) && r.reapedByAge.includes(resumableWorker.id));
  check("7 run-role session reaped", !has(reviewer));
  check("7 a PLAIN role:null session is KEPT (the owner's own interactive terminals)", has(plain));
  check("7 manager / platform / setup / assistant (standing) all KEPT", has(manager) && has(platform) && has(setup) && has(assistant));
  check("7 a `none`-state row is KEPT (anything not `exited` counts as live)", has(noneState));
  check("7 young row kept", has(young));
  check("7 live row kept", has(live));
  check("7 protected row kept", has(prot));
  for (const x of all) fs.rmSync(path.join(SCRATCH_ROOT_DIR, x.id), { recursive: true, force: true });

  // maxDirs cap + never-settling removeDir + never retried in this process
  const a = mk("worker"), b = mk("worker"), c = mk("worker");
  const ts = new Set([a.eng, b.eng, c.eng]);
  const removed = [];
  const rd = async (t) => { removed.push(t); fs.rmSync(t, { recursive: true, force: true }); return { removed: true, killed: false }; };
  const capped = await sweepUnresumableScratchDirs(db, { transcriptIds: ts, nowMs, removeDir: rd, maxDirs: 2, ageArm });
  check("7 maxDirs caps removals per pass and reports the deferral", removed.length === 2 && capped.deferredByCap === 1);
  const left = [a, b, c].find(has);
  let hungCalls = 0;
  const hung = await Promise.race([
    sweepUnresumableScratchDirs(db, { transcriptIds: ts, nowMs, timeoutMs: 60, removeDir: () => { hungCalls++; return new Promise(() => {}); }, ageArm }),
    new Promise((r2) => setTimeout(() => r2("HUNG"), 5000)),
  ]);
  check("7 a never-settling removeDir returns (wedged)", hung !== "HUNG" && hung.wedged.length === 1 && hungCalls === 1);
  let secondCalls = 0;
  const again = await sweepUnresumableScratchDirs(db, { transcriptIds: ts, nowMs, timeoutMs: 60, removeDir: () => { secondCalls++; return new Promise(() => {}); }, ageArm });
  check("7 the wedged dir is NOT retried by the next pass in this process", secondCalls === 0 && again.skippedWedged === 1 && has(left));
  __resetWedgedSessionFilePathsForTest();
  for (const x of [a, b, c]) fs.rmSync(path.join(SCRATCH_ROOT_DIR, x.id), { recursive: true, force: true });
}

// ===================================== 8: transcript-gone arm unchanged + skippable =====================================
{
  const id = randomUUID();
  row({ id, lastActivity: new Date(nowMs - 8 * DAY_MS).toISOString() }); scratch(id); // past the 7d grace, inside the 30d retention
  const skipped = await sweepUnresumableScratchDirs(db, { transcriptIds: new Set(), nowMs, skipTranscriptArm: true, ageArm });
  check("8 skipTranscriptArm: a transcript-gone 8d dir is not reaped (and not by age either)", fs.existsSync(path.join(SCRATCH_ROOT_DIR, id)) && !skipped.reaped.includes(id));
  const full = await sweepUnresumableScratchDirs(db, { transcriptIds: new Set(), nowMs, ageArm });
  check("8 transcript arm on: the same dir IS reaped, and not counted as by-age", !fs.existsSync(path.join(SCRATCH_ROOT_DIR, id)) && full.reaped.includes(id) && !full.reapedByAge.includes(id));
}

// ===================================== 9: ONE summary line =====================================
{
  const id = randomUUID(); row({ id }); logs(id, false);
  const lines = [];
  const s = await runSessionFilesGcPass(db, { retentionDays: 30, protectedIds: none, isPtyAlive: noPty, includeTranscriptArm: true, log: (l) => lines.push(l) }, { logs: { nowMs }, scratch: { nowMs, transcriptIds: new Set() } });
  check("9 exactly one summary line, naming retention + both trees", lines.length === 1 && /retention=30d/.test(lines[0]) && /logs:/.test(lines[0]) && /scratch:/.test(lines[0]));
  check("9 the pass actually removed the old log", !logExists(id) && s.logs.removedSessions >= 1);
}

// ===================================== 10: config + role predicate =====================================
{
  check("10 default sessionFileRetentionDays is 30", resolveConfig(undefined).sessionFileRetentionDays === 30);
  check("10 platform override reaches resolveConfig (fast path)", resolveConfig(undefined, { sessionFileRetentionDays: 7 }).sessionFileRetentionDays === 7);
  check("10 platform override reaches resolveConfig (full-merge path)", resolveConfig({ docLint: false }, { sessionFileRetentionDays: 7 }).sessionFileRetentionDays === 7);
  check("10 an explicit 0 (disable) survives resolution", resolveConfig(undefined, { sessionFileRetentionDays: 0 }).sessionFileRetentionDays === 0);
  check("10 human validator accepts 0 and 3650", validatePlatformConfigOverride({ sessionFileRetentionDays: 0 }).ok === true && validatePlatformConfigOverride({ sessionFileRetentionDays: 3650 }).ok === true);
  check("10 human validator rejects 3651, -1 and a non-integer", [3651, -1, 1.5].every((n) => validatePlatformConfigOverride({ sessionFileRetentionDays: n }).ok === false));
  check("10 PATCH accepts null (clear to inherit)", validatePlatformConfigPatch({ sessionFileRetentionDays: null }).ok === true);
  check("10 the project-config validator rejects the key", validateProjectConfigOverride({ sessionFileRetentionDays: 7 }).ok === false);
  check("10 the AGENT-facing project-config validator rejects the key", validateAgentProjectConfigOverride({ sessionFileRetentionDays: 7 }).ok === false);
  check("10 isStandingRole: manager/platform/setup/assistant true; worker/run/auditor/null false",
    ["manager", "platform", "setup", "assistant"].every(isStandingRole) && ["worker", "run", "auditor", "workspace-auditor", null, undefined].every((r) => !isStandingRole(r)));
}

try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
console.log(failures === 0 ? "\n✅ ALL PASS — session-files retention reaps only idle, unprotected, non-live (and, for scratch, non-standing, non-plain) sessions; log-tree fs work runs in killable children; hung work is bounded and never retried." : `\n❌ ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
