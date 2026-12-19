// Cron Scheduler test (PR #19a). NO claude — the Scheduler takes an injected startManager, so the
// tick tests use a RECORDING STUB. Two parts:
//   PART 1 (hermetic): in-process Scheduler + Db (its OWN temp .db, never the daemon's — else the
//     daemon's real Scheduler would fire these via real startManager → claude) + a stub start-fn.
//     Covers fires / disabled / pause-gate / no-double-fire / cron-math / restart-resume.
//   PART 2 (REST): create→list→disable→delete via the daemon's HTTP endpoints (far-future cron so
//     the daemon's own 60s tick never fires it during the test).
//
// HERMETIC (card 76388dcb — un-excluded from NOT_HERMETIC): PART 2 boots its OWN isolated daemon on a
// temp LOOM_HOME + a non-4317 LOOM_PORT (mirrors profiles-rest.mjs / board-consistency.mjs), spawned
// lazily right before PART 2 so PART 1 stays genuinely daemon-free as documented above. Self-contained,
// no claude. Run: node test/scheduler.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";

import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
import { readLoopbackToken, authHeaders } from "./_loopback-auth.mjs";
import { waitForOwnDaemon, captureStderrTail } from "./_daemon-ready.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LOOM_PORT) || 4318 + (process.pid % 900); // non-4317, low-collision
const BASE = `http://127.0.0.1:${PORT}`;
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-scheduler-${Date.now()}-${process.pid}`); // never ambient
process.env.LOOM_PORT = String(PORT);
const LOOM = process.env.LOOM_HOME;
requireHermeticEnv({ port: true }); // prod-guard: abort unless LOOM_HOME=<temp> + LOOM_PORT != 4317
// @decision 0ee30648 — dynamic, AFTER requireHermeticEnv() above (never a static top-level import,
// which would be hoisted ahead of the env setup on this same line's own frozen-const ordering).
const { Db } = await import("../dist/db.js");
const { Scheduler } = await import("../dist/orchestration/scheduler.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { nextFireAt } = await import("../dist/orchestration/cron.js");
const DB_FILE = path.join(LOOM, "loom.db");
// gateway's loopback write guard (card 4ff9a073) is active for any REAL spawned daemon — set once PART
// 2 boots its own daemon (below); post()'s callers all run after that point.
let loopbackToken = null;
const post = (u, b) => fetch(BASE + u, { method: "POST", headers: authHeaders(loopbackToken), body: JSON.stringify(b ?? {}) });
const get = async (u) => (await fetch(BASE + u)).json();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- PART 1: hermetic (own temp DB + injected stub; no daemon, no claude) ---
function makeEnv(opts = {}) {
  const dbFile = path.join(os.tmpdir(), `loom-sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  const projId = `sp-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = `st-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  db.insertProject({ id: projId, name: "Sched", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "drain the board", position: 0 });
  const control = new OrchestrationControl();
  const calls = [];
  // opts.failFirstN: throw on the first N startManager calls (to exercise claim-before-spawn).
  let failsLeft = opts.failFirstN ?? 0;
  const startManager = (tid) => {
    if (failsLeft > 0) { failsLeft--; throw new Error("startManager failed (simulated)"); }
    const id = `mgr-${calls.length}`; calls.push({ via: "manager", agentId: tid, id }); return { id };
  };
  // B6: a recording stub for the workspace-auditor spawn (the kind="workspace-auditor" route). Tagged
  // via:"workspace-auditor" so a test can assert the Scheduler dispatched THIS fn, not startManager.
  const startWorkspaceAuditor = (tid) => {
    const id = `wsa-${calls.length}`; calls.push({ via: "workspace-auditor", agentId: tid, id }); return { id };
  };
  // P5: a recording stub for the dev Platform Auditor spawn (the kind="auditor" route).
  const startAuditor = (tid) => {
    const id = `aud-${calls.length}`; calls.push({ via: "auditor", agentId: tid, id }); return { id };
  };
  const scheduler = new Scheduler({ db, control, startManager, startAuditor, startWorkspaceAuditor, maxConcurrentManagers: opts.cap, maxConcurrentAuditors: opts.auditorCap, intervalMs: opts.intervalMs });
  return { dbFile, db, projId, agentId, control, calls, scheduler };
}
// Seed a live MANAGER session row directly — NOT scheduler-spawned (scheduledSpawn defaults false), the
// shape a standing human/Lead-spawned manager takes. Card 53edd8d5: this must NOT count against the
// scheduler's own manager-cap budget (see the rewritten "Manager-cap (DB count axis)" test below).
const seedLiveManager = (e, id) => e.db.insertSession({
  id, projectId: e.projId, agentId: e.agentId, engineSessionId: null, title: null, cwd: e.projId,
  processState: "live", resumability: "unknown", busy: false,
  createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(), lastError: null, role: "manager",
});
// Seed a live SCHEDULER-SPAWNED manager session row directly (scheduledSpawn: true) — the shape a real
// `Scheduler.tick()` spawn produces. THIS is what should count against the scheduler's manager-cap budget.
const seedLiveScheduledManager = (e, id) => e.db.insertSession({
  id, projectId: e.projId, agentId: e.agentId, engineSessionId: null, title: null, cwd: e.projId,
  processState: "live", resumability: "unknown", busy: false,
  createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(), lastError: null, role: "manager",
  scheduledSpawn: true,
});
// Seed a live AUDITOR session row directly (for the auditor-budget DB-count axis).
const seedLiveAuditor = (e, id, role = "auditor") => e.db.insertSession({
  id, projectId: e.projId, agentId: e.agentId, engineSessionId: null, title: null, cwd: e.projId,
  processState: "live", resumability: "unknown", busy: false,
  createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(), lastError: null, role,
});
// Card 0ad1ca68 (owner-request spawn gate) — seed a board card in an explicit column, optionally
// held/deferred (mirrors idle-watcher.mjs's own seedTitled helper).
const seedTask = (e, columnKey, { title = columnKey, held = false, deferred = false } = {}) => {
  const id = `tk-${columnKey}-${Math.random().toString(36).slice(2, 8)}`;
  e.db.insertTask({
    id, projectId: e.projId, title, body: "", columnKey, held, deferred,
    deferredReason: deferred ? "test-seeded deferral reason" : null,
    position: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  return id;
};
// Seed a project-scoped owner Request (question_ask). `filerSessionId` must be a live row (FK) — the
// caller seeds a throwaway manager session via seedLiveManager for this (its role/scheduledSpawn don't
// matter here; it's only ever used as the FK target, never ticked).
const seedQuestion = (e, filerSessionId, taskId, state = "pending") => {
  const id = `q-${Math.random().toString(36).slice(2, 8)}`;
  e.db.insertQuestion({
    id, sessionId: filerSessionId, projectId: e.projId, type: "decision", title: "a decision", body: "",
    options: null, recommendation: null, taskId,
    permissionAction: null, permissionScopeHint: null, permissionExpiresAt: null, credentialEnvVar: null,
    state, chosenOption: null, note: null, createdAt: new Date().toISOString(),
    answeredAt: state !== "pending" ? new Date().toISOString() : null, consumedAt: null,
  });
  return id;
};
function cleanupEnv(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
const seedSchedule = (e, id, over = {}) => e.db.insertSchedule({
  id, agentId: e.agentId, cron: "*/5 * * * *", enabled: true,
  nextFireAt: new Date(Date.now() - 60_000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), ...over,
});

// Fires: a due, enabled schedule → start-fn called with the agent; event recorded; next_fire_at future.
{
  const e = makeEnv();
  seedSchedule(e, "sch-fire");
  const now = new Date();
  await e.scheduler.tick(now);
  check("Fires: stub start-fn called once with the schedule's agent", e.calls.length === 1 && e.calls[0].agentId === e.agentId);
  const evs = e.db.listEvents(e.calls[0].id);
  check("Fires: schedule_fired event recorded (managerSessionId = started manager)",
    evs.length === 1 && evs[0].kind === "schedule_fired" && evs[0].detail?.scheduleId === "sch-fire" && evs[0].detail?.cron === "*/5 * * * *");
  const after = e.db.getSchedule("sch-fire");
  check("Fires: next_fire_at advanced to the future", new Date(after.nextFireAt).getTime() > now.getTime());
  check("Fires: last_fired_at stamped with the tick's now", after.lastFiredAt === now.toISOString());
  cleanupEnv(e);
}

// B6 — kind routing: a due "workspace-auditor" schedule dispatches the injected startWorkspaceAuditor
// stub (NOT startManager), counts against the cap, and logs kind in the schedule_fired event.
{
  const e = makeEnv();
  seedSchedule(e, "sch-wsa", { kind: "workspace-auditor" });
  const now = new Date();
  await e.scheduler.tick(now);
  check("Workspace-auditor kind: routed to startWorkspaceAuditor (not startManager)",
    e.calls.length === 1 && e.calls[0].via === "workspace-auditor" && e.calls[0].agentId === e.agentId);
  const evs = e.db.listEvents(e.calls[0].id);
  check("Workspace-auditor kind: schedule_fired event records kind=workspace-auditor",
    evs.length === 1 && evs[0].kind === "schedule_fired" && evs[0].detail?.kind === "workspace-auditor");
  check("Workspace-auditor kind: next_fire_at advanced (slot claimed)", new Date(e.db.getSchedule("sch-wsa").nextFireAt).getTime() > now.getTime());
  cleanupEnv(e);
}

// B6 — fallback: a "workspace-auditor" schedule with startWorkspaceAuditor UNWIRED falls back to
// startManager (mirrors the auditor fallback — the manager path stays correct when the spawn is absent).
{
  const e = makeEnv();
  // Re-wire a scheduler WITHOUT the workspace-auditor stub to exercise the fallback branch.
  e.scheduler = new Scheduler({ db: e.db, control: e.control, startManager: (tid) => { const id = `mgr-${e.calls.length}`; e.calls.push({ via: "manager", agentId: tid, id }); return { id }; } });
  seedSchedule(e, "sch-wsa-fallback", { kind: "workspace-auditor" });
  await e.scheduler.tick(new Date());
  check("Workspace-auditor fallback: unwired startWorkspaceAuditor → falls back to startManager",
    e.calls.length === 1 && e.calls[0].via === "manager");
  cleanupEnv(e);
}

// Disabled: a due but disabled schedule → no fire, no event.
{
  const e = makeEnv();
  seedSchedule(e, "sch-dis", { enabled: false });
  await e.scheduler.tick(new Date());
  check("Disabled: start-fn NOT called", e.calls.length === 0);
  check("Disabled: schedule untouched (never fired)", e.db.getSchedule("sch-dis").lastFiredAt === null);
  cleanupEnv(e);
}

// Pause-gated: global pause latched → no fire; after resume → fires next tick (mirrors #17a).
{
  const e = makeEnv();
  e.control.pause("global");
  seedSchedule(e, "sch-pause");
  await e.scheduler.tick(new Date());
  check("Pause-gated: globally paused → does NOT fire", e.calls.length === 0 && e.db.getSchedule("sch-pause").lastFiredAt === null);
  e.control.resume("global");
  await e.scheduler.tick(new Date());
  check("Pause-gated: after resume → fires on the next tick", e.calls.length === 1 && e.calls[0].agentId === e.agentId);
  cleanupEnv(e);
}

// No double-fire: a second immediate tick after a fire does nothing (next_fire_at is now future).
{
  const e = makeEnv();
  seedSchedule(e, "sch-dbl");
  const now = new Date();
  await e.scheduler.tick(now);
  await e.scheduler.tick(now); // same instant, immediately again
  check("No double-fire: second immediate tick is a no-op (next_fire_at future)", e.calls.length === 1);
  cleanupEnv(e);
}

// Cron math: next_fire_at from a known expr is the correct future boundary (and strictly-after).
{
  const next = nextFireAt("*/5 * * * *", new Date("2026-05-28T01:02:30.000Z"));
  check("Cron math: */5 from 01:02:30 → 01:05:00", next === "2026-05-28T01:05:00.000Z");
  const atBoundary = nextFireAt("*/5 * * * *", new Date("2026-05-28T01:05:00.000Z"));
  check("Cron math: strictly-after a boundary → the NEXT slot 01:10:00", atBoundary === "2026-05-28T01:10:00.000Z");
}

// Restart-resume: a persisted schedule with a PAST next_fire_at recomputes forward on start()
// (no fire flood / catch-up).
{
  const e = makeEnv();
  seedSchedule(e, "sch-restart", { nextFireAt: new Date(Date.now() - 3_600_000).toISOString() });
  const now = new Date();
  e.scheduler.start(now); // reconciles missed fires forward + arms the interval
  e.scheduler.stop();     // clear the 60s timer right away (test drives nothing further)
  const after = e.db.getSchedule("sch-restart");
  check("Restart-resume: past next_fire_at recomputed forward on start()", new Date(after.nextFireAt).getTime() > now.getTime());
  check("Restart-resume: start() did NOT fire (no catch-up flood)", e.calls.length === 0);
  cleanupEnv(e);
}

// Card f9802e9f — a missed occurrence (daemon down across the due slot) is RECORDED, not silent, for an
// ENABLED schedule: lastDeferredAt/lastDeferredReason populate (reusing the SAME Schedules-UI badge a
// budget/owner-gate defer already renders) and a durable `schedule_fire_missed` event is filed carrying
// the schedule id, the ORIGINAL due time, and why.
{
  const e = makeEnv();
  const dueAt = new Date(Date.now() - 3_600_000).toISOString();
  seedSchedule(e, "sch-missed", { nextFireAt: dueAt });
  const now = new Date();
  e.scheduler.start(now);
  e.scheduler.stop();
  const after = e.db.getSchedule("sch-missed");
  check("Missed (enabled): next_fire_at still recomputed forward (unchanged behavior)", new Date(after.nextFireAt).getTime() > now.getTime());
  check("Missed (enabled): start() did NOT fire (skip, never catch up)", e.calls.length === 0);
  check("Missed (enabled): lastDeferredAt is stamped (no longer silent)", !!after.lastDeferredAt);
  check("Missed (enabled): lastDeferredReason names the miss + the original due time",
    (after.lastDeferredReason ?? "").includes("daemon down") && after.lastDeferredReason.includes(dueAt));
  const raw = new Database(e.dbFile);
  const evs = raw.prepare("SELECT * FROM orchestration_events WHERE kind = 'schedule_fire_missed'").all();
  raw.close();
  check("Missed (enabled): a schedule_fire_missed event is filed (session-less, detail carries scheduleId+dueAt+reason)",
    evs.length === 1 && evs[0].manager_session_id === "" &&
    JSON.parse(evs[0].detail_json).scheduleId === "sch-missed" &&
    JSON.parse(evs[0].detail_json).dueAt === dueAt &&
    JSON.parse(evs[0].detail_json).reason === "daemon down");
  cleanupEnv(e);
}

// Card f9802e9f — a DISABLED schedule's past next_fire_at is NOT a miss (it was never going to fire
// regardless of daemon uptime): no event is filed, and any stale deferral fields are CLEARED (not
// replaced) — preserving the existing CR a3715e68 fix (an operator who paused a starved schedule must not
// keep seeing an amber badge implying a live episode that already ended).
{
  const e = makeEnv();
  seedSchedule(e, "sch-missed-disabled", { enabled: false, nextFireAt: new Date(Date.now() - 3_600_000).toISOString() });
  // Simulate a stale deferral left over from a defer episode that predates the outage (insertSchedule
  // doesn't carry these columns — set them the same way a real Scheduler.tick() defer would).
  e.db.updateSchedule("sch-missed-disabled", { lastDeferredAt: new Date(Date.now() - 7_200_000).toISOString(), lastDeferredReason: "manager cap (3) reached" });
  const now = new Date();
  e.scheduler.start(now);
  e.scheduler.stop();
  const after = e.db.getSchedule("sch-missed-disabled");
  check("Missed (disabled): next_fire_at still recomputed forward", new Date(after.nextFireAt).getTime() > now.getTime());
  check("Missed (disabled): stale lastDeferredAt/lastDeferredReason CLEARED, not replaced",
    after.lastDeferredAt === null && after.lastDeferredReason === null);
  const raw = new Database(e.dbFile);
  const evCount = raw.prepare("SELECT COUNT(*) AS c FROM orchestration_events WHERE kind = 'schedule_fire_missed'").get().c;
  raw.close();
  check("Missed (disabled): NO schedule_fire_missed event (it was never due regardless of uptime)", evCount === 0);
  cleanupEnv(e);
}

// === §19a hardening (3 findings) ===

// Finding 1 — deleted agent: a due schedule whose agent no longer exists is DISABLED (so it stops
// re-firing every tick), not fired. (Note: the `agent_id REFERENCES agents(id)` FK normally PREVENTS
// orphaning — so this is defense-in-depth. We simulate "agent deleted out from under the schedule"
// via a raw FK-off delete, the state a future cascade-less agent-delete or FK-off run would produce.)
{
  const e = makeEnv();
  seedSchedule(e, "sch-orphan"); // valid agent (e.agentId)
  const raw = new Database(e.dbFile);
  raw.pragma("foreign_keys = OFF");
  raw.prepare("DELETE FROM agents WHERE id = ?").run(e.agentId);
  raw.close();
  await e.scheduler.tick(new Date());
  check("Deleted-agent: a schedule whose agent was deleted does NOT fire", e.calls.length === 0);
  check("Deleted-agent: the schedule is auto-DISABLED (self-heal — no re-fire every tick)", e.db.getSchedule("sch-orphan").enabled === false);
  await e.scheduler.tick(new Date()); // a now-disabled schedule is not even due
  check("Deleted-agent: a second tick still does nothing", e.calls.length === 0);
  cleanupEnv(e);
}

// Finding 2 — claim-before-spawn: when startManager throws, next_fire_at is ALREADY advanced (slot
// claimed first), so the failed schedule does NOT double-fire on the next tick.
{
  const e = makeEnv({ failFirstN: 1 });
  seedSchedule(e, "sch-claim");
  const now = new Date();
  await e.scheduler.tick(now); // the spawn throws — but the slot was claimed first
  check("Claim-before-spawn: the throwing spawn recorded NO schedule_fired event", e.calls.length === 0);
  const after = e.db.getSchedule("sch-claim");
  check("Claim-before-spawn: next_fire_at was advanced despite the failure (slot consumed)", new Date(after.nextFireAt).getTime() > now.getTime());
  await e.scheduler.tick(now); // immediately again: NOT due (slot already advanced) → no double-spawn
  check("Claim-before-spawn: no double-fire on the next tick", e.calls.length === 0);
  cleanupEnv(e);
}

// Finding 3a — manager cap (in-tick burst): with cap=2, a burst of 5 simultaneously-due schedules
// fires only 2 this tick; the rest are deferred (still due) and fire on later ticks.
{
  const e = makeEnv({ cap: 2 });
  for (let i = 0; i < 5; i++) seedSchedule(e, `sch-burst-${i}`);
  await e.scheduler.tick(new Date());
  check("Manager-cap: a 5-schedule burst with cap 2 fires only 2 this tick", e.calls.length === 2);
  const deferred = ["sch-burst-0", "sch-burst-1", "sch-burst-2", "sch-burst-3", "sch-burst-4"]
    .filter((id) => e.db.getSchedule(id).lastFiredAt === null).length;
  check("Manager-cap: the other 3 are deferred (still unfired, next_fire_at left in the past)", deferred === 3);
  cleanupEnv(e);
}

// Finding 3b — manager cap (DB count axis), REWRITTEN for card 53edd8d5: standing (non-scheduler-spawned)
// live managers do NOT count toward the scheduler's OWN budget — this is the manager-cap-starvation
// regression fix itself. Before this card, this exact scenario (a standing fleet at "the cap") would
// permanently starve every schedule; the due schedule must now fire.
{
  const e = makeEnv({ cap: 2 });
  seedLiveManager(e, "mgr-existing-1"); // standing, NOT scheduler-spawned
  seedLiveManager(e, "mgr-existing-2"); // ditto — "at the cap" only under the OLD (all-managers) count
  seedSchedule(e, "sch-not-starved");
  await e.scheduler.tick(new Date());
  check("Manager-cap (DB count): standing NON-scheduler managers at the old cap do NOT block a due schedule",
    e.calls.length === 1 && e.calls[0].via === "manager");
  check("Manager-cap (DB count): the schedule fired (next_fire_at advanced, lastFiredAt stamped)",
    e.db.getSchedule("sch-not-starved").lastFiredAt !== null);
  cleanupEnv(e);
}

// Finding 3b, positive case: pre-existing SCHEDULER-SPAWNED live managers DO count toward the budget, so
// a due schedule does NOT fire while the scheduler's own spawns already hold `cap` slots. Also proves the
// deferral is recorded: lastDeferredAt/lastDeferredReason populate on the schedule row, and a durable
// `schedule_fire_deferred` event is filed (session-less like schedule_fire_failed, so read via the raw
// sqlite handle — mirrors the existing FK-off "deleted agent" test's own trick).
{
  const e = makeEnv({ cap: 2 });
  seedLiveScheduledManager(e, "mgr-sched-1");
  seedLiveScheduledManager(e, "mgr-sched-2"); // already at the cap of 2, both scheduler-spawned
  seedSchedule(e, "sch-starved");
  const now = new Date();
  await e.scheduler.tick(now);
  check("Manager-cap (DB count): scheduler-spawned managers AT the cap → a due schedule does NOT fire", e.calls.length === 0);
  const after = e.db.getSchedule("sch-starved");
  check("Manager-cap (DB count): the deferred schedule is left due (not advanced, not disabled)",
    after.lastFiredAt === null && after.enabled === true);
  check("Manager-cap (DB count): lastDeferredAt/lastDeferredReason populate with the cap reason",
    !!after.lastDeferredAt && after.lastDeferredReason === "manager cap (2) reached");
  const raw = new Database(e.dbFile);
  const evs = raw.prepare("SELECT * FROM orchestration_events WHERE kind = 'schedule_fire_deferred'").all();
  raw.close();
  check("Manager-cap (DB count): a schedule_fire_deferred event is filed (session-less, detail carries scheduleId+reason)",
    evs.length === 1 && evs[0].manager_session_id === "" &&
    JSON.parse(evs[0].detail_json).scheduleId === "sch-starved" &&
    JSON.parse(evs[0].detail_json).reason === "manager cap (2) reached");
  cleanupEnv(e);
}

// Deferral TRANSITION-ONLY recording: a SECOND tick with the SAME still-blocked reason writes NOTHING new
// (no fresh lastDeferredAt, no second event) — proves the anti-flood guard (a schedule starved for hours
// must not write a near-identical row/event every 60s tick).
{
  const e = makeEnv({ cap: 1 });
  seedLiveScheduledManager(e, "mgr-still-full");
  seedSchedule(e, "sch-repeat-defer");
  const firstTickAt = new Date();
  await e.scheduler.tick(firstTickAt);
  const firstDeferredAt = e.db.getSchedule("sch-repeat-defer").lastDeferredAt;
  check("Transition-only: first tick records a deferral", !!firstDeferredAt);
  // Deterministic distinct instant for the second tick (no wall-clock wait needed at all — `tick` takes
  // an explicit `now`, so this is exact, not a race): if the anti-flood guard were broken and rewrote
  // lastDeferredAt on every same-reason tick, THIS second, later instant is what would show up instead.
  await e.scheduler.tick(new Date(firstTickAt.getTime() + 60_000));
  check("Transition-only: a second same-reason tick leaves lastDeferredAt UNCHANGED",
    e.db.getSchedule("sch-repeat-defer").lastDeferredAt === firstDeferredAt);
  const raw = new Database(e.dbFile);
  const evCount = raw.prepare("SELECT COUNT(*) AS c FROM orchestration_events WHERE kind = 'schedule_fire_deferred'").get().c;
  raw.close();
  check("Transition-only: still only ONE schedule_fire_deferred event after two same-reason ticks", evCount === 1);
  cleanupEnv(e);
}

// Deferral self-clears on the next successful fire: once the budget frees up (the scheduler-spawned
// manager exits — simulated here by re-making the scheduler with a higher cap), a later successful fire
// clears lastDeferredAt/lastDeferredReason back to null (markFired's own clear).
{
  const e = makeEnv({ cap: 1 });
  seedLiveScheduledManager(e, "mgr-blocking");
  seedSchedule(e, "sch-clears");
  await e.scheduler.tick(new Date());
  check("Clear-on-fire: deferred after the first (capped) tick", !!e.db.getSchedule("sch-clears").lastDeferredAt);
  // Raise the cap in place (mirrors the blocking manager exiting / the operator raising the config) — TS
  // `private` erases to a plain property at runtime (no `#` field), so this is a legitimate test seam, not
  // a hack around real privacy.
  e.scheduler.deps.maxConcurrentManagers = 5;
  await e.scheduler.tick(new Date());
  const after = e.db.getSchedule("sch-clears");
  check("Clear-on-fire: the schedule fired once the budget freed up", after.lastFiredAt !== null);
  check("Clear-on-fire: lastDeferredAt/lastDeferredReason cleared back to null", after.lastDeferredAt === null && after.lastDeferredReason === null);
  cleanupEnv(e);
}

// === Auditor budget — auditors are LIFTED OUT of the manager cap (their own small budget) ===

// Auditor NOT blocked by a full manager cap: with manager cap 1 AND a scheduler-spawned manager already at
// the cap, an "auditor"-kind schedule STILL fires (it draws from the separate auditor budget, not the
// manager slot).
{
  const e = makeEnv({ cap: 1, auditorCap: 2 });
  seedLiveScheduledManager(e, "mgr-at-cap"); // managers already at cap 1 (scheduler-spawned, so it counts)
  seedSchedule(e, "sch-aud", { kind: "auditor" });
  await e.scheduler.tick(new Date());
  check("Auditor budget: an auditor schedule fires even though the MANAGER cap is full",
    e.calls.length === 1 && e.calls[0].via === "auditor" && e.calls[0].agentId === e.agentId);
  cleanupEnv(e);
}

// Manager NOT blocked by full auditor budget (the converse): auditor budget 1 + a live auditor at the
// budget, a due MANAGER schedule still fires (manager cap has room).
{
  const e = makeEnv({ cap: 3, auditorCap: 1 });
  seedLiveAuditor(e, "aud-at-budget"); // auditors already at budget 1
  seedSchedule(e, "sch-mgr-ok"); // a manager schedule (default kind)
  await e.scheduler.tick(new Date());
  check("Auditor budget: a manager schedule fires even though the AUDITOR budget is full",
    e.calls.length === 1 && e.calls[0].via === "manager");
  cleanupEnv(e);
}

// Auditor OWN budget bounds auditor spawns: budget 1, a burst of 3 due auditor schedules fires only 1
// this tick; the other 2 are deferred (still due, like the manager-cap defer).
{
  const e = makeEnv({ cap: 5, auditorCap: 1 });
  for (let i = 0; i < 3; i++) seedSchedule(e, `sch-aud-burst-${i}`, { kind: "auditor" });
  await e.scheduler.tick(new Date());
  check("Auditor budget: a 3-auditor burst with budget 1 fires only 1 this tick", e.calls.length === 1 && e.calls[0].via === "auditor");
  const deferred = ["sch-aud-burst-0", "sch-aud-burst-1", "sch-aud-burst-2"].filter((id) => e.db.getSchedule(id).lastFiredAt === null).length;
  check("Auditor budget: the other 2 are deferred (still unfired, next_fire_at left in the past)", deferred === 2);
  cleanupEnv(e);
}

// Mixed tick: a full manager cap defers managers via `continue` (not `break`), so an auditor LATER in the
// due list still fires (the bug the continue-vs-break change fixes).
{
  const e = makeEnv({ cap: 1, auditorCap: 2 });
  seedLiveScheduledManager(e, "mgr-full"); // manager cap (1) already full (scheduler-spawned, so it counts)
  // Order the due list (ORDER BY next_fire_at) so the over-cap MANAGER is processed FIRST — proving the
  // loop `continue`s past it instead of `break`ing (which would have starved the later auditor).
  seedSchedule(e, "sch-mgr-deferred", { nextFireAt: new Date(Date.now() - 120_000).toISOString() }); // earlier → first
  seedSchedule(e, "sch-aud-after", { kind: "auditor", nextFireAt: new Date(Date.now() - 60_000).toISOString() }); // later
  await e.scheduler.tick(new Date());
  check("Mixed tick: the over-cap manager is deferred but the later auditor STILL fires (continue, not break)",
    e.calls.length === 1 && e.calls[0].via === "auditor" &&
    e.db.getSchedule("sch-mgr-deferred").lastFiredAt === null);
  cleanupEnv(e);
}

// === Card 0ad1ca68 — owner-request spawn gate: stop respawning an identical manager seat into a board
// already known to be fully gated on an unanswered owner Request ===

// Positive: a project-wide pending owner Request (taskId:null, the "owner decision" shape) + a board
// with zero genuinely-actionable cards (both held) → the due manager schedule is DEFERRED, not fired.
{
  const e = makeEnv();
  const filer = "mgr-filer-1"; seedLiveManager(e, filer);
  seedQuestion(e, filer, null, "pending"); // project-wide owner decision, no task attached
  seedTask(e, "waiting", { held: true });
  seedTask(e, "waiting", { held: true });
  seedSchedule(e, "sch-owner-gated");
  const now = new Date();
  await e.scheduler.tick(now);
  check("Owner-request gate: a fully owner-gated board does NOT spawn a manager", e.calls.length === 0);
  const after = e.db.getSchedule("sch-owner-gated");
  check("Owner-request gate: the schedule is deferred, left due (not disabled, not advanced)",
    after.lastFiredAt === null && after.enabled === true && !!after.lastDeferredAt);
  check("Owner-request gate: the deferral reason names the pending-owner-request cause",
    (after.lastDeferredReason ?? "").includes("pending owner request"));
  cleanupEnv(e);
}

// 🔴 NEGATIVE CONTROL #1 (the important test per the card's own DoD): the SAME pending owner Request
// exists, but the board ALSO carries a genuinely actionable card — the schedule must still fire. A
// pending Request must never dominate unrelated dispatchable work (mirrors idle-watcher's own
// 8e87f3b5-narrowed suppression, applied here at spawn time instead of nudge time).
{
  const e = makeEnv();
  const filer = "mgr-filer-2"; seedLiveManager(e, filer);
  seedQuestion(e, filer, null, "pending");
  seedTask(e, "todo"); // genuinely actionable — not held, not deferred
  seedSchedule(e, "sch-owner-gated-but-actionable");
  await e.scheduler.tick(new Date());
  check("Owner-request gate: a pending request does NOT suppress a spawn when real actionable work exists",
    e.calls.length === 1 && e.calls[0].via === "manager");
  check("Owner-request gate: the schedule fired (not deferred)",
    e.db.getSchedule("sch-owner-gated-but-actionable").lastFiredAt !== null);
  cleanupEnv(e);
}

// 🔴🔴 NEGATIVE CONTROL #2 — THE GUARDRAIL ITSELF: a board with zero actionable cards but NO pending
// owner Request at all must still fire. Suppression is gated on an actual pending Request, never on
// "0 actionable" alone (a board that's merely held/deferred for unrelated reasons must still get a
// fresh seat — nothing else will ever re-check it).
{
  const e = makeEnv();
  seedTask(e, "waiting", { held: true });
  seedTask(e, "backlog", { deferred: true });
  seedSchedule(e, "sch-zero-actionable-no-request");
  await e.scheduler.tick(new Date());
  check("Owner-request gate GUARDRAIL: 0-actionable with NO pending request still fires (never suppress on 0-actionable alone)",
    e.calls.length === 1 && e.calls[0].via === "manager");
  check("Owner-request gate GUARDRAIL: the schedule fired, no deferral recorded for this reason",
    e.db.getSchedule("sch-zero-actionable-no-request").lastFiredAt !== null);
  cleanupEnv(e);
}

// A review-lane card is independently actionable (go merge it) even with a pending Request elsewhere —
// must not be suppressed.
{
  const e = makeEnv();
  const filer = "mgr-filer-3"; seedLiveManager(e, filer);
  seedQuestion(e, filer, null, "pending");
  seedTask(e, "review");
  seedSchedule(e, "sch-review-lane-actionable");
  await e.scheduler.tick(new Date());
  check("Owner-request gate: a review-lane card is actionable — schedule still fires",
    e.calls.length === 1 && e.calls[0].via === "manager");
  cleanupEnv(e);
}

// Auditor-kind schedules are EXEMPT from this gate (read-mostly reviewers, not the respawn cost this
// gate targets) — fires even though the board is fully owner-gated.
{
  const e = makeEnv();
  const filer = "mgr-filer-4"; seedLiveManager(e, filer);
  seedQuestion(e, filer, null, "pending");
  seedTask(e, "waiting", { held: true });
  seedSchedule(e, "sch-auditor-exempt", { kind: "auditor" });
  await e.scheduler.tick(new Date());
  check("Owner-request gate: an auditor-kind schedule is exempt — fires on a fully owner-gated board",
    e.calls.length === 1 && e.calls[0].via === "auditor");
  cleanupEnv(e);
}

// Transition-only bookkeeping (mirrors the manager-cap defer's own anti-flood guard): a second tick with
// the SAME still-pending Request writes no fresh lastDeferredAt and no second event.
{
  const e = makeEnv();
  const filer = "mgr-filer-5"; seedLiveManager(e, filer);
  seedQuestion(e, filer, null, "pending");
  seedTask(e, "waiting", { held: true });
  seedSchedule(e, "sch-owner-gated-repeat");
  const firstTickAt = new Date();
  await e.scheduler.tick(firstTickAt);
  const firstDeferredAt = e.db.getSchedule("sch-owner-gated-repeat").lastDeferredAt;
  check("Owner-request gate transition-only: first tick records a deferral", !!firstDeferredAt);
  // Deterministic distinct instant for the second tick (no wall-clock wait needed at all — `tick` takes
  // an explicit `now`, so this is exact, not a race): if the anti-flood guard were broken and rewrote
  // lastDeferredAt on every same-reason tick, THIS second, later instant is what would show up instead.
  await e.scheduler.tick(new Date(firstTickAt.getTime() + 60_000));
  check("Owner-request gate transition-only: a second same-reason tick leaves lastDeferredAt UNCHANGED",
    e.db.getSchedule("sch-owner-gated-repeat").lastDeferredAt === firstDeferredAt);
  const raw = new Database(e.dbFile);
  const evCount = raw.prepare("SELECT COUNT(*) AS c FROM orchestration_events WHERE kind = 'schedule_fire_deferred'").get().c;
  raw.close();
  check("Owner-request gate transition-only: still only ONE schedule_fire_deferred event after two ticks", evCount === 1);
  cleanupEnv(e);
}

// Clears once the owner answers: the SAME Request flips to 'answered' → the next tick fires normally
// (the deferral self-clears, mirrors markFired's own clear for the budget-gate defer).
{
  const e = makeEnv();
  const filer = "mgr-filer-6"; seedLiveManager(e, filer);
  const qid = seedQuestion(e, filer, null, "pending");
  seedTask(e, "waiting", { held: true });
  seedSchedule(e, "sch-owner-gate-clears");
  await e.scheduler.tick(new Date());
  check("Owner-request gate clears: deferred while the request is pending", !!e.db.getSchedule("sch-owner-gate-clears").lastDeferredAt);
  e.db.answerQuestion(qid, { chosenOption: "ok", note: null, answeredAt: new Date().toISOString() });
  await e.scheduler.tick(new Date());
  const after = e.db.getSchedule("sch-owner-gate-clears");
  check("Owner-request gate clears: fires once the request is answered", after.lastFiredAt !== null);
  check("Owner-request gate clears: lastDeferredAt/lastDeferredReason cleared back to null",
    after.lastDeferredAt === null && after.lastDeferredReason === null);
  cleanupEnv(e);
}

// Card 9edfc663: the interval armed by start() fires `tick()` via a bare `void this.tick()` with no
// `.catch` — since tick() is async, a throw from the TOP of tick() (above the per-schedule try/catch,
// e.g. a db.listDueSchedules failure) became an unhandled rejection on EVERY tick, not just the first
// (there is no immediate kick here — start() only reconciles synchronously, then arms the interval).
// Inject a throw on exactly the first call, then let later calls behave normally; the interval must
// survive and go on to fire a real due schedule on a later tick.
{
  const e = makeEnv({ intervalMs: 30 }); // short interval so a second real tick lands within the test
  const now = new Date();
  // nextFireAt in the NEAR FUTURE (not the past): start()'s own synchronous reconcile loop treats any
  // PAST next_fire_at as a missed occurrence and advances it forward without firing — seeding it due
  // is the interval's job here, exercised once real time passes this instant.
  seedSchedule(e, "sch-tick-throws", { nextFireAt: new Date(now.getTime() + 60).toISOString() });

  let calls = 0;
  const realListDueSchedules = e.db.listDueSchedules.bind(e.db);
  e.db.listDueSchedules = (iso) => {
    calls++;
    if (calls === 1) throw new Error("injected: scheduler tick db failure");
    return realListDueSchedules(iso);
  };

  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  const loggedErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => { loggedErrors.push(args.map(String).join(" ")); };

  try {
    e.scheduler.start(now); // arms the interval; its first fire (30ms later) hits the injected throw
    const deadline = Date.now() + 3_000;
    while (e.calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  } finally {
    e.scheduler.stop();
    console.error = origConsoleError;
    process.removeListener("unhandledRejection", onRejection);
  }

  check("scheduler-tick-throws (RED pre-fix / GREEN post-fix): no unhandledRejection fired", rejections.length === 0);
  check("scheduler-tick-throws: the failure is logged", loggedErrors.some((m) => m.includes("injected: scheduler tick db failure")));
  check("scheduler-tick-throws: the interval survived — a later tick still fires the due schedule", e.calls.length === 1);
  cleanupEnv(e);
}

// --- PART 2: REST round-trip via the daemon's endpoints ---
// --- boot the isolated daemon (dist/index.js) — deferred until here so PART 1 stays daemon-free ---
fs.mkdirSync(LOOM, { recursive: true });

// Card c75006c2 (follow-up to 042a4312/76878a24): same belt-and-suspenders redirect as
// profiles-rest.mjs — CLAUDE_CONFIG_DIR (claudeJsonPath() honors it directly) + HOME/USERPROFILE
// (ensureTrusted's ~/.mcp.json walk) set BEFORE the daemon spawn below, so the child inherits it and
// can never reach the real ~/.claude.json even if LOOM_SUPPRESS_FIRST_RUN_LAUNCH is ever removed or
// some other first-run-adjacent path appears.
const claudeConfigDir = path.join(LOOM, "claude-config");
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.HOME = LOOM;
process.env.USERPROFILE = LOOM;
const { claudeJsonPath } = await import("../dist/pty/claude-config.js");
{
  const resolvedClaudeJsonPath = path.resolve(claudeJsonPath());
  const expectedClaudeJsonPath = path.resolve(path.join(claudeConfigDir, ".claude.json"));
  check("claudeJsonPath() resolves under this test's own temp CLAUDE_CONFIG_DIR, never the real ~/.claude.json",
    resolvedClaudeJsonPath === expectedClaudeJsonPath);
  if (resolvedClaudeJsonPath !== expectedClaudeJsonPath) {
    console.log(`\n❌ FAILURE — refusing to proceed: claudeJsonPath() does not resolve under this test's own CLAUDE_CONFIG_DIR, so the daemon spawned below would risk reaching the OWNER'S REAL ~/.claude.json. Aborting before the daemon spawn.`);
    process.exit(1);
  }
}

// Card 2365cc22: LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 — a fresh LOOM_HOME with zero ordinary projects (true
// here until this test seeds one, below) is exactly the condition that fires the real Setup Assistant
// first-run auto-launch (setup/first-run.ts) — a REAL claude spawn this test never intends. Measured
// live firing in a sibling of this file before this fix (card 2365cc22 checkpoint).
const daemon = spawn(process.execPath, [path.join(__dirname, "..", "dist", "index.js")], {
  env: hermeticSpawnEnv({ loomHome: LOOM, port: PORT, extra: { LOOM_SCHEDULER_ENABLED: "0", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1" } }),
  stdio: ["ignore", "ignore", "pipe"], // stderr captured (not "ignore") so an early EADDRINUSE-style exit is diagnosable
});
const getStderrTail = captureStderrTail(daemon);
try {
  await waitForOwnDaemon({ child: daemon, base: BASE, loomHome: LOOM, getStderrTail, label: "scheduler: daemon ready" });
} catch (err) {
  console.error(`daemon did not become ready: ${err.message}`);
  process.exit(2);
}
// gateway's loopback write guard (card 4ff9a073) is active for any REAL spawned daemon — the secret is
// minted before app.listen(), so it's already there once waitForOwnDaemon() confirms readiness.
loopbackToken = readLoopbackToken(LOOM);

const rid = `rest-${Date.now()}`;
const rproj = `rp-${rid}`, ragent = `rt-${rid}`;
{
  const seed = new Database(DB_FILE);
  const now = new Date().toISOString();
  seed.prepare("INSERT INTO projects (id,name,repo_path,vault_path,config_json,created_at,archived_at) VALUES (?,?,?,?,?,?,NULL)")
    .run(rproj, "RESTsched", rproj, rproj, "{}", now);
  seed.prepare("INSERT INTO agents (id,project_id,name,startup_prompt,position) VALUES (?,?,?,?,0)").run(ragent, rproj, "t", "x");
  seed.close();
}
try {
  // Far-future cron ("0 0 1 1 *" = next Jan 1) so the daemon's own scheduler never fires it here.
  const created = await (await post("/api/schedules", { name: "New Year fire", agentId: ragent, cron: "0 0 1 1 *" })).json();
  check("REST create: 201 with id + name + a future next_fire_at + enabled", !!created.id && created.name === "New Year fire" && new Date(created.nextFireAt).getTime() > Date.now() && created.enabled === true);
  let list = await get("/api/schedules");
  check("REST list: includes the created schedule", list.some((s) => s.id === created.id));
  const updated = await (await post(`/api/schedules/${created.id}`, { enabled: false })).json();
  check("REST update: disable → enabled:false", updated.enabled === false);
  const renamed = await (await post(`/api/schedules/${created.id}`, { name: "Renamed fire" })).json();
  check("REST update: rename → name changes", renamed.name === "Renamed fire");
  await fetch(`${BASE}/api/schedules/${created.id}`, { method: "DELETE", headers: authHeaders(loopbackToken, false) });
  list = await get("/api/schedules");
  check("REST delete: no longer listed", !list.some((s) => s.id === created.id));
  // Validation: a bad cron is rejected 400 (not inserted).
  const bad = await post("/api/schedules", { name: "bad", agentId: ragent, cron: "not a cron" });
  check("REST create: invalid cron → 400", bad.status === 400);
  // Validation: a missing/blank name is rejected 400 (name is mandatory on creation).
  const noName = await post("/api/schedules", { agentId: ragent, cron: "0 0 1 1 *" });
  check("REST create: missing name → 400", noName.status === 400);
  const blankName = await post("/api/schedules", { name: "   ", agentId: ragent, cron: "0 0 1 1 *" });
  check("REST create: blank name → 400", blankName.status === 400);
  // B6 — kind round-trip: create with kind="workspace-auditor" persists it on the row (create→row).
  const wsa = await (await post("/api/schedules", { name: "WSA cadence", agentId: ragent, cron: "0 0 1 1 *", kind: "workspace-auditor" })).json();
  check("REST create: kind=workspace-auditor round-trips onto the row", wsa.kind === "workspace-auditor" && !!wsa.id);
  const wsaList = await get("/api/schedules");
  check("REST list: the workspace-auditor schedule shows its kind", wsaList.some((s) => s.id === wsa.id && s.kind === "workspace-auditor"));
  const wsaDisabled = await (await post(`/api/schedules/${wsa.id}`, { enabled: false })).json();
  check("REST update: disable a workspace-auditor schedule (kind preserved)", wsaDisabled.enabled === false && wsaDisabled.kind === "workspace-auditor");
  await fetch(`${BASE}/api/schedules/${wsa.id}`, { method: "DELETE", headers: authHeaders(loopbackToken, false) });
  // Validation: an unknown kind is rejected 400 (not coerced).
  const badKind = await post("/api/schedules", { name: "bad kind", agentId: ragent, cron: "0 0 1 1 *", kind: "bogus" });
  check("REST create: invalid kind → 400", badKind.status === 400);
} finally {
  try {
    const t = new Database(DB_FILE);
    t.prepare("DELETE FROM schedules WHERE agent_id = ?").run(ragent);
    t.prepare("DELETE FROM agents WHERE id = ?").run(ragent);
    t.prepare("DELETE FROM projects WHERE id = ?").run(rproj);
    t.close();
  } catch { /* ignore — daemon may never have come up */ }
  try { daemon.kill(); } catch { /* ignore */ }
  try { fs.rmSync(LOOM, { recursive: true, force: true }); } catch { /* best-effort (WAL handle) */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — Scheduler fires due/enabled/non-paused schedules, advances next_fire_at (no double-fire), recomputes missed fires forward on start; REST CRUD round-trips."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
