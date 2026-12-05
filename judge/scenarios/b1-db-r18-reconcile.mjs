// B1 DB round 18, the Scheduler's boot reconcile of schedules that were mid-deferral when the daemon went down (TS test scheduler-deferral-reemit, sections 2, 2b and 2c).
// The deferrals are made by the daemon itself (a full manager cap); the stop is a graceful restart. The boot never fires a missed occurrence: it moves the due time forward, and an enabled schedule's deferral is replaced by the miss.
import { CRON, SCHEDULER_ENV, capped, dueInOrder, eventOf, eventsOf, rowOf, scheduled, sessionsOf } from "../lib/scheduler-budget.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("db-scheduler-boot-replaces-an-enabled-deferral-with-the-miss-clears-a-disabled-one-and-leaves-a-not-yet-due-one", "a restart replaces the deferral of a still-due enabled schedule with a missed-fire record and event and a later due time, clears a disabled schedule's deferral without an event, leaves a deferral whose due time is in the future, and fires nothing", ["POST /api/schedules", "POST /api/schedules/:id", "GET /api/schedules", "PATCH /api/platform/config", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    await capped(c, { managers: 1, auditors: 1 });
    const x = await scheduled(c, [["m1", "manager"], ["live", "manager"], ["off", "manager"], ["later", "manager"]]);
    const ids = [x.m1, x.live, x.off, x.later].map((e) => e.schedule);
    const dueAt = dueInOrder(c, ids);
    await eventOf(c, "schedule_fired", x.m1.schedule.id, "the first manager's fire");
    for (const k of ["live", "off", "later"]) await eventOf(c, "schedule_fire_deferred", x[k].schedule.id, `the ${k} schedule's deferral`);
    c.status("the owner disables the second deferred schedule", await c.api.post(`/api/schedules/${x.off.schedule.id}`, { enabled: false }), 200);
    c.status("the owner moves the third deferred schedule's cron, which puts its due time in the future", await c.api.post(`/api/schedules/${x.later.schedule.id}`, { cron: "0 0 2 1 *" }), 200);
    const before = Object.fromEntries(await Promise.all(["live", "off", "later"].map(async (k) => [k, await rowOf(c, x[k].schedule.id)])));
    c.eq("(setup) each of the three still carries the cap deferral", ["live", "off", "later"].map((k) => [before[k].lastDeferredReason, typeof before[k].lastDeferredAt]), [["manager cap (1) reached", "string"], ["manager cap (1) reached", "string"], ["manager cap (1) reached", "string"]]);
    c.eq("(setup) only the enabled one is still due; the cron change moved the other's due time past now", [before.live.nextFireAt, before.later.nextFireAt > new Date().toISOString()], [dueAt[x.live.schedule.id], true]);
    await c.daemon.restart();
    await eventOf(c, "schedule_fire_missed", x.live.schedule.id, "the missed record after the restart");
    const next = new Date(new Date().getFullYear() + 1, 0, 1).toISOString();
    const live = await rowOf(c, x.live.schedule.id);
    c.eq("the enabled schedule's due time moved to the next cron slot and its deferral became the miss, stamped later", [live.nextFireAt, live.lastDeferredReason, live.lastDeferredAt > before.live.lastDeferredAt, live.lastFiredAt], [next, `missed — daemon down (was due ${dueAt[x.live.schedule.id]})`, true, null]);
    c.eq("exactly one missed event names it with its cron, kind, original due time and reason", (await eventsOf(c, "schedule_fire_missed", x.live.schedule.id)).map((e) => [e.managerSessionId, e.detail]), [["", { scheduleId: x.live.schedule.id, cron: CRON, kind: "manager", dueAt: dueAt[x.live.schedule.id], reason: "daemon down" }]]);
    const off = await rowOf(c, x.off.schedule.id);
    c.eq("the disabled schedule's deferral is cleared, its due time moved on, and no missed event exists for it", [off.enabled, off.lastDeferredReason, off.lastDeferredAt, off.nextFireAt, (await eventsOf(c, "schedule_fire_missed", x.off.schedule.id)).length], [false, null, null, next, 0]);
    const later = await rowOf(c, x.later.schedule.id);
    c.eq("the schedule whose due time is in the future keeps its deferral and its due time and has no missed event", [later.lastDeferredReason, later.lastDeferredAt, later.nextFireAt, (await eventsOf(c, "schedule_fire_missed", x.later.schedule.id)).length], [before.later.lastDeferredReason, before.later.lastDeferredAt, before.later.nextFireAt, 0]);
    c.eq("nothing was fired for the three after the restart, and the first manager's schedule still has its one fire", [(await Promise.all(["live", "off", "later"].map(async (k) => (await eventsOf(c, "schedule_fired", x[k].schedule.id)).length + (await sessionsOf(c, x[k].agent.id)).length))), (await eventsOf(c, "schedule_fired", x.m1.schedule.id)).length], [[0, 0, 0], 1]);
  }, { own: true, env: SCHEDULER_ENV }),
];
