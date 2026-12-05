// B1 pty round 8, the interrupts a busy worker is sent: the context watcher's own (TS test redirect-worker-context-interrupt) and a manager's worker_redirect (TS test pty-interrupt-redirect).
// The worker sleeps in one long turn so the interrupt lands mid-turn; the watcher ticks every 5 s (own daemon, LOOM_CONTEXT_WATCH_INTERVAL_MS at its floor). A negative is anchored to an event: a witness worker over the same floor, measured after, is interrupted by a later tick that judged them all.
import { waitFor } from "../lib/client.mjs";
import { arrivedBefore, bareEscapes, rawInputOf } from "../lib/engine-events.mjs";
import { parkedOnGate } from "../lib/gate-park.mjs";
import { queueOf } from "../lib/idle.mjs";
import { afterQueued, occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const OPUS = "claude-opus-4-8";
const TAG = "[loom:worker-context-interrupt:redirect]";
const SLEEP_MS = 90000;
const OPTS = { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } };
const eventsOf = async (c, kind, id) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json.filter((e) => e.workerSessionId === id);
const sleeps = (c, id) => { const boot = c.bootOf(id); return boot ? c.eventsOfBoot(boot).filter((e) => e.ev === "sleep-start").length : 0; };
const sleepBusy = async (c, w, ms = SLEEP_MS) => {
  const before = sleeps(c, w.id);
  c.status(`(setup) worker ${w.id} is told to sleep`, await c.api.post(`/api/sessions/${w.id}/input`, { text: `FAKE:SLEEP ${ms}` }), 200);
  await waitFor(async () => sleeps(c, w.id) > before && (await c.sessionRow(w.id)).busy === true, { what: `worker ${w.id} asleep in its turn` });
};
const overFloor = async (c, w) => {
  await sleepBusy(c, w);
  await setContext(c, w.id, { inputTokens: 880_000, model: OPUS, midTurn: true });
};
const bootEvents = (c, id) => c.eventsOfBoot(c.bootOf(id));
const stdinOf = (c, id) => rawInputOf(bootEvents(c, id));
const soon = (fn, what, timeoutMs = 60000) => waitFor(fn, { what, timeoutMs }).catch(() => undefined);

