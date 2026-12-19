// A scenario whose checks all passed but whose teardown failed (a stopped session still live at the bound, a fake engine still alive) is re-run ONCE alone
// after its shard finishes. A failed check, a thrown scenario or a scenario that made no checks is never retried, and a leak inside one scenario repeats in isolation, so it stays red.
// Every retry is printed with the first failure and counted; a run with more than MAX_TEARDOWN_RETRIES fails. Allowed exactly where a session-start retry is.
import { retriesAllowed } from "./start-retries.mjs";

export const MAX_TEARDOWN_RETRIES = 8;
const retries = [];

export const teardownRetries = () => retries.length;

/** One entry per retry, in order: the scenario and what its first attempt left behind. */
export const teardownRetryDetails = () => retries.map((r) => `${r.id} (first attempt: ${r.stuck} engines stuck, ${r.late} outlived a stop)`);

/** The message `stopNewSessions` throws when a stopped session is still live at its bound: the only stop error that is a slow stop. */
const STOP_BOUND = /^daemon still reports \d+ stopped session/;

/** The teardown error of a result that was green until its teardown, else null. `okBeforeTeardown` implies no error, so `res.error` is the teardown's own. */
export const teardownOnlyFailure = (res, okBeforeTeardown) => (okBeforeTeardown && !res.ok ? res.error : null);

/**
 * The verdict of a scenario after its teardown, from what the scenario left (`ok`, `error`) and what the teardown found: `stopError` (the stop of the new sessions
 * threw), `stuck` and `detail` (engines alive after the reap), `daemonNote` (the daemon's state, appended to a `fetch failed` error; null when it does not apply).
 * `teardownFailure` is set only for a scenario that was green until the teardown, so it is the single place the retry decision is made.
 */
export function settleTeardown({ ok, error, stopError = null, stuck = [], detail = [], daemonNote = null, daemonCrashed = false }) {
  const intended = !daemonCrashed && (!stopError || STOP_BOUND.test(stopError)); // a dead daemon or any other stop error (`fetch failed`) is a crash, never a slow stop
  let good = ok;
  let err = error;
  if (stopError) { good = false; err = `${err ? `${err} | ` : ""}teardown: ${stopError}`; }
  if (daemonNote && /fetch failed/.test(err ?? "")) err = `${err} | ${daemonNote}`;
  if (stuck.length) { good = false; err = `${err ? `${err} | ` : ""}scenario left ${stuck.length} fake engine process(es) alive after teardown: ${stuck.join(",")} [${detail.join("; ")}]`; }
  return { ok: good, error: err, teardownFailure: intended ? teardownOnlyFailure({ ok: good, error: err }, ok) : null };
}

/**
 * Replaces each teardown-only red in `results` by the verdict of `rerun(id)` (the scenario alone; resolves to its one-element result list).
 * A green rerun keeps the first failure in `retriedTeardown`; a red one is the result.
 */
export async function retryTeardownFailures(results, rerun, { allowed = retriesAllowed(), log = console.log } = {}) {
  if (!allowed) return results;
  const out = [];
  for (const r of results) {
    if (!r.teardownFailure) { out.push(r); continue; }
    const [again] = await rerun(r.id);
    retries.push({ id: r.id, stuck: r.enginesStuck ?? 0, late: r.enginesLate ?? 0 });
    log(`TEARDOWN-RETRY ${r.id} first failure: ${r.teardownFailure} (first attempt: ${r.enginesStuck ?? 0} engines stuck, ${r.enginesLate ?? 0} outlived a stop) -> ${again.ok ? "green in isolation" : `red again: ${again.error ?? "a check failed"}`}`);
    out.push({ ...again, retriedTeardown: r.teardownFailure });
  }
  return out;
}

/** The runner's whole retry step: nothing under `--bail` (it stops at the first red) or on a rerun itself; otherwise `retryTeardownFailures` with the default allowance. `runOne(scenario)` resolves to its result list. */
export async function retryTeardownIfEligible(results, scenarios, { retryTeardown, bail, runOne, log }) {
  if (!retryTeardown || bail) return results;
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  return retryTeardownFailures(results, (id) => runOne(byId.get(id)), { log });
}
