import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// worker_spawn usage-limit: STRUCTURED retry-after + AUTO-WAKE on hold-clear (PL Auditor finding #7, P2).
// DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE, hermetic like worker-spawn-task-gate.mjs (REAL Db +
// SessionService against a FAKE pty + a real temp git repo) AND rate-limit-cascade.mjs (the REAL Fastify
// clear-usage-hold cascade in-process against a recording stub pty).
//
// The bug (repro): a manager hit a BARE `throw new Error("usage limit active")` on worker_spawn, parked,
// then needed THREE human "retry" pokes to clear ONE transient limit — no deadline to wait for, no auto-wake.
//
// Proves the DoD points:
//   (1) STRUCTURED retry-after — a usage-limited worker_spawn throws a UsageLimitError whose `retryAfter`
//       is the derived deadline (the known reset, here), NOT a bare "usage limit active" string; and the
//       refusal is side-effect-free (no worktree dir, no worker session row).
//   (2) AUTO-WAKE wiring — the blocked manager is registered into the EXISTING rate-limit park machinery
//       (db.listRateLimited + a deadline-armed episode), so a simulated hold-clear (POST /api/usage/clear-hold)
//       WAKES it (resumeAfterRateLimit) and drops its park — no parallel mechanism, no human poke.
//   + a control: with NO latch, the path is unchanged (no retry-after, no park).
//
// Run: 1) build (turbo builds shared first), 2) node test/usage-limit-spawn-wake.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// assert that an async call rejects, returning the thrown error for further structural assertions.
const captureReject = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

