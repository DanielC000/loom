import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 730b9710: upgradeCompanionCapabilities drains the old pty's queued messages (flushPending) BEFORE the stop. When the
// following resume() REFUSES before spawning, the old pty is dead and no Live exists, so enqueueStdin would drop a requeue.
// The upgrade must set the non-durable carried messages aside so the NEXT successful resume delivers them exactly once.
//   (K1) premise: the upgrade failed at a pre-spawn resume refusal (engine transcript gone), no pty, nothing written yet.
//   (K2) after the transcript is back, a later resume() delivers the carried message exactly once (not zero, not twice).
// NOT covered: a durable (onDeliver) entry (the stash skips it; the DB re-drive owns it), a daemon restart between the two resumes.
// Hermetic: REAL Db + SessionService + a REAL PtyHost over the seam fixture (fake pty). No daemon, no claude.
// Run: 1) build, 2) node test/companion-upgrade-failed-resume-keeps-carried.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-cufrk-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.LOOM_UPGRADE_BUSY_WAIT_MS = "300";
process.env.LOOM_FIRST_TURN_STALE_MS = "300";
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");

const fakes = new Map(); // sessionId -> latest fake pty
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.n = 0; }
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), pid: 7400 + ++this.n, write: (d) => writes.push(d), writes };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const quietAsync = async (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const written = (id) => (fakes.get(id)?.writes ?? []).join("");
const countIn = (id, marker) => written(id).split(marker).length - 1;

const now = new Date().toISOString();
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });
const db = new Db();
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) {
    db.setProcessState(id, "exited"); db.setBusy(id, false);
    const exited = db.getSession(id);
    if (exited && exited.role !== "run") svc.archiveOnExit(exited);
    db.clearRateLimit(id); db.clearRateLimitLoopBreakerState(id); db.setRateLimitBailedAt(id, null);
  },
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id),
});
const svc = new SessionService(db, host, new OrchestrationControl());

const projId = randomUUID();
db.insertProject({ id: projId, name: "CompanionCarry", repoPath: cwd, vaultPath: cwd, config: {}, createdAt: now, archivedAt: null });
const profileId = randomUUID();
db.insertProfile({
  id: profileId, name: "Companion", role: "assistant", description: "", allowDelta: [], skills: null, model: null, icon: null,
  browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, connections: [], capabilities: [],
});
const agentId = randomUUID();
db.insertAgent({ id: agentId, projectId: projId, name: "Juno", startupPrompt: "you are Juno.", position: 0, profileId, endpoint: false, ioSchema: null });

const readyUp = (id) => { host.deliverHook(id, { hook_event_name: "SessionStart" }); host.markMcpSeen(id); };
let seq = 0;
const transcriptOf = new Map();
const mkCompanion = () => {
  const id = randomUUID();
  const eng = `eng-companion-${++seq}`;
  db.insertSession({
    id, projectId: projId, agentId, engineSessionId: eng, title: null, cwd,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "assistant", browserTesting: false, documentConversion: false, restrictedTools: false,
    noCommit: false, skills: null, connections: [], capabilities: [],
  });
  const tpath = engineTranscriptPath(cwd, eng);
  transcriptOf.set(id, tpath);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hello" } }) + "\n");
  quiet(() => host.spawn({ sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: eng, role: "assistant", browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null }));
  quiet(() => readyUp(id));
  return id;
};
const channel = { channel: "telegram", chatId: "1" };
// the first write makes the pty busy, so later ones queue (an idle ready pty would write at once and carry nothing)
const queueTurn = (id, inflight, queued) => {
  quiet(() => host.enqueueStdin(id, inflight, "human", undefined, channel, "agent"));
  for (const q of queued) quiet(() => host.enqueueStdin(id, q.text, "human", undefined, channel, "agent"));
};
const failUpgrade = async (id) => {
  fs.rmSync(transcriptOf.get(id), { force: true }); // resume(): "engine transcript missing" -> throws before any spawn
  // "Missing", not "not found yet", takes a turn measured after the session's own project folder was made (card 20ddf9da).
  db.db.prepare("UPDATE sessions SET ctx_updated_at = ? WHERE id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const err = await quietAsync(() => svc.upgradeCompanionCapabilities(id).then(() => null, (e) => e));
  return err;
};
const restoreTranscript = (id) => {
  fs.mkdirSync(path.dirname(transcriptOf.get(id)), { recursive: true });
  fs.writeFileSync(transcriptOf.get(id), JSON.stringify({ type: "user", message: { content: "hello" } }) + "\n");
};

try {
  // ============ (K1) + (K2) one failed upgrade, then a later successful resume ============
  {
    const id = mkCompanion();
    queueTurn(id, "LEAD-K1 turn in flight", [{ text: "CARRIED-K1 queued before the upgrade" }]);
    const err = await failUpgrade(id);
    const row = db.getSession(id);
    check("(K1) premise: the upgrade failed at a pre-spawn resume refusal (no pty, row exited)", /no longer resumable/.test(err?.message ?? "") && row.processState === "exited" && !host.isAlive(id));
    check("(K1) nothing was written for the carried message yet", countIn(id, "CARRIED-K1") === 0);
    restoreTranscript(id);
    quiet(() => svc.resume(id));
    check("(K2) the resumed pty is alive", host.isAlive(id));
    quiet(() => readyUp(id));
    // a timeout is a FAIL assertion (the message was dropped), not a crash
    const gotIt = await waitUntil(() => countIn(id, "CARRIED-K1") >= 1, { timeoutMs: 20_000, label: "(K2) the carried message is delivered after the later resume" }).then(() => true, () => false);
    check("(K2) the carried message is delivered after the later resume", gotIt);
    check("(K2) delivered exactly once, not left queued", countIn(id, "CARRIED-K1") === 1 && !host.getPending(id).some((t) => t.includes("CARRIED-K1")));
    // a later upgrade + resume on the same session must not replay it again
    await quietAsync(() => svc.upgradeCompanionCapabilities(id));
    quiet(() => readyUp(id));
    // the upgrade spawned a NEW pty (a fresh writes log), so a replay would show up as a write or a queued entry there
    check("(K2) a further successful upgrade does not replay the old stash", countIn(id, "CARRIED-K1") === 0 && !host.getPending(id).some((t) => t.includes("CARRIED-K1")));
  }

} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
