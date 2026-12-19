// DB B1 round 21: the manager emergency interrupt fires at most once per session while the mid-turn sampler keeps re-measuring it (TS test context-watcher-sampler-cascade).
// The TS test runs the sampler and the watcher in process over a stub interrupt. Here the daemon runs both (the watcher ticks every 5 s, LOOM_CONTEXT_WATCH_INTERVAL_MS) over a real manager that the judge puts into long turns and measures MID-TURN by appending usage to the engine transcript (lib/usage.mjs); the interrupt is the real redirect.
// The anchor of the absence reads: a witness manager measured after the last reading is nudged by a later tick, and that tick judged the cascade manager too (its turn outlasts the wait).
import { waitFor } from "../lib/client.mjs";
import { sleepBusy } from "../lib/busy-turn.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const OPUS = "claude-opus-4-8";
const NUDGE = "[loom:context]";
const emergencies = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=context_emergency_interrupt")).json.filter((e) => e.managerSessionId === id);

export default [
  S("db-context-emergency-interrupt-fires-once-per-manager-while-it-is-measured-in-every-new-turn-over-the-floor", "a manager measured mid-turn over its emergency floor is interrupted once, and a new turn measured again over the floor (with the routine nudge off) draws no second interrupt, the later tick being proven by a witness manager's nudge", ["POST /api/sessions/:id/input", "PATCH /api/projects/:id/config", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project(c.uniq("cascade"));
    c.status("(setup) the project's emergency floor is 0.85 and its routine nudge is off", await c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { emergencyRecycleAtContextRatio: 0.85, recycleAtContextRatio: 0 } }), 200);
    const mgr = await c.manager(p);
    const id = mgr.sess.id;
    await c.idle(id);

    await sleepBusy(c, { id }, 40000);
    const measured = await setContext(c, id, { inputTokens: 900_000, model: OPUS, midTurn: true });
    c.eq("(setup) the daemon measured 900000 tokens on the manager mid-turn", [measured.ctxInputTokens, measured.busy], [900_000, true]);
    const fired = await waitFor(async () => (await emergencies(c, id))[0], { what: "the emergency interrupt event", timeoutMs: 60000 }).catch(() => ({ detail: {} }));
    c.eq("the first reading over the floor files one emergency interrupt with its percent and an honest delivery shape", [(await emergencies(c, id)).length, fired.detail.pct, typeof fired.detail.interrupting], [1, 90, "boolean"]);

    c.check("(setup) the emergency text reached the manager and its turn is over", await waitFor(() => (c.promptsOf(id).some((t) => t.includes("[loom:context-emergency:redirect]")) ? true : null), { what: "the emergency text reaching the manager", timeoutMs: 90000 }).then(() => true, () => false));
    await c.idle(id);
    await sleepBusy(c, { id }, 60000);
    await setContext(c, id, { inputTokens: 950_000, model: OPUS, midTurn: true });
    const witness = await c.manager(await c.project(c.uniq("cascade-witness")));
    await c.idle(witness.sess.id);
    await setContext(c, witness.sess.id, { inputTokens: 850_000, model: OPUS });
    const told = await waitFor(() => notesOf(c.promptsOf(witness.sess.id), NUDGE)[0], { what: "the witness manager's nudge, a tick after the cascade manager's second reading", timeoutMs: 40000 }).catch(() => undefined);
    c.check("(S witness) the witness manager was nudged, so a tick after the second measured turn has run", told !== undefined);
    c.eq("the new turn measured at 95% draws no second interrupt: still one event, the first one's", [(await emergencies(c, id)).map((e) => e.detail.pct)], [[90]]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),
];
