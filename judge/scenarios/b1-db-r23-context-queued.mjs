// DB B1 round 23, the context watcher's nudge to a BUSY manager (TS test context-watcher-delivery, card 49fdcbbc, part 2 and the baseline of part 3): a nudge the manager's pty holds for its next turn boundary (accepted, not yet delivered) is stamped and counted like a delivered one.
// The TS test ticks a ContextWatcher over a recording pty stub that answers { delivered: false, queued: true }. Here the daemon ticks it every 5 s (LOOM_CONTEXT_WATCH_INTERVAL_MS, the floor) over a real manager whose engine is asleep in a long turn, so the real pty answers queued; the measured context is written into the engine transcript (lib/usage.mjs).
// The not-accepted halves (TS L62-L64, L95, L96, L111, L112) have no route: a system nudge to a live manager is never refused by the pty (judge/runs/cccf796c-r23/no-route-greps.txt).
import { waitFor } from "../lib/client.mjs";
import { sleepBusy } from "../lib/busy-turn.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const NUDGE = "[loom:context]";
const OVER = 850_000;
const stateOf = (c, id) => {
  const db = openRead(c.daemon.loomHome);
  try { return { ...db.prepare("SELECT last_context_nudge_at AS at, context_nudge_unanswered AS n FROM sessions WHERE id = ?").get(id) }; } finally { db.close(); }
};
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), NUDGE);

export default [
  S("db-context-watcher-stamps-and-counts-a-nudge-held-for-a-busy-manager-and-delivers-it-when-the-turn-ends", "a manager asleep in a long turn and measured over the context ratio has its nudge held (none in its stdin yet) while the nudge time is stamped and one unanswered nudge is counted, and the held nudge reaches it once the turn ends", ["POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("held")));
    await c.idle(mgr.sess.id);
    await sleepBusy(c, { id: mgr.sess.id }, 40000);
    const row = await setContext(c, mgr.sess.id, { inputTokens: OVER, model: "claude-opus-4-8", midTurn: true });
    c.eq("(setup) the daemon measured the context over the ratio mid-turn", [row.ctxInputTokens, row.busy], [OVER, true]);
    c.check("(S) the nudge time is stamped", await waitFor(() => (stateOf(c, mgr.sess.id).at ? true : null), { what: "the stamped nudge time", timeoutMs: 60000 }).then(() => true, () => false));
    const held = { state: stateOf(c, mgr.sess.id), busy: (await c.sessionRow(mgr.sess.id)).busy, delivered: nudgesOf(c, mgr.sess.id).length };
    c.eq("at the stamp: one unanswered, the manager still busy and its stdin holds no nudge (only the stdin part tells held from lost)", [held.state.n, held.busy, held.delivered], [1, true, 0]);
    c.check("(S) the held nudge reaches the manager once its turn ends", await waitFor(() => (nudgesOf(c, mgr.sess.id).length >= 1 ? true : null), { what: "the held nudge delivered", timeoutMs: 60000 }).then(() => true, () => false));
    c.eq("delivery adds no second count: one nudge in its stdin, one unanswered, the stamp unchanged", [nudgesOf(c, mgr.sess.id).length, stateOf(c, mgr.sess.id).n, stateOf(c, mgr.sess.id).at], [1, 1, held.state.at]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),
];
