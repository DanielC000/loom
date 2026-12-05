// A session start is retried once ONLY when the engine was killed from outside (see externalKill); every retry is printed and counted, and a run with more than MAX_START_RETRIES fails.
import { bootsOfSession, eventsOfBoot } from "./engine-events.mjs";

export const MAX_START_RETRIES = 3;
const SELF_END = new Set(["engine-exit", "engine-fatal"]);
const retries = [];

/**
 * Evidence that a session's engine was killed by something else: the daemon logged its pty exit as not intended, and the fake engine's own log has no
 * exit, fatal error or signal for its pid (a self-exit always logs one). `pidReused`: another session's pty or reap line on this daemon names the same pid.
 * Null when the session did not die that way. A death with a logged self-end is a real engine failure and is never retried.
 */
export function externalKill(daemonOutput, readEvents, id, since = 0) {
  const m = new RegExp(`\\[pty\\] exit ${id} code=\\S+ intended=false pid=(\\d+)`).exec(daemonOutput);
  if (!m) return null;
  const events = typeof readEvents === "function" ? readEvents() : readEvents; // the fake log is large and polled every 100 ms: read it only once a death is logged
  const pid = Number(m[1]);
  const boot = bootsOfSession(events, id).pop();
  if (boot && eventsOfBoot(events, boot).some((e) => SELF_END.has(e.ev))) return null;
  if (!boot && events.some((e) => e.t >= since && SELF_END.has(e.ev))) return null; // no boot of ours, but an engine ended on its own since the start was posted: not provably an outside kill
  const pidReused = daemonOutput.split("\n").some((l) => l.startsWith("[pty") && l.includes(`pid=${pid}`) && !l.includes(id));
  return { pid, enginePid: boot?.pid ?? null, pidReused };
}

/** The retry covers node-pty's known late-kill race in the TS reference only: a daemon under judgement (JUDGE_DAEMON_CMD) or a mutant run must fail on such a death, never be excused by it. */
export const retriesAllowed = (env = process.env, argv = process.argv) => !env.JUDGE_DAEMON_CMD && !argv.includes("--mutant-run");

export function noteRetry(scenario, session, kill) {
  retries.push({ scenario, session, pid: kill.pid });
  if (process.env.JUDGE_SELFTEST) return; // a selftest's forced retries must not read as the run's own in a log grep
  console.log(`RETRIED-START ${scenario} ${session} ${kill.pid} (engine pid ${kill.enginePid ?? "never booted"}, pty pid seen earlier on this daemon: ${kill.pidReused ? "yes" : "no"})`);
}

export const startRetries = () => retries.length;

/** Per-scenario counts, most first, so a scenario that always needs a retry stands out. */
export function retriesByScenario() {
  const by = new Map();
  for (const r of retries) by.set(r.scenario, (by.get(r.scenario) ?? 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1]);
}
