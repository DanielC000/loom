// A pause that arrives WHILE a scheduler / event-trigger / poll pass works through its list stops every later
// start, and what was not started stays due. Real services, Db, OrchestrationControl and (for the pause that lands
// during a start's pre-read) the real SessionService prefetch wrappers; only the spawn/fetch/resume seams are fake.
//
// Run: 1) pnpm --filter @loom/daemon build, 2) node test/pause-mid-pass.mjs
import "./_guard.mjs"; // prod-guard: arms the Db backstop
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

process.env.LOOM_PORT ||= String(4400 + (process.pid % 500));
const home = useOwnLoomHome("lm-pmp-", { fresh: true });
requireHermeticEnv({ port: true });
const { Db } = await import("../dist/db.js");
const { Scheduler } = await import("../dist/orchestration/scheduler.js");
const { EventTriggerService } = await import("../dist/orchestration/event-triggers.js");
const { PollService } = await import("../dist/orchestration/poll.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { SessionService } = await import("../dist/sessions/service.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ids = [1, 2, 3];
const past = new Date(Date.now() - 60_000).toISOString();
const later = () => new Date(Date.now() + 1_000);

const logged = [];
const realError = console.error;
console.error = (...args) => { logged.push(args.join(" ")); };

let dbCount = 0;
function env() {
  const db = new Db(path.join(home, `t${dbCount++}.db`));
  db.insertProject({ id: "p", name: "p", repoPath: "p", vaultPath: "p", config: {}, createdAt: past, archivedAt: null });
  for (const i of ids) db.insertAgent({ id: `a${i}`, projectId: "p", name: `a${i}`, startupPrompt: "", position: i });
  logged.length = 0;
  return { db, control: new OrchestrationControl(), starts: [] };
}
const pause = (e) => e.control.pause("global");
const lift = (e) => e.control.resume("global");
const eventsOf = (e, kind) => e.db.listEventsSince(0, 500).filter((v) => v.kind === kind);
const heldLines = () => logged.filter((l) => l.includes("held back"));

/** The real prefetch wrapper over fake reads: `duringRead` runs inside the last await before the start. */
function wrapper(name, e, duringRead, start, role = "manager") {
  const s = Object.create(SessionService.prototype);
  s.db = { getAgent: () => ({ profileId: "x" }), getProfile: () => ({ role }) };
  s.resolveDeployStalenessAsync = async () => undefined;
  s.preReadDeployStalenessForAgent = async () => undefined;
  s.preReadCurrentPlanBlockForAgent = async () => { await null; duringRead(); return null; };
  s[name === "startManagerWithPrefetch" ? "startManager" : "startNew"] = (agentId) => { e.starts.push(agentId); return { id: `m-${agentId}` }; };
  return s[name].bind(s);
}

// ───────────────────────── scheduler ─────────────────────────
const seedSchedules = (e) => {
  for (const i of ids) e.db.insertSchedule({ id: `s${i}`, agentId: `a${i}`, cron: "*/5 * * * *", enabled: true, nextFireAt: past, lastFiredAt: null, createdAt: past });
};
const scheduler = (e, startManager) => new Scheduler({ db: e.db, control: e.control, isUsageLimited: () => false, startManager });
const rows = (e, get) => ids.map((i) => e.db[get](`${get[3] === "S" ? "s" : get[3] === "P" ? "j" : "t"}${i}`));
const plainStart = (e, onStart = () => {}) => async (agentId) => { e.starts.push(agentId); onStart(e.starts.length); return { id: `m-${agentId}` }; };

{
  const e = env(); seedSchedules(e);
  await scheduler(e, plainStart(e)).tick(new Date());
  check("scheduler unpaused: every due schedule starts, in order", same(e.starts, ["a1", "a2", "a3"]) && heldLines().length === 0);
}
{
  const e = env(); seedSchedules(e);
  const before = rows(e, "getSchedule");
  const s = scheduler(e, plainStart(e, (n) => { if (n === 1) pause(e); }));
  await s.tick(new Date());
  check("scheduler mid-pass: only the first starts", same(e.starts, ["a1"]));
  check("scheduler mid-pass: the rest are untouched", same(rows(e, "getSchedule").slice(1), before.slice(1)));
  check("scheduler mid-pass: one log line naming 2 held back", heldLines().length === 1 && heldLines()[0].includes("2 due"));
  e.db.updateSchedule("s2", { prompt: "edited" });
  lift(e);
  await s.tick(later());
  await s.tick(later());
  check("scheduler after the lift: every item started exactly once, in order", same(e.starts, ["a1", "a2", "a3"]));
}
{
  const e = env(); seedSchedules(e);
  e.db.updateSchedule("s1", { lastDeferredAt: past, lastDeferredReason: "earlier defer" });
  const before = rows(e, "getSchedule");
  let armed = true;
  const s = scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => { if (armed) { armed = false; pause(e); } })(agentId, prompt, opts));
  await s.tick(new Date());
  check("scheduler pause during the pre-read: nothing starts", same(e.starts, []));
  check("scheduler pause during the pre-read: every row is as before, deferral fields too", same(rows(e, "getSchedule"), before));
  check("scheduler pause during the pre-read: no fired or failed event", eventsOf(e, "schedule_fired").length === 0 && eventsOf(e, "schedule_fire_failed").length === 0);
  check("scheduler pause during the pre-read: all 3 counted as held back", heldLines().length === 1 && heldLines()[0].includes("3 due"));
  lift(e);
  await s.tick(later());
  check("scheduler after the lift: every item started exactly once", same(e.starts, ["a1", "a2", "a3"]));
}
for (const [label, edit, verify] of [
  ["disable", (db) => db.updateSchedule("s1", { enabled: false }), (now, claimed) => now.enabled === false && now.nextFireAt !== past && now.lastFiredAt === claimed],
  ["new cron", (db) => db.updateSchedule("s1", { cron: "0 3 * * *", nextFireAt: "2099-01-01T03:00:00.000Z" }), (now, claimed) => now.nextFireAt === "2099-01-01T03:00:00.000Z" && now.lastFiredAt === claimed],
  ["delete", (db) => db.deleteSchedule("s1"), (now) => now === undefined],
]) {
  const e = env(); seedSchedules(e);
  const at = new Date();
  await scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => { edit(e.db); pause(e); })(agentId, prompt, opts)).tick(at);
  check(`scheduler: a ${label} made during the start wins over the undo`, verify(e.db.getSchedule("s1"), at.toISOString()) && e.starts.length === 0);
}
{
  const e = env(); seedSchedules(e);
  e.db.restoreScheduleClaim = () => { throw new Error("disk full"); };
  await scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => pause(e))(agentId, prompt, opts)).tick(new Date());
  check("scheduler failed undo: not started, counts as fired, logged", e.starts.length === 0 && e.db.getSchedule("s1").nextFireAt !== past && logged.some((l) => l.includes("could not be undone")));
}