export default [
  S("pty-worker-over-the-interrupt-floor-while-its-own-gate-runs-or-waits-is-left-alone-and-interrupted-once-the-gate-has-settled", "two busy workers measured at 88% of their window during their turns, one whose own run_gate is running and one whose own run_gate waits behind it, draw no worker_context_interrupt event and no redirect while a witness worker at the same reading with no gate is interrupted, and once the gates have settled each of the two is interrupted once at the same reading", ["run_gate", "events_search", "POST /api/sessions/:id/input"], async (c) => {
    const { mgr, w, hold } = await parkedOnGate(c, "feat(judge): over the floor with its own gate running");
    const waiting = await c.worker(mgr, { title: "feat(judge): over the floor with its own gate waiting" });
    await c.idle(waiting.id);
    const waitingRun = (await waiting.mcp()).call("run_gate", {});
    waitingRun.catch(() => null);
    c.onDone(async () => { await waitingRun.catch(() => null); });
    const gates = async () => (await c.api.get("/api/gates/active")).json.gates;
    await soon(async () => (await gates()).some((g) => g.sessionId === waiting.id && g.phase === "queued"), "the second worker's gate waiting behind the first");
    const witness = await c.worker(mgr, { title: "feat(judge): over the floor with no gate" });
    await c.idle(witness.id);
    await overFloor(c, w);
    await overFloor(c, waiting);
    await overFloor(c, witness);
    const fired = await soon(async () => (await eventsOf(c, "worker_context_interrupt", witness.id))[0], "the witness worker's interrupt event, filed by a tick after both gated workers' readings");
    c.eq("(witness) the worker with no gate is interrupted at its 88%, so a tick that also judged the two gated workers has run", fired?.detail?.pct, 88);
    c.eq("(setup) the first worker's gate is still running and the second's still waiting", (await gates()).filter((g) => [w.id, waiting.id].includes(g.sessionId)).map((g) => [g.sessionId === w.id ? "first" : "second", g.phase]).sort(), [["first", "running"], ["second", "queued"]]);
    c.eq("neither gated worker has an interrupt event or a redirect event", await Promise.all([w, waiting].map(async (x) => [(await eventsOf(c, "worker_context_interrupt", x.id)).length, (await eventsOf(c, "redirect_worker", x.id)).length])), [[0, 0], [0, 0]]);

    hold.release();
    const later = await Promise.all([w, waiting].map((x) => soon(async () => (await eventsOf(c, "worker_context_interrupt", x.id))[0], "the interrupt event of a gated worker once the gates have settled")));
    c.eq("(retry) once the gates have settled each of the two is interrupted at the same 88%, once, filed under its manager", await Promise.all([w, waiting].map(async (x, i) => [later[i]?.detail?.pct, later[i]?.managerSessionId, (await eventsOf(c, "worker_context_interrupt", x.id)).length, (await eventsOf(c, "redirect_worker", x.id)).length])), [[88, mgr.sess.id, 1, 1], [88, mgr.sess.id, 1, 1]]);
    await soon(() => [w, waiting].every((x) => stdinOf(c, x.id).includes(TAG)), "the interrupt text reaching both gated workers' terminals");
    c.eq("(retry) the interrupt text reached each of the two once", [w, waiting].map((x) => occurrencesOf([stdinOf(c, x.id)], TAG)), [1, 1]);
  }, OPTS),

  S("pty-worker-interrupt-is-delivered-ahead-of-the-managers-queued-direction-which-follows-as-its-own-later-turn", "a busy worker holding a manager direction that is measured at 88% during its turn is interrupted, the interrupt text reaches its terminal before the direction, and the direction is not discarded but is delivered once as a turn of its own after the interrupt's turn", ["worker_message", "events_search", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const w = await c.worker(mgr, { title: "feat(judge): over the floor with a manager direction held" });
    await c.idle(w.id);
    await sleepBusy(c, w, 30000);
    const direction = c.uniq("MGRDIR").toUpperCase();
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: direction })).data;
    c.eq("(setup) the manager's direction is held behind the worker's turn", [sent.delivered, sent.queued, sent.position], [false, true, 1]);
    await setContext(c, w.id, { inputTokens: 880_000, model: OPUS, midTurn: true });
    const fired = await soon(async () => (await eventsOf(c, "worker_context_interrupt", w.id))[0], "the worker's interrupt event");
    c.eq("(setup) the worker is interrupted at its 88%, the event reporting the interrupt and filed under its manager", [fired?.detail?.pct, fired?.detail?.interrupting, fired?.managerSessionId], [88, true, mgr.sess.id]);
    await soon(() => occurrencesOf(c.promptsOf(w.id), direction) > 0 && occurrencesOf(c.promptsOf(w.id), TAG) > 0, "the held direction and the interrupt text both reaching the worker after its sleep", 60000);
    const barrier = await afterQueued(c, w.id).then(() => true, () => false);
    c.check("(setup) the barrier marker typed behind the held texts reached the worker, so what follows reads a settled stdin", barrier, "afterQueued timed out");
    const input = stdinOf(c, w.id);
    const at = { interrupt: input.indexOf(TAG), direction: input.indexOf(direction) };
    c.check("the interrupt text reached the worker's terminal first and the manager's direction after it", at.interrupt >= 0 && at.direction > at.interrupt, JSON.stringify(at));
    const turns = c.promptsOf(w.id);
    c.eq("the direction was delivered once, and in a turn of its own, not the interrupt's", [occurrencesOf(turns, direction), turns.filter((t) => t.includes(direction) && t.includes(TAG)).length], [1, 0]);
    c.eq("the interrupt text was delivered once, a redirect_worker event was filed under the manager, and nothing is left queued for the worker", [occurrencesOf(turns, TAG), (await eventsOf(c, "redirect_worker", w.id)).map((e) => e.managerSessionId), (await queueOf(c, w.id)).length], [1, [mgr.sess.id], 0]);
  }, OPTS),

  S("pty-worker-redirect-writes-one-escape-to-a-busy-worker-and-none-to-an-idle-one-and-delivers-the-redirect-as-a-turn-either-way", "worker_redirect to a worker in a long turn writes exactly one bare ESC byte to its terminal and its redirect text is delivered once as a turn of its own after the interrupt settles, while a redirect to an idle worker writes no ESC and is delivered at once", ["worker_redirect", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const busy = await c.worker(mgr, { title: "feat(judge): redirected in a long turn" });
    const idle = await c.worker(mgr, { title: "feat(judge): redirected while idle" });
    await c.idle(busy.id);
    await c.idle(idle.id);
    const escapesBefore = [busy, idle].map((w) => bareEscapes(bootEvents(c, w.id)));
    await sleepBusy(c, busy, 20000);
    const redirects = { busy: c.uniq("REDIRBUSY").toUpperCase(), idle: c.uniq("REDIRIDLE").toUpperCase() };
    const heldRedirect = (await mgr.orch.call("worker_redirect", { workerSessionId: busy.id, text: redirects.busy })).data;
    c.eq("(setup) the redirect to the busy worker is held and reports the interrupt", [heldRedirect.delivered, heldRedirect.interrupting, heldRedirect.landsAt], [false, true, "after-interrupt"]);
    const idleRedirect = (await mgr.orch.call("worker_redirect", { workerSessionId: idle.id, text: redirects.idle })).data;
    c.eq("(setup) the redirect to the idle worker is delivered at once", idleRedirect.delivered, true);
    await soon(() => occurrencesOf(c.promptsOf(busy.id), redirects.busy) > 0, "the redirect reaching the busy worker after its sleep", 60000);
    await soon(() => occurrencesOf(c.promptsOf(idle.id), redirects.idle) > 0, "the redirect reaching the idle worker");
    await afterQueued(c, busy.id);
    await afterQueued(c, idle.id);
    c.eq("the busy worker was sent exactly one bare ESC byte and the idle worker none", [busy, idle].map((w, i) => bareEscapes(bootEvents(c, w.id)) - escapesBefore[i]), [1, 0]);
    c.eq("the busy worker's redirect reached its terminal before its sleep ended: the interrupt cleared the turn and drained it, not the turn's end", arrivedBefore(bootEvents(c, busy.id), redirects.busy, "sleep-end"), true);
    c.eq("each redirect was delivered once, to its own worker only", [occurrencesOf(c.promptsOf(busy.id), redirects.busy), occurrencesOf(c.promptsOf(idle.id), redirects.idle), occurrencesOf(c.promptsOf(busy.id), redirects.idle), occurrencesOf(c.promptsOf(idle.id), redirects.busy)], [1, 1, 0, 0]);
  }, { own: true }),
];