// --- Hermetic LOOM_HOME + a sandboxed HOME (set BEFORE importing dist — paths.ts reads LOOM_HOME at import). ---
const tmpHome = path.join(os.tmpdir(), `loom-ulsw-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME

const LATCH = path.join(tmpHome, "tmp", "claude-usage.json"); // the global awareness file (usage-awareness.ts)

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { recordClaudeRateLimit, clearClaudeRateLimit, getClaudeUsageLimitRetryAfter } =
  await import("../dist/orchestration/usage-awareness.js");

// --- a real temp git repo so spawnWorker's createWorktree (real git) has a HEAD to branch off ---
const repo = path.join(os.tmpdir(), `loom-ulsw-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# usage-limit-spawn-wake test\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=ws@loom -c user.name=ws");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "pP", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pP", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pP", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgr1", projectId: "pP", agentId: "agentMgr", engineSessionId: null, title: null,
  cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
const taskGood = randomUUID();
db.insertTask({ id: taskGood, projectId: "pP", title: "real", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

// FAKE pty (createPty seam) — spawnWorker never drives a real claude.
class SeamHost extends createSeamHost(PtyHost) {}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const svc = new SessionService(db, new SeamHost(events), new OrchestrationControl());

// "no worktree allocated" = the project's worktree dir was never created (createWorktree mkdirs it).
const ptWorktreeDir = path.join(tmpHome, "worktrees", "pP");
const noSpawnSideEffects = () => !fs.existsSync(ptWorktreeDir) && db.listWorkers("mgr1").length === 0;

try {
  // ════════ CONTROL: no latch ⇒ no usage limit, no park, no retry-after ════════
  clearClaudeRateLimit();
  check("control: getClaudeUsageLimitRetryAfter is undefined when not limited", getClaudeUsageLimitRetryAfter() === undefined);
  check("control: manager is NOT parked (listRateLimited empty)", db.listRateLimited().length === 0);

  // ════════ (1) STRUCTURED retry-after on a usage-limited worker_spawn ════════
  // Lay the global latch with a KNOWN reset 7h out (past the 6h recency window, as the recording path
  // records) — the derived retry-after deadline.
  const resetSeconds = Math.floor((Date.now() + 7 * 60 * 60_000) / 1000);
  const expectedRetryAfter = new Date(resetSeconds * 1000).toISOString();
  recordClaudeRateLimit(resetSeconds);
  check("setup: latch present + isLikelyNear-equivalent retry-after derived to the known reset",
    fs.existsSync(LATCH) && getClaudeUsageLimitRetryAfter()?.toISOString() === expectedRetryAfter);

  const err = await captureReject(() => svc.spawnWorker("mgr1", { taskId: taskGood, agentId: "agentDev", kickoffPrompt: "GO" }));
  check("(1) usage-limited worker_spawn throws", err != null);
  check("(1) the throw is a STRUCTURED UsageLimitError (name carried)", err?.name === "UsageLimitError");
  check("(1) it carries a retryAfter deadline (NOT undefined)", typeof err?.retryAfter === "string" && err.retryAfter.length > 0);
  check("(1) retryAfter === the derived known-reset deadline", err?.retryAfter === expectedRetryAfter);
  check("(1) message is NOT the bare 'usage limit active' string (carries the deadline)",
    err?.message !== "usage limit active" && String(err?.message).includes(expectedRetryAfter));
  check("(1) the refusal is side-effect-free (no worktree dir, no worker session row)", noSpawnSideEffects());
  check("(1) the card never left backlog (a refused spawn moves nothing)", db.getTask(taskGood).columnKey === "backlog");

  // ════════ card 33d5aef1: the refusal is ATTRIBUTED as a durable event, not just the thrown error ════════
  const blocked = db.listOrchestrationEventsBounded({ kind: ["worker_spawn_usage_blocked"], sessionId: "mgr1", limit: 10, offset: 0 });
  check("(1) worker_spawn_usage_blocked event recorded exactly once", blocked.total === 1);
  const blockedDetail = blocked.items[0]?.detail;
  check("(1) event carries the same retryAfter the caller received", blockedDetail?.retryAfter === expectedRetryAfter);
  check("(1) event carries the blocked agentId", blockedDetail?.agentId === "agentDev");
  check("(1) event marks parked:true (a retryAfter was present)", blockedDetail?.parked === true);
  check("(1) event is linked to the refused task", blocked.items[0]?.taskId === taskGood);

  // ════════ (2) AUTO-WAKE: the blocked manager is registered into the rate-limit park machinery ════════
  const parked = db.getSession("mgr1");
  check("(2) manager is parked with rate_limited_until === retryAfter", parked.rateLimitedUntil === expectedRetryAfter);
  check("(2) manager has an armed episode give-up deadline (> retryAfter)",
    !!parked.rateLimitDeadline && new Date(parked.rateLimitDeadline).getTime() > Date.parse(expectedRetryAfter));
  check("(2) manager is in listRateLimited (the clear-hold cascade work set)",
    db.listRateLimited().some((s) => s.id === "mgr1"));
  check("(2) manager is in listRateLimitEpisodes (the RateLimitWatcher work set: live + deadline-armed)",
    db.listRateLimitEpisodes().some((s) => s.id === "mgr1"));

  // ════════ (2) a SIMULATED hold-clear WAKES the parked manager (the REAL gateway cascade) ════════
  const resumed = [];
  const pty = { isAlive: () => true, resumeAfterRateLimit: (id) => { resumed.push(id); return true; } };
  const stub = {};
  // sessions: svc (the REAL SessionService, not a bare stub) — card 902d089f: the clear-hold cascade now
  // drains a resumed MANAGER's cap-queue (deps.sessions.maybeDrainCapQueue), and mgr1 here really is a
  // manager, so this route needs a real maybeDrainCapQueue to call, not `{}`.
  const app = await buildServer({ db, pty, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, control: stub, usageStatus: stub });
  try {
    const r = await app.inject({ method: "POST", url: "/api/usage/clear-hold" });
    check("(2) clear-hold 200 OK", r.statusCode === 200);
    check("(2) cascade resumed the parked manager (auto-wake, no human poke)",
      r.json().cleared === true && r.json().resumed >= 1 && resumed.includes("mgr1"));
    const woken = db.getSession("mgr1");
    check("(2) manager park cleared by the cascade (rate_limited_until null)", woken.rateLimitedUntil === null);
    check("(2) manager episode deadline cleared too (rate_limit_deadline null)", woken.rateLimitDeadline === null);
    check("(2) GLOBAL latch dropped by the cascade", !fs.existsSync(LATCH));
    check("(2) nothing left parked", db.listRateLimited().length === 0);

    // card 33d5aef1: the trail must survive EXACTLY the teardown above (rateLimitedUntil/rateLimitDeadline
    // now null, latch file gone) — read it only NOW, after the transient state is already erased.
    const recovered = db.listOrchestrationEventsBounded({ kind: ["rate_limit_recovered"], sessionId: "mgr1", limit: 10, offset: 0 });
    check("(2) rate_limit_recovered recorded for the manually-woken manager, after teardown", recovered.total === 1);
    check("(2) attributed to the manual global clear (watcher vs manual is answerable)", recovered.items[0]?.detail?.actor === "manual_global_clear");
    const latchCleared = db.listOrchestrationEventsBounded({ kind: ["usage_latch_cleared"], limit: 10, offset: 0 });
    check("(2) usage_latch_cleared recorded session-less, attributed to manual_clear_hold",
      latchCleared.total === 1 && latchCleared.items[0]?.detail?.actor === "manual_clear_hold");
  } finally {
    try { await app.close(); } catch { /* ignore */ }
  }

  // ════════ (3) the park's give-up deadline never precedes its resume-at (non-default window + deadlines) ════════
  // The watcher checks the deadline BEFORE the resume-at, so deadline < until bails the manager instead of waking it.
  const MIN = 60_000, H = 60 * MIN;
  db.setPlatformConfig({ rateLimit: { recencyWindowMs: 3 * H, deadlineAfterResetMs: MIN, deadlineNoResetMs: 10 * MIN } });
  const scenarios = [
    // reset W (1h out) kept under a LATER no-reset hit; hit + 3h window outlasts W — the merged case
    ["merged: no-reset hit under an earlier reset", () => { recordClaudeRateLimit(Math.floor((Date.now() + 1 * H) / 1000), new Date(Date.now() - 30 * MIN)); recordClaudeRateLimit(undefined, new Date(Date.now() - MIN)); }],
    // control: a reset past the window decides on its own
    ["control: reset past the window", () => { recordClaudeRateLimit(Math.floor((Date.now() + 5 * H) / 1000), new Date(Date.now() - MIN)); }],
    // control: pure no-reset hit (the window alone decides)
    ["control: no-reset hit only", () => { recordClaudeRateLimit(undefined, new Date(Date.now() - MIN)); }],
  ];
  for (const [label, arm] of scenarios) {
    clearClaudeRateLimit();
    db.setRateLimitedUntil("mgr1", null, null);
    db.clearRateLimitDeadline("mgr1");
    arm();
    const e3 = await captureReject(() => svc.spawnWorker("mgr1", { taskId: taskGood, agentId: "agentDev", kickoffPrompt: "GO" }));
    const s3 = db.getSession("mgr1");
    check(`(3) ${label}: spawn refused with a retryAfter`, e3?.name === "UsageLimitError" && typeof e3?.retryAfter === "string");
    check(`(3) ${label}: park until === retryAfter`, s3.rateLimitedUntil === e3?.retryAfter);
    check(`(3) ${label}: give-up deadline >= resume-at (the watcher would not bail it)`,
      !!s3.rateLimitDeadline && Date.parse(s3.rateLimitDeadline) >= Date.parse(s3.rateLimitedUntil));
  }

  // ════════ (4) a live StopFailure episode's EARLIER deadline is raised to this park's until + grace ════════
  // The first-armed deadline wins over the spawn-park's own candidate, so the real spawnWorker path must pass
  // its resume-at for the floor to apply; a wrong/missing `until` there leaves the earlier deadline in place.
  {
    clearClaudeRateLimit();
    db.setRateLimitedUntil("mgr1", null, null);
    db.clearRateLimitDeadline("mgr1");
    recordClaudeRateLimit(undefined, new Date(Date.now() - MIN)); // no-reset hit: the 3h window decides the retry-after
    const early = new Date(Date.now() + 5 * MIN).toISOString();
    db.armRateLimitDeadline("mgr1", early, null, 0); // a StopFailure episode's already-armed, EARLIER deadline
    const e4 = await captureReject(() => svc.spawnWorker("mgr1", { taskId: taskGood, agentId: "agentDev", kickoffPrompt: "GO" }));
    const s4 = db.getSession("mgr1");
    check("(4) spawn refused with a retryAfter and parked until it", e4?.name === "UsageLimitError" && s4.rateLimitedUntil === e4?.retryAfter);
    check("(4) the earlier deadline was raised to exactly resume-at + deadlineAfterResetMs",
      s4.rateLimitDeadline === new Date(Date.parse(s4.rateLimitedUntil) + MIN).toISOString() && Date.parse(s4.rateLimitDeadline) > Date.parse(early));
  }
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a usage-limited worker_spawn throws a STRUCTURED UsageLimitError carrying the derived retry-after deadline (not a bare string) with NO side effect, AND registers the blocked manager into the existing rate-limit park machinery so a simulated clear-usage-hold cascade auto-wakes it — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