// ───────────────────────── event triggers ─────────────────────────
const seedTriggers = (e, wake = []) => {
  for (const i of ids) {
    const isWake = wake.includes(i);
    if (isWake) e.db.insertSession({ id: `w${i}`, projectId: "p", agentId: `a${i}`, engineSessionId: "eng", title: null, cwd: "p", processState: "exited", resumability: "resumable", busy: false, createdAt: past, lastActivity: past, lastError: null, role: "manager" });
    e.db.insertEventTrigger({ id: `t${i}`, eventKind: "worker_stuck", projectId: null, mode: isWake ? "wake" : "spawn", targetSessionId: isWake ? `w${i}` : null, agentId: isWake ? null : `a${i}`, enabled: true, lastSeq: 0, lastFiredAt: null, createdAt: new Date(Date.parse(past) + i).toISOString() });
  }
  e.db.appendEvent({ id: "e1", ts: past, managerSessionId: "x", kind: "worker_stuck", detail: {} });
};
const triggers = (e, spawn, extra = {}) => new EventTriggerService({ db: e.db, control: e.control, isUsageLimited: () => false, pty: { isAlive: () => false, enqueueStdin: (id) => { e.starts.push(`turn:${id}`); return { delivered: true }; } }, resume: (id) => e.starts.push(`resume:${id}`), spawn, ...extra });

