import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 4899ddc5: a COMPANION recycle (recycleCompanion) and a live capability UPGRADE (upgradeCompanionCapabilities) keep
// the SAME session id, so the old pty's exit handler clears the usage-cap park before the fresh/resumed pty spawns. Without
// a snapshot taken BEFORE the stop the new pty starts UNHELD and its kickoff / carried messages go into the capped account.
// be7cda6f did this for worker / Platform Lead / manager successors; this covers the two same-row companion paths.
//
// Hermetic: REAL Db + SessionService + a REAL PtyHost over the seam fixture (fake pty, no claude), the REAL RateLimitWatcher.
// The exit handler mirrors index.ts (clears the park columns + loop-breaker state + bailed marker). No daemon, no network.
//   (C1) recycle of a parked + context-exhausted companion: the SAME row carries until/deadline/banner/cap instant, the
//        fresh pty starts held, its kickoff is queued (not written into the cap), a channel inbound while held is queued
//        (not lost), the lift delivers the kickoff exactly once and the inbound after it.
//   (C2) recycle of an unparked companion: no park, unheld, kickoff delivered with no lift.
//   (C3) the cap instant is carried: the lift clears the global usage latch at the reset; recapCount/lastResumedAt/bailed are not.
//   (C5) premise: the exit handler had already cleared the park when the new pty spawned (a post-stop read finds nothing).
//   (C6) a pre-spawn throw leaves the companion row NOT parked.
//   (U1) upgrade of a parked companion: resumes HELD with the four columns; a carried message is queued, not written; lift delivers once.
//   (U2) upgrade of an unparked companion: unheld, carried message delivered with no lift.
//   (U3) a createPty throw inside resume() leaves the row NOT parked (reconcileFailedSpawn clears it).
//   (U4) a resume() that refuses BEFORE spawning leaves the row NOT parked (the upgrade's own catch clears it).
//   (U5) a cap landing on the in-flight turn during the upgrade's busy-wait: the late read still resumes HELD.
//   (C7) a resume-at already past at the apply is still applied; the next watcher tick resumes it (no bail).
//   (C8) exhaustion stamped AFTER the park (the snapshot banner IS the exhaustion text): a fresh usage-limit banner is written.
// NOT covered: the real StopFailure hook (the durable park is stamped directly, as worker_spawn's deferral does), a real engine,
// the REST/controller wrappers (companion-recycle.mjs covers those), a codex companion (recycle refuses it; no park detector).
// Run: 1) build, 2) node test/companion-recycle-inherits-rate-limit-park.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-crirlp-${process.pid}`);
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
process.env.LOOM_FIRST_TURN_STALE_MS = "300"; // heal the spawn-time optimistic busy quickly (read at host.js import)
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { recordClaudeRateLimit, clearClaudeRateLimit, readClaudeUsageState } = await import("../dist/orchestration/usage-awareness.js");
const { stepLoopBreaker } = await import("../dist/orchestration/usage-limit.js");

const fakes = new Map(); // sessionId -> latest fake pty
let failNextSpawn = false;
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.n = 0; }
  createPty(opts) {
    if (failNextSpawn) { failNextSpawn = false; throw new Error("boom-injected"); }
    const writes = [];
    const fake = { ...super.createPty(opts), pid: 7300 + ++this.n, write: (d) => writes.push(d), writes };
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
const parkAtExit = new Map(); // sessionId -> the row's park column as the exit handler left it
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  // index.ts's exit handler: archive-on-exit for an assistant, and an exited session's park columns are cleared.
  onExit(id) {
    db.setProcessState(id, "exited"); db.setBusy(id, false);
    const exited = db.getSession(id);
    if (exited && exited.role !== "run") svc.archiveOnExit(exited);
    db.clearRateLimit(id); db.clearRateLimitLoopBreakerState(id); db.setRateLimitBailedAt(id, null);
    parkAtExit.set(id, db.getSession(id)?.rateLimitedUntil ?? null);
  },
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id), // index.ts's wiring
});
const svc = new SessionService(db, host, new OrchestrationControl());

