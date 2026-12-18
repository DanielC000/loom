import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// RED probe (card 4ffe9724): a worker_spawn usage-cap deferral parks a manager whose last turn COMPLETED normally.
// The lift (watcher, human clear) must NOT re-submit that completed turn's prompt.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const captureReject = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const tmpHome = path.join(os.tmpdir(), `loom-rlc-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_FIRST_TURN_STALE_MS = "300";
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { recordClaudeRateLimit, clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { RATE_LIMIT_LIFTED_WAKE_NOTE } = await import("../dist/pty/host.js");
const WAKE = "this session is no longer on hold"; // distinctive to the live-lift note (the restart note shares its prefix)
if (!RATE_LIMIT_LIFTED_WAKE_NOTE.includes(WAKE)) throw new Error("WAKE marker not in the note constant");

const repo = path.join(os.tmpdir(), `loom-rlc-repo-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# probe\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=ws@loom -c user.name=ws");

const fakes = [];
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.n = 0; }
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), pid: 6300 + ++this.n, write: (d) => writes.push(d), writes };
    fakes.push(fake);
    return fake;
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const quietAsync = async (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const written = (fake) => fake.writes.join("");
const countIn = (fake, marker) => written(fake).split(marker).length - 1;

const now = new Date().toISOString();
const db = new Db();
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id),
});
const svc = new SessionService(db, host, new OrchestrationControl());
db.insertProject({ id: "pP", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pP", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pP", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
const taskId = randomUUID();
db.insertTask({ id: taskId, projectId: "pP", title: "t", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

const readyUp = (id) => { host.deliverHook(id, { hook_event_name: "SessionStart" }); host.markMcpSeen(id); };
// A live manager that already COMPLETED one turn ("COMPLETED TURN"): lastPrompt is set, busy is false again.
const liveManagerWithCompletedTurn = (id) => {
  db.insertSession({ id, projectId: "pP", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null,
    cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  quiet(() => host.spawn({ sessionId: id, cwd: repo, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${id}`, role: "manager", browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null }));
  const fake = fakes[fakes.length - 1];
  quiet(() => readyUp(id));
  quiet(() => host.submit(id, "COMPLETED TURN"));
  quiet(() => host.deliverHook(id, { hook_event_name: "Stop" }));
  return fake;
};
const capManager = async (id) => {
  recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000));
  const err = await quietAsync(() => captureReject(() => svc.spawnWorker(id, { taskId, agentId: "agentDev", kickoffPrompt: "GO" })));
  return err?.name === "UsageLimitError";
};
const minimalDeps = (pty) => ({ db, pty, sessions: svc, mcp: {}, orchMcp: {}, platformMcp: {}, control: {}, usageStatus: {} });

