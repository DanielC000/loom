// B1 DB round 18, a scheduled auditor fire that the daemon refuses (TS test scheduler-fire-failed, section 5, the auditor path).
// Reachable only for a schedule the agent surface made (createdBy "agent"): POST /api/schedules stamps "human", which skips the grant-carryover check, so the human twin below fires.
// The refusal is explicitRoleGrantCarryoverError thrown by startAuditor: the bound profile's own role (manager) differs from the forced auditor role and it carries a human-set grant.
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const CRON = "0 0 1 1 *";
const eventsOf = async (c, kinds, id) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json.filter((e) => e.detail?.scheduleId === id);

export default [
  S("db-scheduler-an-agent-made-auditor-schedule-is-refused-for-a-profile-grant-while-a-human-made-twin-fires", "an auditor schedule made through the Platform Lead's schedule_create on an agent whose profile has the manager role and a human-set vaultWrite files one session-less failure event carrying the schedule, its cron, kind auditor and the whole carryover refusal, mints no session, stays enabled and claims its slot, while the same schedule made through POST /api/schedules on an identical agent fires an auditor session", ["schedule_create", "POST /api/schedules", "POST /api/profiles", "POST /api/agents/:id", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const L = await lead(c);
    const p = await c.project();
    const prof = await c.api.post("/api/profiles", { name: c.uniq("GrantRig"), role: "manager", description: "carries a human-set grant", allowDelta: [], skills: null, model: null, icon: null, browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, vaultWrite: true });
    c.status("(setup) the owner stores a manager profile with vaultWrite", prof, 201);
    const bound = async (name) => { const a = await c.agent(p.id, name); c.status(`(setup) ${name} is bound to the profile`, await c.api.post(`/api/agents/${a.id}`, { profileId: prof.json.id }), 200); return a; };
    const viaLead = await bound("sched-by-lead");
    const viaRest = await bound("sched-by-rest");
    const made = await L.call("schedule_create", { agentId: viaLead.id, cron: CRON, kind: "auditor", name: "by-lead" });
    c.eq("(setup) the lead's schedule is an enabled auditor schedule on the first agent", [made.kind, made.enabled, made.agentId], ["auditor", true, viaLead.id]);
    const twin = await c.api.post("/api/schedules", { agentId: viaRest.id, cron: CRON, kind: "auditor", name: "by-rest" });
    c.status("(setup) the owner's twin schedule is stored", twin, 201);
    const dueAt = new Date(Date.now() - 1000).toISOString();
    editLive(c, (db) => { for (const id of [made.id, twin.json.id]) db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(dueAt, id); });
    const failed = await waitFor(async () => { const e = await eventsOf(c, "schedule_fire_failed", made.id); return e.length ? e : null; }, { what: "the failure event", timeoutMs: 120000 }).catch(() => []);
    const fired = await waitFor(async () => { const e = await eventsOf(c, "schedule_fired", twin.json.id); return e.length ? e : null; }, { what: "the twin's fire", timeoutMs: 60000 }).catch(() => []);
    c.eq("exactly one failure event names the lead's schedule, with an empty session, its cron and kind auditor", [failed.length, failed[0]?.managerSessionId, failed[0]?.detail?.cron, failed[0]?.detail?.kind], [1, "", CRON, "auditor"]);
    c.eq("its error is the whole grant-carryover refusal", failed[0]?.detail?.error, 'cannot spawn as role "auditor": the bound profile\'s own role is "manager" and it (or this agent) carries human-set vaultWrite (it grants write access into a human-reviewed vault corpus) — ask the human to authorize this spawn, or rebind a profile without them');
    const sessions = (await c.api.get("/api/sessions")).json;
    c.eq("the lead's schedule never fired and its agent has no session at all", [(await eventsOf(c, "schedule_fired", made.id)).length, sessions.filter((s) => s.agentId === viaLead.id).length], [0, 0]);
    const sc = (await c.api.get("/api/schedules")).json.find((x) => x.id === made.id);
    c.eq("the lead's schedule stays enabled and claims its slot (the next fire moved past the due time and the claim stamped its last fire)", [sc.enabled, sc.nextFireAt > dueAt, typeof sc.lastFiredAt], [true, true, "string"]);
    const auditors = sessions.filter((s) => s.agentId === viaRest.id);
    c.eq("(control) the owner's twin fired once, started exactly one auditor session of its own agent with the fired event's id, and filed no failure", [fired.length, auditors.map((s) => [s.id, s.role]), fired[0]?.managerSessionId, (await eventsOf(c, "schedule_fire_failed", twin.json.id)).length], [1, [[fired[0]?.managerSessionId, "auditor"]], auditors[0]?.id, 0]);
  }, { own: true, env: { LOOM_SCHEDULER_ENABLED: "1", LOOM_SCHEDULER_INTERVAL_MS: "5000" } }),
];
