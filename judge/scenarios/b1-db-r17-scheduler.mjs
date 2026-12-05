// B1 DB round 17, a scheduled manager fire that the daemon refuses (TS tests scheduler-second-live-manager-refusal, scheduler-fire-failed).
// The refusal is the product route to a throwing spawn: the schedule's agent already has a live manager. A sibling schedule on a free agent fires in the same pass and is the control and the event anchor.
import { waitFor } from "../lib/client.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

const eventsOf = async (c, kinds, id) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json.filter((e) => e.detail?.scheduleId === id);

export default [
  S("db-scheduler-a-due-schedule-whose-agent-already-has-a-live-manager-is-refused-and-keeps-its-cadence", "a due manager schedule whose agent already has a live manager files one session-less failure event carrying the schedule, its cron, its kind and the refusal naming the live holder, starts no second session, leaves the live manager untouched, stays enabled and claims its slot, while a sibling schedule on a free agent due in the same pass fires and files no failure", ["POST /api/schedules", "GET /api/schedules", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const a = await c.manager();
    const free = await c.agent(a.p.id, "sched-free");
    const mk = async (agentId, name) => { const r = await c.api.post("/api/schedules", { agentId, cron: "0 0 1 1 *", name }); c.status(`(setup) the ${name} schedule is stored`, r, 201); return r.json; };
    const blocked = await mk(a.agent.id, "blocked");
    const sibling = await mk(free.id, "sibling");
    const dueAt = new Date(Date.now() + 45000).toISOString();
    await rebootManager(c, a, (db) => { for (const s of [blocked, sibling]) db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(dueAt, s.id); });
    c.eq("(setup) the scheduler is on and the manager is live again", [(await c.api.get("/api/orchestration/status")).json.schedulerEnabled, (await c.sessionRow(a.sess.id))?.processState], [true, "live"]);
    const failed = await waitFor(async () => { const e = await eventsOf(c, "schedule_fire_failed", blocked.id); return e.length ? e : null; }, { what: "the failure event", timeoutMs: 120000 }).catch(() => []);
    await waitFor(async () => (await eventsOf(c, "schedule_fired", sibling.id)).length > 0, { what: "the sibling's fire", timeoutMs: 60000 }).catch(() => null);
    c.eq("exactly one failure event names the blocked schedule, with an empty manager session, its cron and kind", [failed.length, failed[0]?.managerSessionId, failed[0]?.detail?.cron, failed[0]?.detail?.kind], [1, "", "0 0 1 1 *", "manager"]);
    c.check("its error names the live manager that held the agent", typeof failed[0]?.detail?.error === "string" && failed[0].detail.error.includes(a.sess.id), JSON.stringify(failed[0]?.detail));
    c.eq("the blocked schedule never fired and its agent still has only the one live manager", [(await eventsOf(c, "schedule_fired", blocked.id)).length, (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === a.agent.id).map((s) => [s.id, s.processState])], [0, [[a.sess.id, "live"]]]);
    const sc = (await c.api.get("/api/schedules")).json.find((x) => x.id === blocked.id);
    c.eq("the blocked schedule stays enabled, claims its slot (the next fire moved past the due time and the claim stamped its last fire)", [sc.enabled, sc.nextFireAt > dueAt, typeof sc.lastFiredAt], [true, true, "string"]);
    c.eq("(control) the sibling schedule fired once, started a manager of its own agent and filed no failure", [(await eventsOf(c, "schedule_fired", sibling.id)).length, (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === free.id && s.role === "manager").length, (await eventsOf(c, "schedule_fire_failed", sibling.id)).length], [1, 1, 0]);
  }, { own: true, env: { LOOM_SCHEDULER_ENABLED: "1", LOOM_SCHEDULER_INTERVAL_MS: "5000" } }),
];
