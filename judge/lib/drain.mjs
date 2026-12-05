// Seams for scenarios that read what a BUSY session's queue holds and how it drains: the fake engine is held in FAKE:SLEEP, so every message sent meanwhile is queued.
import { waitFor } from "./client.mjs";

export const queueOf = async (c, id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending;

/** Holds the session's engine busy for `ms` and returns once the sleep has started; `marker` rides the sleep turn so later turns can be cut after it. */
export const holdBusy = async (c, id, marker, ms = 5000) => {
  const boot = c.bootOf(id);
  const sleeps = () => c.eventsOfBoot(boot).filter((e) => e.ev === "sleep-start").length;
  const before = sleeps();
  c.status("(setup) the session is told to sleep", await c.api.post(`/api/sessions/${id}/input`, { text: `FAKE:SLEEP ${ms} ${marker}` }), 200);
  await waitFor(() => sleeps() > before, { what: "the session held busy" });
};

const NOTICE = "[loom:prompt-mismatch]";

/**
 * The turns the engine took after the one carrying `marker`, once one carrying `last` has arrived and the session is idle with nothing queued.
 * A `[loom:prompt-mismatch]` notice among them fails the check.
 */
export const turnsAfter = async (c, id, marker, last) => {
  await waitFor(() => c.promptsOf(id).some((t) => t.includes(last)), { what: `${last} delivered`, timeoutMs: 60000 });
  await c.idle(id);
  await waitFor(async () => (await queueOf(c, id)).length === 0, { what: "nothing left queued behind the last turn awaited", timeoutMs: 60000 });
  await c.idle(id);
  const all = c.promptsOf(id);
  const turns = all.slice(all.findIndex((t) => t.includes(marker)) + 1);
  c.eq(`no ${NOTICE} notice is among the turns drained, once the session is idle with an empty queue`, turns.filter((t) => t.startsWith(NOTICE)).map((t) => t.slice(0, 60)), []);
  return turns;
};