{
  const e = env(); seedTriggers(e);
  await triggers(e, plainStart(e)).tick(new Date());
  check("triggers unpaused: every trigger fires, in order", same(e.starts, ["a1", "a2", "a3"]) && heldLines().length === 0);
}
{
  const e = env(); seedTriggers(e);
  const before = rows(e, "getEventTrigger");
  const t = triggers(e, plainStart(e, (n) => { if (n === 1) pause(e); }));
  await t.tick(new Date());
  check("triggers mid-pass: only the first fires", same(e.starts, ["a1"]));
  check("triggers mid-pass: the rest are untouched", same(rows(e, "getEventTrigger").slice(1), before.slice(1)));
  check("triggers mid-pass: one log line naming 2 held back", heldLines().length === 1 && heldLines()[0].includes("2 trigger"));
  e.db.updateEventTrigger("t2", { agentId: "a3" });
  lift(e);
  await t.tick(later());
  await t.tick(later());
  check("triggers after the lift: each fired once, the edited one at its new target", same(e.starts, ["a1", "a3", "a3"]));
}
{
  const e = env(); seedTriggers(e);
  const before = rows(e, "getEventTrigger");
  let armed = true;
  const t = triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => { if (armed) { armed = false; pause(e); } })(agentId, opts));
  await t.tick(new Date());
  check("triggers pause during the pre-read: nothing starts", same(e.starts, []));
  check("triggers pause during the pre-read: every row is as before", same(rows(e, "getEventTrigger"), before));
  check("triggers pause during the pre-read: no fired event, 3 held back", eventsOf(e, "event_trigger_fired").length === 0 && heldLines()[0]?.includes("3 trigger"));
  lift(e);
  await t.tick(later());
  check("triggers after the lift: every trigger fired exactly once", same(e.starts, ["a1", "a2", "a3"]));
}
{
  const e = env(); seedTriggers(e, [2, 3]);
  const before = rows(e, "getEventTrigger");
  const woken = [];
  const t = triggers(e, plainStart(e, () => pause(e)), { resolveWakeTarget: (id) => { woken.push(id); return { sessionId: id }; } });
  await t.tick(new Date());
  check("triggers wake: a pause stops the later wakes (no resume, no turn)", same(woken, []) && same(e.starts, ["a1"]));
  check("triggers wake: their watermarks are untouched", same(rows(e, "getEventTrigger").slice(1), before.slice(1)));
  lift(e);
  await t.tick(later());
  check("triggers wake after the lift: each woken once", same(woken, ["w2", "w3"]));
}
{
  const e = env(); seedTriggers(e);
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => { e.db.updateEventTrigger("t1", { enabled: false }); pause(e); })(agentId, opts)).tick(new Date());
  check("triggers: a disable made during the start wins over the undo", e.db.getEventTrigger("t1").lastSeq !== 0 && e.starts.length === 0);
}
{
  // A re-enable during the start re-seeds the watermark; the row no longer holds the claim.
  const e = env(); seedTriggers(e);
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => { e.db.updateEventTrigger("t1", { lastSeq: 99 }); pause(e); })(agentId, opts)).tick(new Date());
  check("triggers: a watermark re-seeded during the start wins over the undo", e.db.getEventTrigger("t1").lastSeq === 99 && e.starts.length === 0);
}
{
  const e = env(); seedTriggers(e);
  e.db.restoreEventTriggerClaim = () => { throw new Error("disk full"); };
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => pause(e))(agentId, opts)).tick(new Date());
  check("triggers failed undo: not started, counts as fired, logged", e.starts.length === 0 && e.db.getEventTrigger("t1").lastSeq !== 0 && logged.some((l) => l.includes("could not be undone")));
}

// ───────────────────────── polls ─────────────────────────
const body = JSON.stringify({ items: [{ id: "new" }] });
const ok = { ok: true, status: 200, headers: {}, body };
function seedPolls(e, wake = []) {
  const conn = e.db.createConnection({ name: "c", host: "h.example", authScheme: "bearer", secretBlob: "x" });
  for (const i of ids) {
    const isWake = wake.includes(i);
    if (isWake) e.db.insertSession({ id: `w${i}`, projectId: "p", agentId: `a${i}`, engineSessionId: "eng", title: null, cwd: "p", processState: "exited", resumability: "resumable", busy: false, createdAt: past, lastActivity: past, lastError: null, role: "manager" });
    // Distinct due times fix the pass order (listDuePollJobs orders by next_poll_at).
    e.db.insertPollJob({ id: `j${i}`, connectionId: conn.id, path: "/x", method: "GET", intervalMs: 60_000, nextPollAt: new Date(Date.parse(past) + i).toISOString(), lastPolledAt: null, itemsPath: "items", idPath: "id", cursorJson: '["old"]', mode: isWake ? "wake" : "spawn", sessionId: isWake ? `w${i}` : null, agentId: isWake ? null : `a${i}`, enabled: true, consecutiveFailures: 0, lastError: null, createdAt: past });
  }
}
const polls = (e, spawn, request = async () => ok, extra = {}) => new PollService({ db: e.db, control: e.control, isUsageLimited: () => false, pty: { isAlive: () => false }, resume: (id) => e.starts.push(`resume:${id}`), enqueueDurable: (id) => e.starts.push(`turn:${id}`), spawn, request, ...extra });
const noPollTrace = (e) => ["poll_fired", "poll_fire_failed", "poll_baseline_seeded"].every((k) => eventsOf(e, k).length === 0);