const projId = randomUUID();
db.insertProject({ id: projId, name: "CompanionPark", repoPath: cwd, vaultPath: cwd, config: {}, createdAt: now, archivedAt: null });
const profileId = randomUUID();
db.insertProfile({
  id: profileId, name: "Companion", role: "assistant", description: "", allowDelta: [], skills: null, model: null, icon: null,
  browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, connections: [], capabilities: [],
});
const agentId = randomUUID();
db.insertAgent({ id: agentId, projectId: projId, name: "Juno", startupPrompt: "COMPANION-STARTUP-MARK you are Juno.", position: 0, profileId, endpoint: false, ioSchema: null });

const readyUp = (id) => { host.deliverHook(id, { hook_event_name: "SessionStart" }); host.markMcpSeen(id); };
let seq = 0;
const transcriptOf = new Map(); // sessionId -> its engine transcript path
const mkCompanion = ({ exhausted }) => {
  const id = randomUUID();
  const eng = `eng-companion-${++seq}`;
  db.insertSession({
    id, projectId: projId, agentId, engineSessionId: eng, title: null, cwd,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "assistant", browserTesting: false, documentConversion: false, restrictedTools: false,
    noCommit: false, skills: null, connections: [], capabilities: [],
  });
  const tpath = engineTranscriptPath(cwd, eng); // resume()'s transcript backstop needs it
  transcriptOf.set(id, tpath);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hello" } }) + "\n");
  quiet(() => host.spawn({ sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: eng, role: "assistant", browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null }));
  quiet(() => readyUp(id));
  if (exhausted) db.setContextExhausted(id, new Date().toISOString(), "Context exhausted: test");
  return id;
};
// A usage-cap park the way worker_spawn's deferral stamps it: durable row + the in-memory hold. `withLatch` also arms the
// global usage latch: the SAME instant stamps the session's cap instant and the latch's lastRateLimitAt, reset +5h.
const parkLive = (id, { withLatch = false, untilOffsetMs = 5 * 3600_000 } = {}) => {
  const capNow = new Date();
  const until = new Date(capNow.getTime() + untilOffsetMs).toISOString();
  if (withLatch) recordClaudeRateLimit(Math.floor((capNow.getTime() + 5 * 3600_000) / 1000), capNow);
  db.setRateLimitedUntil(id, until, `usage limit hit — resumes ${until}`);
  db.armRateLimitDeadline(id, new Date(capNow.getTime() + 6 * 3600_000).toISOString(), until, 30 * 60_000);
  db.setRateLimitLoopBreakerState(id, capNow.toISOString(), 0);
  host.holdForRateLimit(id);
};
const pastReset = () => new Date(Date.now() + 8 * 3600_000);
const insideWindowLift = () => new Date(Date.now() + 5.5 * 3600_000);
const healBusy = (id) => waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(id) === false; }, { timeoutMs: 20_000, label: `${id}: optimistic busy healed while held` });
const watcherTick = (at) => quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(at));
const parked = (s) => s && (s.rateLimitedUntil != null || s.rateLimitDeadline != null);

