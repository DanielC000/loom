// Shared helpers of the worker park / unpark / resume scenarios (scenarios/b1-park-*.mjs; TS test worker-park-and-resume, cards e6277d9c and 06a8eec6).
import { waitFor } from "./client.mjs";
import { calm } from "./idle.mjs";

export const PARK_KINDS = "worker_parked,worker_unparked,worker_retired,worker_retirement_lifted,worker_park_wake_deferred";

/** One manager's view of a worker: its worker_list row, or undefined once the row is gone from the list. */
export const rowOf = async (mgr, id) => ((await mgr.orch.call("worker_list")).data ?? []).find((w) => w.workerSessionId === id);
export const wakesOf = async (c, id) => (await c.api.get(`/api/sessions/${id}/wakes`)).json;
export const eventsFor = async (c, id, kinds = PARK_KINDS) => ((await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json ?? []).filter((e) => e.workerSessionId === id);
export const archived = async (c, id) => (await c.api.get(`/api/archived-sessions/${id}`)).status === 200;

/** What proves a resumed engine is the SAME engine session: the boot's resume id and own engine session id, no fork flag in its argv, and the session row's engine session id (read after the call, so a re-minted id shows). */
export const sameEngineFacts = async (c, id, boot) => [boot?.resumeId, boot?.engineSessionId, (boot?.argv ?? []).includes("--fork-session"), (await c.sessionRow(id))?.engineSessionId];

/** Everything a refused park, unpark or resume must leave exactly as it found it. */
export async function stateOf(c, mgr, id) {
  const row = await rowOf(mgr, id);
  return {
    listed: row !== undefined,
    processState: row?.processState ?? null,
    parked: row?.parked ?? null,
    parkedWakeAt: row?.parkedWakeAt ?? null,
    wakes: (await wakesOf(c, id)).map((w) => w.id).sort(),
    events: (await eventsFor(c, id)).map((e) => e.id).sort(),
    boots: c.bootCount(id),
    archived: await archived(c, id),
  };
}

/** The engine of session `id` ignores Ctrl-C from now on (FAKE:IGNORE_INT), so a graceful stop keeps it live until the daemon escalates to a hard kill. */
export const ignoreCtrlC = async (c, id) => {
  const n = c.promptsOf(id).length;
  c.status("(setup) the engine is told to ignore Ctrl-C", await c.api.post(`/api/sessions/${id}/input`, { text: "FAKE:IGNORE_INT" }), 200);
  await waitFor(() => c.promptsOf(id).length > n, { what: `session ${id} armed`, timeoutMs: 30000 });
  await calm(c, id);
};

/** A wait whose outcome is itself a check: a timeout is a failed check, never a silent pass of the reads after it. */
export const awaited = async (c, label, wait) => c.check(label, await wait.then(() => true, () => false));

/** The manager parks the idle worker for `minutes`, then waits (softly: the caller asserts the row afterwards) until the worker's process is gone from the fleet view. */
export async function parkAndWait(c, mgr, w, minutes = 1000) {
  const r = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes });
  await waitFor(async () => (await rowOf(mgr, w.id))?.processState === "exited", { what: `worker ${w.id} parked and its process gone`, timeoutMs: 30000 }).catch(() => null);
  return r;
}

/** The manager stops the worker (the retiring stop) and waits for its archive. */
export async function stopAndWait(c, mgr, w) {
  const r = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
  await waitFor(() => archived(c, w.id), { what: `worker ${w.id} stopped and archived`, timeoutMs: 30000 }).catch(() => null);
  return r;
}