{
  const e = env(); seedPolls(e);
  await polls(e, plainStart(e)).tick(new Date());
  check("polls unpaused: every job fires, in order", same(e.starts, ["a1", "a2", "a3"]) && heldLines().length === 0);
}
{
  const e = env(); seedPolls(e);
  const before = rows(e, "getPollJob");
  let fetches = 0;
  const p = polls(e, plainStart(e, (n) => { if (n === 1) pause(e); }), async () => { fetches++; return ok; });
  await p.tick(new Date());
  check("polls mid-pass: only the first fires, the rest are not even fetched", same(e.starts, ["a1"]) && fetches === 1);
  check("polls mid-pass: the rest are untouched", same(rows(e, "getPollJob").slice(1), before.slice(1)));
  check("polls mid-pass: one log line naming 2 held back", heldLines().length === 1 && heldLines()[0].includes("2 due"));
  e.db.updatePollJob("j2", { agentId: "a3" });
  lift(e);
  await p.tick(later());
  await p.tick(later());
  check("polls after the lift: each fired once, the edited one at its new target", same(e.starts, ["a1", "a3", "a3"]));
}
for (const [label, answer] of [
  ["a good result", async () => ok],
  ["a failed result", async () => ({ ok: false, error: "503" })],
  ["a thrown fetch", async () => { throw new Error("network"); }],
]) {
  const e = env(); seedPolls(e);
  const before = rows(e, "getPollJob");
  let armed = true;
  const p = polls(e, plainStart(e), async () => { if (armed) { armed = false; pause(e); return answer(); } return ok; });
  await p.tick(new Date());
  check(`polls pause during the fetch, ${label}: nothing starts`, same(e.starts, []));
  check(`polls pause during the fetch, ${label}: every row is as before, no event`, same(rows(e, "getPollJob"), before) && noPollTrace(e));
  lift(e);
  await p.tick(later());
  check(`polls after the lift, ${label}: every job fired exactly once`, same(e.starts, ["a1", "a2", "a3"]));
}
{
  const e = env(); seedPolls(e);
  e.db.markPolled("j1", { lastPolledAt: past, nextPollAt: new Date(Date.parse(past) + 1).toISOString(), cursorJson: null });
  await polls(e, plainStart(e), async () => { pause(e); return ok; }).tick(new Date());
  check("polls pause during the first fetch of a new job: no baseline is seeded", e.db.getPollJob("j1").cursorJson === null && noPollTrace(e));
}
{
  const e = env(); seedPolls(e);
  const before = rows(e, "getPollJob");
  let armed = true;
  const p = polls(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => { if (armed) { armed = false; pause(e); } })(agentId, opts));
  await p.tick(new Date());
  check("polls pause during the pre-read: nothing starts", same(e.starts, []));
  check("polls pause during the pre-read: every row is as before, no failure or event", same(rows(e, "getPollJob"), before) && noPollTrace(e) && heldLines()[0]?.includes("3 due"));
  lift(e);
  await p.tick(later());
  check("polls after the lift: every job fired exactly once", same(e.starts, ["a1", "a2", "a3"]));
}
{
  const e = env(); seedPolls(e, [1]);
  const before = rows(e, "getPollJob");
  const woken = [];
  let armed = true;
  const p = polls(e, plainStart(e), async () => { if (armed) { armed = false; pause(e); } return ok; }, { resolveWakeTarget: (id) => { woken.push(id); return { sessionId: id }; } });
  await p.tick(new Date());
  check("polls wake: a pause during the fetch means no resume and no turn", same(woken, []) && same(e.starts, []));
  check("polls wake: the job is as before", same(rows(e, "getPollJob"), before));
  lift(e);
  await p.tick(later());
  check("polls wake after the lift: woken and given its turn once", same(woken, ["w1"]) && same(e.starts, ["turn:w1", "a2", "a3"]));
}
for (const [label, edit, verify] of [
  ["disable", (db) => db.updatePollJob("j1", { enabled: false }), (row, claimed) => row.enabled === false && row.nextPollAt === claimed],
  ["delete", (db) => db.deletePollJob("j1"), (row) => row === undefined],
]) {
  const e = env(); seedPolls(e);
  const at = new Date();
  await polls(e, plainStart(e), async () => { edit(e.db); pause(e); return ok; }).tick(at);
  check(`polls: a ${label} made during the fetch wins over the undo`, verify(e.db.getPollJob("j1"), new Date(at.getTime() + 60_000).toISOString()) && e.starts.length === 0);
}
{
  const e = env(); seedPolls(e);
  const moved = "2099-01-01T00:00:00.000Z";
  await polls(e, plainStart(e), async () => { e.db.claimPollJob("j1", moved); pause(e); return ok; }).tick(new Date());
  check("polls: a next_poll_at moved during the fetch wins over the undo", e.db.getPollJob("j1").nextPollAt === moved && e.starts.length === 0);
}
{
  const e = env(); seedPolls(e);
  e.db.restorePollClaim = () => { throw new Error("disk full"); };
  await polls(e, plainStart(e), async () => { pause(e); return ok; }).tick(new Date());
  check("polls failed undo: not started, waits for the next slot, logged", e.starts.length === 0 && e.db.getPollJob("j1").cursorJson === '["old"]' && logged.some((l) => l.includes("could not be undone")));
}

