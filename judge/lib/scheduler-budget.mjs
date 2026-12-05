// Scheduler budget scenarios: the daemon-wide manager cap and auditor budget are boot-bound platform config, a due schedule is made due by one transaction, and the events are read by schedule id.
import { waitFor } from "./client.mjs";
import { editLive } from "./legacy-db.mjs";

export const CRON = "0 0 1 1 *";
export const SCHEDULER_ENV = { LOOM_SCHEDULER_ENABLED: "1", LOOM_SCHEDULER_INTERVAL_MS: "5000" };

export const eventsOf = async (c, kinds, id) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json.filter((e) => e.detail?.scheduleId === id);
export const rowOf = async (c, id) => (await c.api.get("/api/schedules")).json.find((s) => s.id === id);
export const sessionsOf = async (c, agentId) => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agentId);

/** A human sets the caps and restarts the daemon (both are read once at boot). */
export async function capped(c, { managers, auditors }) {
  c.status("(setup) a human sets the daemon-wide manager cap and auditor budget", await c.api.patch("/api/platform/config", { maxConcurrentManagers: managers, maxConcurrentAuditors: auditors }), 200);
  await c.daemon.restart();
  c.eq("(setup) the restarted daemon runs the scheduler", (await c.api.get("/api/orchestration/status")).json.schedulerEnabled, true);
}

/** A project with one agent per name; the schedule of each is made through POST /api/schedules with its kind. */
export async function scheduled(c, specs) {
  const p = await c.project();
  const out = {};
  for (const [name, kind] of specs) {
    const agent = await c.agent(p.id, `bud-${name}`);
    const r = await c.api.post("/api/schedules", { agentId: agent.id, cron: CRON, kind, name });
    c.status(`(setup) the ${name} ${kind} schedule is stored`, r, 201);
    out[name] = { agent, schedule: r.json };
  }
  return out;
}

/** Makes the schedules due in ONE transaction, the first listed the earliest, so the scheduler sees them in that order. Returns each due time. */
export function dueInOrder(c, schedules) {
  const base = Date.now() - 1000 * (schedules.length + 1);
  const at = Object.fromEntries(schedules.map((s, i) => [s.id, new Date(base + i * 1000).toISOString()]));
  editLive(c, (db) => { db.exec("BEGIN"); for (const s of schedules) db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(at[s.id], s.id); db.exec("COMMIT"); });
  return at;
}

/** The events of one kind for a schedule once any exist; [] when none arrives in time, so the caller's assertion on the events is what fails, not this wait. */
export const eventOf = (c, kinds, id, what, timeoutMs = 45000) => waitFor(async () => { const e = await eventsOf(c, kinds, id); return e.length ? e : null; }, { what, timeoutMs }).catch(() => []);
