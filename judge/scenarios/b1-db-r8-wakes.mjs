// B1 DB round 8, the fallback wake a worker sets while its own gate runs (TS test wake-auto-cancel-on-queued-result): the gate's completion notice cancels it whether the notice is handed over at once or held.
import { waitFor } from "../lib/client.mjs";
import { calm } from "../lib/idle.mjs";
import { rawArrivalIndex, sleeping } from "../lib/engine-events.mjs";
import { eventsOf } from "../lib/never-started.mjs";
import { parkedOnGate, wakeNotes } from "../lib/gate-park.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-a-a-gate-completion-notice-handed-over-at-once-cancels-the-fallback-wake-set-while-the-gate-ran", "a worker's gate that settles while the worker is idle hands the completion notice over at once and cancels the wake the worker set after the gate started, while the wake set before it started stays pending", ["run_gate", "wake_me", "GET /api/sessions/:id/wakes"], async (c) => {
    const { w, hold } = await parkedOnGate(c, "feat(judge): idle at the gate's end");
    hold.release();
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("[loom:gate-done]")), { what: "the gate's completion notice reaching the worker", timeoutMs: 40000 });
    c.eq("the notice was handed over at once, so none was held for the worker", (await eventsOf(c, "session_message_queued")).filter((x) => x.workerSessionId === w.id && String(x.detail?.text).includes("[loom:gate-done]")).length, 0);
    c.eq("only the wake set before the gate started is left", await wakeNotes(c, w.id), ["wake before the gate"]);
  }),

  own("db-a-a-gate-completion-notice-held-for-a-busy-worker-also-cancels-the-fallback-wake", "a worker's gate that settles while the worker is mid-turn holds the completion notice and still cancels the wake the worker set after the gate started, while the wake set before it started stays pending", ["run_gate", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const { w, hold } = await parkedOnGate(c, "feat(judge): busy at the gate's end");
    c.status("(setup) the worker is told to sleep", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 40000" }), 200);
    await waitFor(() => sleeping(c.eventsOfBoot(c.bootOf(w.id))), { what: "the worker's engine in its sleeping turn", timeoutMs: 25000 });
    hold.release();
    const held = await waitFor(async () => { const e = (await eventsOf(c, "session_message_queued")).filter((x) => x.workerSessionId === w.id && String(x.detail?.text).includes("[loom:gate-done]")); return e.length ? e : null; }, { what: "the completion notice held for the busy worker", timeoutMs: 40000 }).catch(() => []);
    const asleep = c.eventsOfBoot(c.bootOf(w.id));
    c.eq("(setup) the notice is held while the worker's sleep-start has no sleep-end", [held.length, sleeping(asleep)], [1, true]);
    c.eq("only the wake set before the gate started is left", await wakeNotes(c, w.id), ["wake before the gate"]);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("[loom:gate-done]")), { what: "the held notice reaching the worker once its sleep ends", timeoutMs: 70000 });
    const log = c.eventsOfBoot(c.bootOf(w.id));
    const arrivedAt = rawArrivalIndex(log, "[loom:gate-done]");
    c.check("the notice's first bytes reach the worker's terminal only after its sleeping turn has ended, none having been written into the turn", log.findIndex((e) => e.ev === "sleep-end") >= 0 && arrivedAt > log.findIndex((e) => e.ev === "sleep-end"), JSON.stringify(log.map((e) => e.ev)));
  }),
];