try {
  // ============ (C1) + (C5) recycle of a parked + exhausted companion ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: true });
    parkLive(id, { withLatch: true });
    const pred = db.getSession(id);
    const predCap = db.getRateLimitLoopBreakerState(id).lastCapAt;
    check("(C1) premise: the companion is exhausted, parked and held", pred.contextExhaustedAt != null && pred.rateLimitedUntil != null && host.live.get(id).rateLimited === true && predCap != null);
    await quietAsync(() => svc.recycleCompanion(id));
    const row = db.getSession(id);
    check("(C5) premise: the old pty's exit had already cleared the park (a post-stop read would find nothing)", parkAtExit.get(id) === null);
    check("(C1) the SAME row carries rate_limited_until, deadline and banner", row.rateLimitedUntil === pred.rateLimitedUntil && row.rateLimitDeadline === pred.rateLimitDeadline && row.lastError === pred.lastError && row.rateLimitedUntil != null && row.rateLimitDeadline != null && row.lastError != null);
    check("(C1) the recycle really spawned a fresh engine session (exhaustion mark cleared, row live)", row.contextExhaustedAt == null && row.processState === "live" && host.isAlive(id));
    check("(C1) the fresh pty starts held with its kickoff pending", host.live.get(id).rateLimited === true && host.live.get(id).kickoffPending != null);
    quiet(() => readyUp(id));
    await waitUntil(() => host.getPending(id).some((t) => t.includes("COMPANION-STARTUP-MARK")), { timeoutMs: 40_000, label: "(C1) the kickoff is queued while held" });
    await healBusy(id);
    check("(C1) the kickoff is NOT written into the cap while held", countIn(id, "COMPANION-STARTUP-MARK") === 0);
    // channel delivery while held: a chat inbound goes through enqueueStdin and must be held, not written, not lost
    quiet(() => host.enqueueStdin(id, "INBOUND-C1 hello from telegram", "human", undefined, { channel: "telegram", chatId: "1" }, "agent"));
    check("(C1) a channel inbound while held is queued, not written into the cap", countIn(id, "INBOUND-C1") === 0 && host.getPending(id).some((t) => t.includes("INBOUND-C1")));
    check("(C1) the watcher can see the companion (live + deadline-armed)", db.listRateLimitEpisodes().some((s) => s.id === id));
    const sstate = db.getRateLimitLoopBreakerState(id);
    check("(C3) the row carries the CAP INSTANT", sstate.lastCapAt === predCap);
    check("(C3) recapCount, lastResumedAt and the bailed marker are NOT carried; the loop-breaker cannot misfire", sstate.recapCount === 0 && sstate.lastResumedAt == null && db.getSession(id).rateLimitBailedAt == null && stepLoopBreaker(sstate, sstate.lastResumedAt, new Date()).tripped === false);
    check("(C3) premise: the global latch is armed with a known reset", readClaudeUsageState().lastRateLimitAt != null);
    watcherTick(insideWindowLift());
    check("(C3) the lift clears the usage latch at the reset (not window-ahead / park-instant-unknown)", readClaudeUsageState().lastRateLimitAt == null);
    check("(C1) the lift releases the hold and clears the park", host.live.get(id).rateLimited === false && db.getSession(id).rateLimitedUntil === null);
    await waitUntil(() => countIn(id, "COMPANION-STARTUP-MARK") >= 1, { timeoutMs: 20_000, label: "(C1) the kickoff is written after the lift" });
    quiet(() => host.deliverHook(id, { hook_event_name: "Stop" })); // the kickoff turn ends: the next queued message drains
    await waitUntil(() => countIn(id, "INBOUND-C1") >= 1, { timeoutMs: 40_000, label: "(C1) the held inbound is delivered after the kickoff" });
    check("(C1) kickoff delivered EXACTLY ONCE and the inbound once, nothing left queued", countIn(id, "COMPANION-STARTUP-MARK") === 1 && countIn(id, "INBOUND-C1") === 1 && host.getPending(id).length === 0);
  }

  // ============ (C2) recycle of an UNPARKED exhausted companion: unchanged ============
  {
    const id = mkCompanion({ exhausted: true });
    await quietAsync(() => svc.recycleCompanion(id));
    const row = db.getSession(id);
    check("(C2) no park on the row and the fresh pty starts unheld", row.rateLimitedUntil == null && row.rateLimitDeadline == null && row.lastError == null && host.live.get(id).rateLimited === false);
    quiet(() => readyUp(id));
    await waitUntil(() => countIn(id, "COMPANION-STARTUP-MARK") >= 1, { timeoutMs: 45_000, label: "(C2) the kickoff is delivered with no lift" });
    check("(C2) kickoff delivered exactly once", countIn(id, "COMPANION-STARTUP-MARK") === 1);
  }

  // ============ (C6) a pre-spawn throw leaves the companion row not parked ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: true });
    parkLive(id, { withLatch: true });
    failNextSpawn = true;
    const err = await quietAsync(() => svc.recycleCompanion(id).then(() => null, (e) => e));
    const row = db.getSession(id);
    check("(C6) premise: the recycle failed at the spawn", err?.message === "boom-injected" && row.processState === "exited");
    check("(C6) the failed row is NOT parked and carries no cap instant", !parked(row) && db.getRateLimitLoopBreakerState(id).lastCapAt == null);
  }

  // ============ (U1) upgrade of a parked companion ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: false });
    parkLive(id, { withLatch: true });
    // queued AFTER the park: an idle ready pty would write it at once, a held one queues it
    quiet(() => host.enqueueStdin(id, "CARRIED-U1 queued before the upgrade", "human", undefined, { channel: "telegram", chatId: "1" }, "agent"));
    const pred = db.getSession(id);
    const predCap = db.getRateLimitLoopBreakerState(id).lastCapAt;
    check("(U1) premise: parked, held, and a message is queued", pred.rateLimitedUntil != null && host.live.get(id).rateLimited === true && host.getPending(id).some((t) => t.includes("CARRIED-U1")));
    await quietAsync(() => svc.upgradeCompanionCapabilities(id));
    const row = db.getSession(id);
    check("(U1) premise: the exit handler had cleared the park before the resume", parkAtExit.get(id) === null);
    check("(U1) the SAME row carries until, deadline, banner and cap instant", row.rateLimitedUntil === pred.rateLimitedUntil && row.rateLimitDeadline === pred.rateLimitDeadline && row.lastError === pred.lastError && row.rateLimitedUntil != null && db.getRateLimitLoopBreakerState(id).lastCapAt === predCap);
    check("(U1) the resumed pty is held", host.isAlive(id) && host.live.get(id).rateLimited === true);
    quiet(() => readyUp(id));
    await healBusy(id);
    check("(U1) the carried message is queued, NOT written into the cap", countIn(id, "CARRIED-U1") === 0 && host.getPending(id).some((t) => t.includes("CARRIED-U1")));
    watcherTick(insideWindowLift());
    check("(U1) the lift releases the hold, clears the park and the usage latch", host.live.get(id).rateLimited === false && db.getSession(id).rateLimitedUntil === null && readClaudeUsageState().lastRateLimitAt == null);
    await waitUntil(() => countIn(id, "CARRIED-U1") >= 1, { timeoutMs: 40_000, label: "(U1) the carried message is delivered after the lift" });
    // (a resume into a parked start also queues the daemon's own "[loom:rate-limit-resumed]" note: not the carried message)
    check("(U1) delivered exactly once, not left queued", countIn(id, "CARRIED-U1") === 1 && !host.getPending(id).some((t) => t.includes("CARRIED-U1")));
  }

  // ============ (U2) upgrade of an UNPARKED companion: unchanged ============
  {
    const id = mkCompanion({ exhausted: false });
    // the first write makes the pty busy, so the second one queues (an idle ready pty would write it at once and carry nothing)
    quiet(() => host.enqueueStdin(id, "LEAD-U2 turn in flight", "human", undefined, { channel: "telegram", chatId: "1" }, "agent"));
    quiet(() => host.enqueueStdin(id, "CARRIED-U2 queued before the upgrade", "human", undefined, { channel: "telegram", chatId: "1" }, "agent"));
    await quietAsync(() => svc.upgradeCompanionCapabilities(id));
    const row = db.getSession(id);
    check("(U2) no park on the row and the resumed pty is unheld", row.rateLimitedUntil == null && row.rateLimitDeadline == null && host.live.get(id).rateLimited === false);
    quiet(() => readyUp(id));
    await waitUntil(() => countIn(id, "CARRIED-U2") >= 1, { timeoutMs: 45_000, label: "(U2) the carried message is delivered with no lift" });
    check("(U2) delivered exactly once", countIn(id, "CARRIED-U2") === 1);
  }

  // ============ (U3) a resume() that throws leaves the row not parked ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: false });
    parkLive(id, { withLatch: true });
    failNextSpawn = true;
    const err = await quietAsync(() => svc.upgradeCompanionCapabilities(id).then(() => null, (e) => e));
    const row = db.getSession(id);
    check("(U3) premise: the upgrade failed at the resume spawn", err != null && row.processState === "exited");
    check("(U3) the exited row is NOT parked and carries no cap instant", !parked(row) && db.getRateLimitLoopBreakerState(id).lastCapAt == null);
  }

  // ============ (U4) resume() REFUSES before it spawns: the catch's own clear is what leaves no parked exited row ============
  // (U3's createPty throw goes through reconcileFailedSpawn, which clears the park itself; a pre-spawn refusal never reaches it.)
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: false });
    parkLive(id, { withLatch: true });
    fs.rmSync(transcriptOf.get(id), { force: true }); // resume(): "engine transcript missing" -> throws before any spawn
    const err = await quietAsync(() => svc.upgradeCompanionCapabilities(id).then(() => null, (e) => e));
    const row = db.getSession(id);
    check("(U4) premise: resume refused before spawning (no pty, row exited)", /no longer resumable/.test(err?.message ?? "") && row.processState === "exited" && !host.isAlive(id));
    check("(U4) the exited row is NOT parked and carries no cap instant", !parked(row) && db.getRateLimitLoopBreakerState(id).lastCapAt == null);
  }

  // ============ (U5) a cap landing on the in-flight turn DURING the busy-wait: the late read still resumes held ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: false });
    quiet(() => host.enqueueStdin(id, "TURN-U5 in flight", "human", undefined, { channel: "telegram", chatId: "1" }, "agent")); // busy now
    check("(U5) premise: the turn is in flight and the row is not parked yet", host.isBusy(id) && !parked(db.getSession(id)));
    const p = quietAsync(() => svc.upgradeCompanionCapabilities(id)); // runs synchronously up to the busy-wait's first await: the EARLY snapshot is null
    parkLive(id, { withLatch: true }); // the cap lands inside the wait window
    await p;
    const row = db.getSession(id);
    check("(U5) the row carries the park that landed during the wait", row.rateLimitedUntil != null && row.rateLimitDeadline != null && db.getRateLimitLoopBreakerState(id).lastCapAt != null);
    check("(U5) the resumed pty is held", host.isAlive(id) && host.live.get(id).rateLimited === true);
    watcherTick(insideWindowLift());
    check("(U5) the lift releases the hold and clears the park", host.live.get(id).rateLimited === false && db.getSession(id).rateLimitedUntil === null);
  }

  // ============ (C7) the resume-at EXPIRES between the snapshot and the apply: still applied, the next tick RESUMES it (no bail) ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: true });
    parkLive(id, { untilOffsetMs: -60_000 }); // already past by the time the recycle applies it (deadline stays +6h)
    await quietAsync(() => svc.recycleCompanion(id));
    const row = db.getSession(id);
    check("(C7) the expired resume-at is still applied and the fresh pty starts held", row.rateLimitedUntil != null && Date.parse(row.rateLimitedUntil) < Date.now() && row.rateLimitDeadline != null && host.live.get(id).rateLimited === true);
    watcherTick(new Date());
    check("(C7) the next watcher tick RESUMES it: hold lifted, park cleared, not bailed", host.live.get(id).rateLimited === false && db.getSession(id).rateLimitedUntil === null && db.getSession(id).rateLimitBailedAt == null);
    quiet(() => readyUp(id));
    await waitUntil(() => countIn(id, "COMPANION-STARTUP-MARK") >= 1, { timeoutMs: 45_000, label: "(C7) the kickoff is delivered after the lift" });
    check("(C7) kickoff delivered exactly once", countIn(id, "COMPANION-STARTUP-MARK") === 1);
  }

  // ============ (C8) the exhaustion mark was stamped AFTER the park, so the snapshot's banner IS the exhaustion text ============
  {
    clearClaudeRateLimit();
    const id = mkCompanion({ exhausted: false });
    parkLive(id);
    db.setContextExhausted(id, new Date().toISOString(), "Context exhausted — the engine rejected the next prompt as too long (test).");
    const pred = db.getSession(id);
    check("(C8) premise: parked, and the banner is the exhaustion text", pred.rateLimitedUntil != null && pred.lastError.startsWith("Context exhausted"));
    await quietAsync(() => svc.recycleCompanion(id));
    const row = db.getSession(id);
    check("(C8) the row carries the park", row.rateLimitedUntil === pred.rateLimitedUntil && host.live.get(id).rateLimited === true);
    check("(C8) the banner is a fresh usage-limit banner, not the exhaustion text and not empty", row.lastError === `usage limit — resumes ${pred.rateLimitedUntil}`);
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