// ───────────────────────── every identity column of an undo ─────────────────────────
// One column moves between the claim and the undo; the undo must then change nothing at all.
const OTHER = "2098-01-01T00:00:00.000Z";
for (const [column, patch] of [["cron", { cron: "0 3 * * *" }], ["last_fired_at", { lastFiredAt: OTHER }], ["next_fire_at", { nextFireAt: OTHER }]]) {
  const e = env(); seedSchedules(e);
  let edited;
  await scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => { e.db.updateSchedule("s1", patch); edited = e.db.getSchedule("s1"); pause(e); })(agentId, prompt, opts)).tick(new Date());
  check(`schedule: a moved ${column} alone stops the undo`, same(e.db.getSchedule("s1"), edited) && e.starts.length === 0);
}
for (const [column, move] of [
  ["last_seq", (db, row) => db.advanceEventTriggerSeq("t1", 99, row.lastFiredAt)],
  ["last_fired_at", (db, row) => db.advanceEventTriggerSeq("t1", row.lastSeq, OTHER)],
]) {
  const e = env(); seedTriggers(e);
  let edited;
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => { move(e.db, e.db.getEventTrigger("t1")); edited = e.db.getEventTrigger("t1"); pause(e); })(agentId, opts)).tick(new Date());
  check(`trigger: a moved ${column} alone stops the undo`, same(e.db.getEventTrigger("t1"), edited) && e.starts.length === 0);
}
// (poll next_poll_at, its one identity column, is moved above.)

