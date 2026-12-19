// B1 DB round 4, a worker's exit (TS test worker-exited-without-report): an engine that dies with its task still in progress is recorded and the manager is told.
import { waitFor } from "../lib/client.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("db-worker-dying-in-progress-is-recorded-and-the-manager-told-but-a-reported-or-stopped-worker-is-not", "a worker whose engine exits while its task is still in progress gets one worker_exited_without_report event under its manager, naming its task and branch, and its manager is sent an EXITED nudge that points at the transcript and the merge review and is not the idle copy, with the card left in progress, while a worker that reported done before it exited and a worker its manager stopped leave neither an event nor a nudge", ["worker_report", "worker_stop", "events_search", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) crash recovery is off for the project, so the exit is final", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { crashRecoveryMaxAttempts: 0 } }), 200);
    const exitedEvents = async (id) => ((await mgr.orch.call("events_search", { sessionId: id, kind: ["worker_exited_without_report"], limit: 20 })).data.events ?? []);
    const exitNow = async (w) => {
      c.status(`(setup) worker ${w.id.slice(0, 8)} is told to exit`, await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:EXIT 1" }), 200);
      await waitFor(async () => (await goneOrExited(w.id)), { what: `worker ${w.id} exited` });
    };
    const goneOrExited = async (id) => { const live = await c.sessionRow(id); return live ? live.processState === "exited" : (await c.api.get(`/api/archived-sessions/${id}`)).status === 200; };
    const nudges = () => notesOf(c.promptsOf(mgr.sess.id), "[loom:worker-exited]");

    const reported = await c.worker(mgr, { title: "feat(judge): reported then exits" });
    await c.idle(reported.id);
    const rr = await (await reported.mcp()).call("worker_report", { status: "done", summary: "FAST-DONE" });
    c.check("(setup) the worker's done report is accepted", !rr.isError, JSON.stringify(rr.data));
    await exitNow(reported);

    const stopped = await c.worker(mgr, { title: "feat(judge): stopped by its manager" });
    await c.idle(stopped.id);
    const st = await mgr.orch.call("worker_stop", { workerSessionId: stopped.id });
    c.check("(setup) the manager stops the worker", !st.isError, JSON.stringify(st.data));
    await waitFor(async () => (await goneOrExited(stopped.id)), { what: "stopped worker not live" });

    const lost = await c.worker(mgr, { title: "feat(judge): dies without a report" });
    await c.idle(lost.id);
    await exitNow(lost);
    const ev = await waitFor(async () => { const e = await exitedEvents(lost.id); return e.length ? e : null; }, { what: "the exited-without-report event" });
    c.eq("exactly one event is recorded for the worker's task and branch, found under the manager's project", [ev.length, ev[0].taskId, ev[0].detail?.branch], [1, lost.task.id, lost.branch]);
    const underManager = ((await mgr.orch.call("events_search", { sessionId: mgr.sess.id, kind: ["worker_exited_without_report"], limit: 20 })).data.events ?? []).map((e) => e.id);
    c.eq("the event is found when the search names the manager's own session, so it is filed under that manager", underManager.includes(ev[0].id), true);
    const nudge = await waitFor(() => nudges().find((p) => p.includes(lost.id)), { what: "the worker-exited nudge" });
    await afterQueued(c, mgr.sess.id);
    c.eq("the nudge says EXITED and points at the transcript and the merge review", [/EXITED/.test(nudge), nudge.includes(`worker_transcript ${lost.id}`), /worker_merge/.test(nudge), /worker-idle/.test(nudge)], [true, true, true, false]);
    c.check("the nudge frames merging an empty branch as a hazard: it closes the card with full credit EITHER WAY, so the manager must establish WHY the branch is empty first", nudge.includes("full credit and no visible error EITHER WAY") && nudge.includes("confirm WHY it's empty") && nudge.includes("(nothing to do vs. blocked/unable)"), nudge);
    c.check("the nudge does not carry the old bare reassurance that an empty branch closes as a 0-commit done with full credit and no visible error", !nudge.includes("closes as a 0-commit done with full credit and no visible error"), nudge);
    c.eq("the card is left in progress", (await c.api.get(`/api/tasks/${lost.task.id}`)).json.columnKey, "in_progress");
    c.eq("the worker that reported done before exiting recorded no event, and its manager's only nudge is for the lost worker", [(await exitedEvents(reported.id)).length, nudges().length, nudges().every((p) => !p.includes(reported.id) && !p.includes(stopped.id))], [0, 1, true]);
    c.eq("the worker its manager stopped recorded no event", (await exitedEvents(stopped.id)).length, 0);
  }),
];
