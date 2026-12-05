// B1 DB round 18, the Scheduler's two separate budgets (TS tests scheduler-auditor-budget and scheduler-deferral-reemit section 1).
// The manager cap counts only scheduler-spawned managers and the auditor budget counts both auditor kinds; both are daemon-wide platform config read once at boot (PATCH /api/platform/config, then a restart).
// A schedule that finds its budget full keeps its past due time, stamps its deferral and files one schedule_fire_deferred event per change of reason.
import { waitFor } from "../lib/client.mjs";
import { CRON, SCHEDULER_ENV, capped, dueInOrder, eventOf, eventsOf, rowOf, scheduled, sessionsOf } from "../lib/scheduler-budget.mjs";
import { S } from "../lib/runner.mjs";

const COVERS = ["POST /api/schedules", "POST /api/schedules/:id", "GET /api/schedules", "PATCH /api/platform/config", "GET /api/orchestration/events", "GET /api/sessions"];
const kindsOf = async (c, agentId) => (await sessionsOf(c, agentId)).map((s) => s.role);
const deferred = async (c, id) => (await eventsOf(c, "schedule_fire_deferred", id)).map((e) => [e.managerSessionId, e.detail.cron, e.detail.kind, e.detail.reason]);

export default [
  S("db-scheduler-the-manager-cap-and-the-auditor-budget-each-defer-only-their-own-kind-and-a-deferral-is-filed-once", "with one manager and one auditor allowed, the second manager and the second auditor schedule of a pass are deferred with their own reason while the auditor between them fires, and a later pass files nothing more for them", COVERS, async (c) => {
    await capped(c, { managers: 1, auditors: 1 });
    const x = await scheduled(c, [["m1", "manager"], ["m2", "manager"], ["a1", "auditor"], ["a2", "auditor"], ["m3", "manager"]]);
    const first = [x.m1, x.m2, x.a1, x.a2].map((e) => e.schedule);
    const dueAt = dueInOrder(c, first);
    await eventOf(c, "schedule_fired", x.m1.schedule.id, "the first manager's fire");
    await eventOf(c, "schedule_fired", x.a1.schedule.id, "the auditor's fire");
    await eventOf(c, "schedule_fire_deferred", x.m2.schedule.id, "the second manager's deferral");
    await eventOf(c, "schedule_fire_deferred", x.a2.schedule.id, "the second auditor's deferral");
    c.eq("the first manager fired once and holds one manager session", [(await eventsOf(c, "schedule_fired", x.m1.schedule.id)).length, await kindsOf(c, x.m1.agent.id)], [1, ["manager"]]);
    c.eq("the first auditor fired once, with the manager cap full, and holds one auditor session", [(await eventsOf(c, "schedule_fired", x.a1.schedule.id)).length, await kindsOf(c, x.a1.agent.id), (await deferred(c, x.a1.schedule.id)).length], [1, ["auditor"], 0]);
    c.eq("the second manager is deferred once, session-less, by the manager cap, and never fired", [await deferred(c, x.m2.schedule.id), (await eventsOf(c, "schedule_fired", x.m2.schedule.id)).length, (await sessionsOf(c, x.m2.agent.id)).length], [[["", CRON, "manager", "manager cap (1) reached"]], 0, 0]);
    c.eq("the second auditor is deferred once, session-less, by the auditor budget, and never fired", [await deferred(c, x.a2.schedule.id), (await eventsOf(c, "schedule_fired", x.a2.schedule.id)).length, (await sessionsOf(c, x.a2.agent.id)).length], [[["", CRON, "auditor", "auditor budget (1) reached"]], 0, 0]);
    const m1s = await sessionsOf(c, x.m1.agent.id);
    const m1f = await eventsOf(c, "schedule_fired", x.m1.schedule.id);
    const m1row = await rowOf(c, x.m1.schedule.id);
    c.eq("the fired event names the started manager's session, the due time moved past the pass and the last fire is stamped", [m1s.length, m1f.length, !!m1s[0]?.id && m1f[0]?.managerSessionId === m1s[0].id, m1row.nextFireAt > dueAt[x.m1.schedule.id], typeof m1row.lastFiredAt], [1, 1, true, true, "string"]);
    const m2 = await rowOf(c, x.m2.schedule.id);
    c.eq("the deferred manager keeps its past due time, its reason and no last fire", [m2.nextFireAt, m2.lastDeferredReason, typeof m2.lastDeferredAt, m2.lastFiredAt], [dueAt[x.m2.schedule.id], "manager cap (1) reached", "string", null]);
    dueInOrder(c, [x.m3.schedule]);
    await eventOf(c, "schedule_fire_deferred", x.m3.schedule.id, "a later schedule's deferral, filed in a pass after the first");
    c.eq("that later pass deferred the third manager and re-read both earlier deferred schedules, filing nothing more for them and leaving the first one's stamp", [await deferred(c, x.m3.schedule.id), (await deferred(c, x.m2.schedule.id)).length, (await deferred(c, x.a2.schedule.id)).length, (await rowOf(c, x.m2.schedule.id)).lastDeferredAt === m2.lastDeferredAt], [[["", CRON, "manager", "manager cap (1) reached"]], 1, 1, true]);
  }, { own: true, env: SCHEDULER_ENV }),

  S("db-scheduler-a-workspace-auditor-fills-the-shared-auditor-budget-and-a-manager-after-the-deferred-auditor-still-fires", "with room for three managers and one auditor, a due workspace-auditor takes the auditor budget, the auditor schedule after it is deferred, and the manager schedule after that still fires", COVERS, async (c) => {
    await capped(c, { managers: 3, auditors: 1 });
    const x = await scheduled(c, [["w1", "workspace-auditor"], ["a1", "auditor"], ["m1", "manager"]]);
    dueInOrder(c, [x.w1.schedule]);
    await eventOf(c, "schedule_fired", x.w1.schedule.id, "the workspace-auditor's fire");
    dueInOrder(c, [x.a1, x.m1].map((e) => e.schedule));
    await eventOf(c, "schedule_fire_deferred", x.a1.schedule.id, "the auditor's deferral");
    await eventOf(c, "schedule_fired", x.m1.schedule.id, "the manager's fire");
    c.eq("the workspace-auditor fired once and holds one workspace-auditor session", [(await eventsOf(c, "schedule_fired", x.w1.schedule.id)).length, await kindsOf(c, x.w1.agent.id)], [1, ["workspace-auditor"]]);
    c.eq("the auditor schedule is deferred once by the shared budget and holds no session", [await deferred(c, x.a1.schedule.id), (await sessionsOf(c, x.a1.agent.id)).length], [[["", CRON, "auditor", "auditor budget (1) reached"]], 0]);
    c.eq("the manager after it fired once, holds one manager session and was not deferred", [(await eventsOf(c, "schedule_fired", x.m1.schedule.id)).length, await kindsOf(c, x.m1.agent.id), (await deferred(c, x.m1.schedule.id)).length], [1, ["manager"], 0]);
  }, { own: true, env: SCHEDULER_ENV }),

  S("db-scheduler-a-deferral-is-filed-again-when-its-reason-changes-between-passes-and-stamps-the-new-time", "a manager schedule deferred by the manager cap and then changed to the auditor kind while the auditor budget is full is deferred again for the new reason, with a second event and a later stamp", COVERS, async (c) => {
    await capped(c, { managers: 1, auditors: 1 });
    const x = await scheduled(c, [["m1", "manager"], ["a1", "auditor"], ["s", "manager"]]);
    dueInOrder(c, [x.m1, x.a1, x.s].map((e) => e.schedule));
    await eventOf(c, "schedule_fired", x.m1.schedule.id, "the manager's fire");
    await eventOf(c, "schedule_fired", x.a1.schedule.id, "the auditor's fire");
    await eventOf(c, "schedule_fire_deferred", x.s.schedule.id, "the third schedule's deferral");
    const before = await rowOf(c, x.s.schedule.id);
    c.eq("the third schedule is deferred by the manager cap with a stamp", [before.lastDeferredReason, typeof before.lastDeferredAt], ["manager cap (1) reached", "string"]);
    c.status("the owner changes its kind to auditor", await c.api.post(`/api/schedules/${x.s.schedule.id}`, { kind: "auditor" }), 200);
    const second = await waitFor(async () => { const e = await eventsOf(c, "schedule_fire_deferred", x.s.schedule.id); return e.length > 1 ? e : null; }, { what: "the second deferral", timeoutMs: 45000 }).catch(() => eventsOf(c, "schedule_fire_deferred", x.s.schedule.id));
    c.eq("two deferral events were filed, one per reason, in order", [...second].sort((a, b) => a.ts.localeCompare(b.ts)).map((e) => [e.detail.kind, e.detail.reason]), [["manager", "manager cap (1) reached"], ["auditor", "auditor budget (1) reached"]]);
    const after = await rowOf(c, x.s.schedule.id);
    c.eq("the row carries the new reason and a later stamp, and never fired", [after.lastDeferredReason, after.lastDeferredAt > before.lastDeferredAt, after.lastFiredAt], ["auditor budget (1) reached", true, null]);
  }, { own: true, env: SCHEDULER_ENV }),
];
