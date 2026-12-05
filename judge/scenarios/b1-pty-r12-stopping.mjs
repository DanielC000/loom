// B1 pty round 12, a redirect to a worker being stopped (TS test pty-interrupt-redirect, its stopping case): the host does not fight the stop, so no ESC is written and the redirect is never delivered.
// The engine ignores Ctrl-C, so the stop's two interrupts end the turn but not the process: the session stays live and stopping for the graceful escalation's whole window, with its busy flag stale (no Stop hook fires).
import { waitFor } from "../lib/client.mjs";
import { bareEscapes } from "../lib/engine-events.mjs";
import { sleepBusy } from "../lib/busy-turn.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const bootEvents = (c, id) => c.eventsOfBoot(c.bootOf(id));
const armed = async (c, w) => {
  c.status(`(setup) worker ${w.id} is told to ignore Ctrl-C`, await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:IGNORE_INT" }), 200);
  await waitFor(() => bootEvents(c, w.id).some((e) => e.ev === "prompt" && e.prompt === "FAKE:IGNORE_INT"), { what: "engine armed to ignore Ctrl-C" });
  await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: `worker ${w.id} idle again` });
};

export default [
  S("pty-redirect-to-a-worker-being-stopped-writes-no-escape-and-delivers-nothing-while-a-redirect-to-a-busy-worker-not-being-stopped-writes-one", "worker_redirect to a busy worker whose stop is under way writes no ESC byte and its text never reaches the engine, while the same redirect to a busy worker that is not being stopped writes exactly one", ["worker_redirect", "POST /api/sessions/:id/stop"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const stopped = await c.worker(mgr, { title: "feat(judge): redirected while stopping" });
    const control = await c.worker(mgr, { title: "feat(judge): redirected in a long turn, not stopped" });
    await c.idle(stopped.id);
    await c.idle(control.id);
    await armed(c, stopped);
    await armed(c, control);
    await sleepBusy(c, stopped, 30000);
    await sleepBusy(c, control, 30000);
    const text = { stopped: c.uniq("REDIRSTOP").toUpperCase(), control: c.uniq("REDIRCTL").toUpperCase() };
    const escapes = (w) => bareEscapes(bootEvents(c, w.id));
    const before = [escapes(stopped), escapes(control)];

    c.status("the busy worker is stopped", await c.api.post(`/api/sessions/${stopped.id}/stop`, {}), 200);
    const mid = await c.sessionRow(stopped.id);
    c.eq("(setup) the stop is under way: the worker is still live and its busy flag is still stale", [mid.processState, mid.busy], ["live", true]);
    const refused = await mgr.orch.call("worker_redirect", { workerSessionId: stopped.id, text: text.stopped });
    const held = (await mgr.orch.call("worker_redirect", { workerSessionId: control.id, text: text.control })).data;
    c.eq("(setup) the redirect to the worker not being stopped is held and reports the interrupt", [held.delivered, held.interrupting], [false, true]);
    c.eq("the redirect to the stopping worker is not delivered, whatever the call returned", refused.data?.delivered ?? false, false);

    await waitFor(async () => (await c.sessionRow(stopped.id))?.processState !== "live", { what: "the stopped worker's session ending", timeoutMs: 40000 });
    await waitFor(() => occurrencesOf(c.promptsOf(control.id), text.control) > 0, { what: "the control's redirect reaching it after its interrupt", timeoutMs: 60000 });
    c.eq("the stopping worker was sent no bare ESC byte and the control worker exactly one", [escapes(stopped) - before[0], escapes(control) - before[1]], [0, 1]);
    c.eq("the redirect text never reached the stopping worker's engine as a turn and the control's reached its own once", [occurrencesOf(c.promptsOf(stopped.id), text.stopped), occurrencesOf(c.promptsOf(control.id), text.control)], [0, 1]);
  }, { own: true }),
];
