import { waitFor } from "./client.mjs";

const sleeps = (c, id) => { const boot = c.bootOf(id); return boot ? c.eventsOfBoot(boot).filter((e) => e.ev === "sleep-start").length : 0; };

/** Puts worker `w` into one long turn: it is told to sleep and this returns once its engine has begun sleeping and the daemon marks it busy. */
export async function sleepBusy(c, w, ms) {
  const before = sleeps(c, w.id);
  c.status(`(setup) worker ${w.id} is told to sleep`, await c.api.post(`/api/sessions/${w.id}/input`, { text: `FAKE:SLEEP ${ms}` }), 200);
  await waitFor(async () => sleeps(c, w.id) > before && (await c.sessionRow(w.id)).busy === true, { what: `worker ${w.id} asleep in its turn` });
}

/** True when `s` is exactly what `Date.prototype.toISOString` prints for some time; never throws on other text. */
export const isIso = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;

/** The events of manager `id`'s own timeline, oldest first (their `ts` are the daemon's own clock, so they order against a time the daemon stamped without any other clock). */
export const eventsOfManager = async (c, id) => (await c.api.get(`/api/orchestration/events?managerId=${id}`)).json;

/** The newest `ts` among `events`, or null. */
export const newestTs = (events) => events.map((e) => e.ts).sort().at(-1) ?? null;

/** The turns of session `id` holding `text`, oldest first. */
export const turnsWith = (c, id, text) => c.promptsOf(id).filter((t) => t.includes(text));