try {
  clearClaudeRateLimit();

  // (a) watcher lift
  const fa = liveManagerWithCompletedTurn("mgrA");
  check("premise (a): the completed turn was written once and the manager is idle", countIn(fa, "COMPLETED TURN") === 1 && host.isBusy("mgrA") === false && host.live.get("mgrA").lastPrompt === "COMPLETED TURN");
  check("premise (a): deferral parks + holds", (await capManager("mgrA")) && host.live.get("mgrA").rateLimited === true);
  const w = new RateLimitWatcher({ db, pty: host, capQueue: svc });
  quiet(() => w.tick(new Date(Date.now() + 8 * 3600_000)));
  check("premise (a): the watcher lifted the hold", host.live.get("mgrA").rateLimited === false && db.getSession("mgrA").rateLimitedUntil === null);
  check("(a) the COMPLETED turn is not submitted again", countIn(fa, "COMPLETED TURN") === 1);
  check("(a) the empty-queue lift writes the wake note to the REAL pty exactly once", countIn(fa, WAKE) === 1);

  // (b) human per-session clear
  const fb = liveManagerWithCompletedTurn("mgrB");
  check("premise (b): deferral parks + holds", (await capManager("mgrB")) && host.live.get("mgrB").rateLimited === true);
  const app = await buildServer(minimalDeps(host));
  try {
    const r = await quietAsync(() => app.inject({ method: "POST", url: "/api/sessions/mgrB/rate-limit/clear" }));
    check("premise (b): the clear route answers 200", r.statusCode === 200);
  } finally { try { await app.close(); } catch { /* ignore */ } }
  check("(b) the COMPLETED turn is not submitted again", countIn(fb, "COMPLETED TURN") === 1);
  check("(b) the empty-queue lift writes the wake note exactly once", countIn(fb, WAKE) === 1);

  // (c) global clear-hold cascade; a message queued during the hold is delivered, the completed turn is not
  const fc = liveManagerWithCompletedTurn("mgrC");
  check("premise (c): deferral parks + holds", (await capManager("mgrC")) && host.live.get("mgrC").rateLimited === true);
  quiet(() => host.enqueueStdin("mgrC", "HELD REPORT C", "system", undefined, undefined, "agent"));
  const app2 = await buildServer(minimalDeps(host));
  try {
    const r = await quietAsync(() => app2.inject({ method: "POST", url: "/api/usage/clear-hold" }));
    check("premise (c): clear-hold 200 and resumed the manager", r.statusCode === 200 && r.json().resumed >= 1);
  } finally { try { await app2.close(); } catch { /* ignore */ } }
  check("(c) the COMPLETED turn is not submitted again", countIn(fc, "COMPLETED TURN") === 1);
  check("(c) the message queued during the hold IS delivered (queue drained, not stranded)", countIn(fc, "HELD REPORT C") === 1);
  check("(c) a non-empty queue is the wake: NO wake note", countIn(fc, WAKE) === 0);

  // (d) POSITIVE CONTROL: a StopFailure rate_limit-killed turn IS replayed on the lift
  const fd = liveManagerWithCompletedTurn("mgrD");
  quiet(() => host.submit("mgrD", "KILLED TURN"));
  quiet(() => host.deliverHook("mgrD", { hook_event_name: "StopFailure", error: "rate_limit", error_details: "cooldown" }));
  check("premise (d): StopFailure parked the live session and flagged the killed turn", host.live.get("mgrD").rateLimited === true && host.live.get("mgrD").rateLimitKilledTurn === true);
  check("premise (d): the killed turn was written once", countIn(fd, "KILLED TURN") === 1);
  check("(d) the lift replays the killed turn", quiet(() => host.resumeAfterRateLimit("mgrD")) === true && countIn(fd, "KILLED TURN") === 2);
  check("(d) the flag is read-then-cleared", host.live.get("mgrD").rateLimitKilledTurn === false);

  // (e) POSITIVE CONTROL: a deferral stacked ON TOP of a StopFailure park does not downgrade it
  const fe = liveManagerWithCompletedTurn("mgrE");
  quiet(() => host.submit("mgrE", "KILLED TURN E"));
  quiet(() => host.deliverHook("mgrE", { hook_event_name: "StopFailure", error: "rate_limit", error_details: "cooldown" }));
  check("premise (e): StopFailure parked", host.live.get("mgrE").rateLimitKilledTurn === true);
  check("premise (e): a stacked deferral hold", host.holdForRateLimit("mgrE") === true && host.live.get("mgrE").rateLimitKilledTurn === true);
  check("(e) the lift still replays the killed turn", quiet(() => host.resumeAfterRateLimit("mgrE")) === true && countIn(fe, "KILLED TURN E") === 2);
  check("(d/e) a replayed killed turn needs no wake note", countIn(fd, WAKE) === 0 && countIn(fe, WAKE) === 0);

  // (f) POSITIVE CONTROL: a weekly-text-sentinel park (clean Stop, cap text as the reply) replays the turn on the lift
  const ff = liveManagerWithCompletedTurn("mgrF");
  quiet(() => host.submit("mgrF", "KILLED TURN F"));
  const engId = host.live.get("mgrF").engineSessionId;
  check("premise (f): the live session carries an engine id (transcript lookup key)", typeof engId === "string" && engId.length > 0);
  fs.mkdirSync(path.dirname(engineTranscriptPath(repo, engId)), { recursive: true });
  fs.writeFileSync(engineTranscriptPath(repo, engId), [
    { type: "user", message: { content: "KILLED TURN F" } },
    { type: "assistant", message: { content: [{ type: "text", text: "You've hit your weekly limit · resets 5pm (America/Los_Angeles)." }], usage: { input_tokens: 100, output_tokens: 10 } } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  quiet(() => host.deliverHook("mgrF", { hook_event_name: "Stop" }));
  check("premise (f): the sentinel parked the session and flagged the killed turn", host.live.get("mgrF").rateLimited === true && host.live.get("mgrF").rateLimitKilledTurn === true);
  check("premise (f): the killed turn was written once", countIn(ff, "KILLED TURN F") === 1);
  check("(f) the lift replays the sentinel-killed turn (second write)", quiet(() => host.resumeAfterRateLimit("mgrF")) === true && countIn(ff, "KILLED TURN F") === 2);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 50);