// ───────────────────────── a held-back item keeps its earlier values ─────────────────────────
const EARLIER = "2020-01-01T00:00:00.000Z";
{
  const e = env(); seedSchedules(e);
  e.db.updateSchedule("s1", { lastFiredAt: EARLIER });
  const before = rows(e, "getSchedule");
  await scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => pause(e))(agentId, prompt, opts)).tick(new Date());
  check("schedule: an earlier last_fired_at is put back", before[0].lastFiredAt === EARLIER && same(rows(e, "getSchedule"), before));
}
{
  const e = env(); seedTriggers(e);
  e.db.advanceEventTriggerSeq("t1", 0, EARLIER);
  const before = rows(e, "getEventTrigger");
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => pause(e))(agentId, opts)).tick(new Date());
  check("trigger: an earlier last_fired_at is put back (its fire floor survives)", before[0].lastFiredAt === EARLIER && same(rows(e, "getEventTrigger"), before));
}
for (const [when, run] of [
  ["during the fetch", (e) => polls(e, plainStart(e), async () => { pause(e); return ok; })],
  ["during the pre-read", (e) => polls(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => pause(e))(agentId, opts))],
]) {
  const e = env(); seedPolls(e);
  e.db.markPollFailed("j1", { nextPollAt: new Date(Date.parse(past) + 1).toISOString(), error: "earlier failure" });
  const before = rows(e, "getPollJob");
  await run(e).tick(new Date());
  check(`poll held back ${when}: the failure count and last error stay`, before[0].consecutiveFailures === 1 && same(rows(e, "getPollJob"), before));
}
for (const [label, answer] of [["a thrown fetch", async () => { throw new Error("network"); }], ["a failed result", async () => ({ ok: false, error: "503" })]]) {
  const e = env(); seedPolls(e);
  const at = new Date();
  await polls(e, plainStart(e), answer).tick(at);
  const row = e.db.getPollJob("j1");
  check(`poll unpaused, ${label}: backs off and counts the failure`, row.consecutiveFailures === 1 && !!row.lastError && row.nextPollAt === new Date(at.getTime() + 120_000).toISOString() && eventsOf(e, "poll_fire_failed").length === 3 && heldLines().length === 0);
}

// ───────────────────────── a row edited while an EARLIER item was starting ─────────────────────────
{
  const e = env(); seedSchedules(e);
  let edited;
  let n = 0;
  await scheduler(e, (agentId, prompt, opts) => wrapper("startManagerWithPrefetch", e, () => {
    if (++n === 1) { e.db.updateSchedule("s2", { lastFiredAt: EARLIER, nextFireAt: EARLIER }); edited = e.db.getSchedule("s2"); return; }
    pause(e);
  })(agentId, prompt, opts)).tick(new Date());
  check("schedule: the undo puts back the row as claimed, not as first listed", same(e.db.getSchedule("s2"), edited) && same(e.starts, ["a1"]));
}
for (const [label, edit] of [
  ["deleted", (db) => db.deleteEventTrigger("t2")],
  ["disabled", (db) => db.updateEventTrigger("t2", { enabled: false })],
  ["re-enabled (watermark re-seeded)", (db) => { db.updateEventTrigger("t2", { enabled: false }); db.updateEventTrigger("t2", { enabled: true, lastSeq: db.getMaxEventSeq() }); }],
]) {
  const e = env(); seedTriggers(e);
  let edited;
  const t = triggers(e, plainStart(e, (n) => { if (n === 1) { edit(e.db); edited = e.db.getEventTrigger("t2"); } }));
  await t.tick(new Date());
  check(`trigger ${label} during an earlier start: not fired, row left alone, the rest go on`, same(e.starts, ["a1", "a3"]) && same(e.db.getEventTrigger("t2"), edited));
}
{
  const e = env(); seedTriggers(e);
  let edited;
  let n = 0;
  await triggers(e, (agentId, kickoff, opts) => wrapper("startNewWithPrefetch", e, () => {
    if (++n === 1) { e.db.advanceEventTriggerSeq("t2", 0, EARLIER); edited = e.db.getEventTrigger("t2"); return; }
    pause(e);
  })(agentId, opts)).tick(new Date());
  check("trigger: the undo puts back the row as claimed, not as first listed", edited.lastFiredAt === EARLIER && same(e.db.getEventTrigger("t2"), edited) && same(e.starts, ["a1"]));
}

// ───────────────────────── the prefetch wrappers ─────────────────────────
{
  const e = env();
  const beforeStart = () => e.control.assertStartNotPaused();
  pause(e);
  let refused = 0;
  // role null (not undefined, which would take the parameter's "manager" default) selects the no-pre-read path.
  let reads = 0;
  await wrapper("startNewWithPrefetch", e, () => { reads++; }, null, null)("a1", { beforeStart }).catch((err) => { if (err.haltCause === "pause") refused++; });
  check("wrapper: the path with no pre-read asks beforeStart too", refused === 1 && e.starts.length === 0 && reads === 0);
  lift(e);
  await wrapper("startNewWithPrefetch", e, () => { reads++; }, null, null)("a1", { beforeStart });
  check("wrapper: unpaused, the start is made with no pre-read", same(e.starts, ["a1"]) && reads === 0);
}

console.error = realError;
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
