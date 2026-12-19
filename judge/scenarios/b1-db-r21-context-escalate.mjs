// DB B1 round 21: the manager context watcher's persisted nudge state, its re-nudge cadence and its one escalation at the cap (TS test context-watcher-escalate, parts 1-5; part 6 is validator and resolver calls with no route).
// The TS test ticks a ContextWatcher in process over a recording pty stub. Here the daemon ticks it every 5 s (LOOM_CONTEXT_WATCH_INTERVAL_MS, the floor) over live managers whose measured context the judge writes into the engine transcript (lib/usage.mjs), and every nudge is read from the manager's own stdin.
// PLANTED: the stored nudge state (last_context_nudge_at, context_nudge_unanswered, context_nudge_policy) where a nudge cannot be waited for in minutes (the 20 minute cadence, a cap of three unanswered nudges); each plant is read back.
// The anchor of every absence read: a witness manager measured after the plant is nudged by a later tick, and that tick judged every manager over the ratio.
import { waitFor } from "../lib/client.mjs";
import { openRead, editLive, rebootManager } from "../lib/legacy-db.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const NUDGE = "[loom:context]";
const OPUS = "claude-opus-4-8";
const OVER = 850_000;
const MIN = 60 * 1000;

const stateOf = (c, id) => {
  const db = openRead(c.daemon.loomHome);
  try { return { ...db.prepare("SELECT context_nudge_policy AS policy, last_context_nudge_at AS at, context_nudge_unanswered AS n FROM sessions WHERE id = ?").get(id) }; } finally { db.close(); }
};
const plant = (c, id, { at, n, policy }) => {
  editLive(c, (db) => db.prepare("UPDATE sessions SET last_context_nudge_at = ?, context_nudge_unanswered = ?, context_nudge_policy = ? WHERE id = ?").run(at, n, policy ?? "watching", id));
  const s = stateOf(c, id);
  c.eq("(setup, PLANTED) the manager stores the planted nudge state",[s.at, s.n, s.policy], [at, n, policy ?? "watching"]);
};
const escalations = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=context_escalated")).json.filter((e) => e.managerSessionId === id);
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), NUDGE);
/** A live manager that is idle and has not been measured yet (a measurement over the ratio is what makes the watcher look at it). */
const manager = async (c, config) => {
  const mgr = await c.manager(await c.project(c.uniq("esc")));
  if (config) c.status("(setup) the project's own cadence and cap are set", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: config }), 200);
  await c.idle(mgr.sess.id);
  return mgr;
};
const measure = async (c, mgr) => { const row = await setContext(c, mgr.sess.id, { inputTokens: OVER, model: OPUS }); c.eq(`(setup) the daemon measured ${OVER} tokens on the manager`,row.ctxInputTokens, OVER); };
const nudged = (c, mgr, count, what) => waitFor(() => (nudgesOf(c, mgr.sess.id).length >= count ? true : null), { what, timeoutMs: 60000 }).then(() => true, () => false);

export default [
  S("db-context-watcher-nudge-state-persists-across-a-restart-paces-the-renudge-by-the-cadence-and-escalates-once-at-the-cap", "a manager over the context ratio is nudged once and its state is stored, a restart keeps it and draws no early nudge, a nudge older than the cadence is repeated, a manager at the unanswered cap is escalated once instead of nudged, the project's own cadence and cap apply, and an escalated manager stays silent", ["daemon boot (context watcher ticker)", "GET /api/orchestration/events"], async (c) => {
    const first = await manager(c);
    const quick = await manager(c);
    const capped = await manager(c);
    const done = await manager(c);
    const tight = await manager(c, { recycleNudgeIntervalMinutes: 60, maxUnansweredRecycleNudges: 1 });
    const past = (minutes) => new Date(Date.now() - minutes * MIN).toISOString();

    const cappedAt = past(120);
    plant(c, capped.sess.id, { at: cappedAt, n: 3 });
    plant(c, done.sess.id, { at: null, n: 0, policy: "escalated" });
    const tightAt = past(30);
    plant(c, tight.sess.id, { at: tightAt, n: 1 });
    for (const m of [first, capped, done, tight]) await measure(c, m);

    c.check("(S) the first manager over the ratio is nudged", await nudged(c, first, 1, "the first manager's nudge"));
    const s1 = stateOf(c, first.sess.id);
    c.eq("the nudge names the wind-down and the recycle tool; the stored state is one unanswered nudge stamped now, policy still watching", [nudgesOf(c, first.sess.id).length, nudgesOf(c, first.sess.id)[0]?.includes("/loom-session-end"), nudgesOf(c, first.sess.id)[0]?.includes("recycle_me"), s1.n, Math.abs(Date.parse(s1.at) - Date.now()) < 5 * MIN, s1.policy], [1, true, true, 1, true, "watching"]);

    c.check("(S) the manager planted at the cap draws its escalation", await waitFor(async () => ((await escalations(c, capped.sess.id)).length > 0 ? true : null), { what: "the cap escalation", timeoutMs: 60000 }).then(() => true, () => false));
    const esc = await escalations(c, capped.sess.id);
    c.eq("at the cap the manager is escalated ONCE (reason, three unanswered, its percent) and its policy flips to escalated", [esc.length, esc[0]?.detail, stateOf(c, capped.sess.id).policy], [1, { reason: "unanswered_cap", unanswered: 3, pct: 85 }, "escalated"]);

    plant(c, quick.sess.id, { at: past(5), n: 1 });
    await measure(c, quick);
    const witness = await manager(c);
    await measure(c, witness);
    c.check("(S witness) a manager measured after the plants is nudged, so a tick that judged every manager has run", await nudged(c, witness, 1, "the witness manager's nudge"));
    c.eq("inside the cadence no nudge repeats, a planted-escalated manager is silent, and the escalated capped manager is not nudged by a later tick", [nudgesOf(c, quick.sess.id).length, nudgesOf(c, done.sess.id).length, (await escalations(c, done.sess.id)).length, nudgesOf(c, tight.sess.id).length, (await escalations(c, tight.sess.id)).length, nudgesOf(c, capped.sess.id).length], [0, 0, 0, 0, 0, 0]);
    c.eq("the escalated manager's planted state and the tight project's planted state are unchanged, and the first manager still has its one nudge", [stateOf(c, done.sess.id), stateOf(c, tight.sess.id), stateOf(c, first.sess.id).n, (await escalations(c, capped.sess.id)).length], [{ policy: "escalated", at: null, n: 0 }, { policy: "watching", at: tightAt, n: 1 }, 1, 1]);

    plant(c, quick.sess.id, { at: past(25), n: 1 });
    c.check("(S) a nudge older than the 20 minute cadence is repeated", await nudged(c, quick, 1, "the repeated nudge"));
    c.eq("the repeat counts the second unanswered nudge and the manager is not escalated yet", [stateOf(c, quick.sess.id).n, (await escalations(c, quick.sess.id)).length], [2, 0]);
    plant(c, tight.sess.id, { at: past(70), n: 1 });
    c.check("(S) the tight project's manager is escalated once its 60 minute cadence has passed at its cap of one", await waitFor(async () => ((await escalations(c, tight.sess.id)).length > 0 ? true : null), { what: "the tight project's escalation", timeoutMs: 60000 }).then(() => true, () => false));
    c.eq("it is escalated with its own cap of one, and the cap escalation of the first manager did not repeat", [(await escalations(c, tight.sess.id)).map((e) => e.detail), (await escalations(c, capped.sess.id)).length], [[{ reason: "unanswered_cap", unanswered: 1, pct: 85 }], 1]);

    const stamp = stateOf(c, first.sess.id);
    const before = nudgesOf(c, first.sess.id).length;
    await rebootManager(c, first, () => undefined);
    c.eq("a restart keeps the first manager's stored state byte for byte", stateOf(c, first.sess.id), stamp);
    const later = await manager(c);
    await measure(c, later);
    c.check("(S witness) a manager measured after the restart is nudged, so a tick after the restart judged the first manager again", await nudged(c, later, 1, "the post-restart witness nudge"));
    const firstRow = await c.sessionRow(first.sess.id);
    c.eq("the restarted manager is not nudged inside its cadence: same state, one nudge, live, still measured over the ratio", [stateOf(c, first.sess.id), nudgesOf(c, first.sess.id).length, firstRow?.ctxInputTokens, firstRow?.processState], [stamp, before, OVER, "live"]);
    c.eq("after a later tick the escalated tight manager is still not nudged and still escalated once", [nudgesOf(c, tight.sess.id).length, (await escalations(c, tight.sess.id)).length], [0, 1]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),
];
