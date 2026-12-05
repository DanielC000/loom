// B1 MCP round 8: where a worker's report lands (TS test worker-report-delivery-status).
// The own() daemon runs with LOOM_IDLE_NUDGE_MINUTES=0.04 (idle after 2.4 s) and LOOM_IDLE_WATCH_INTERVAL_MS=5000, so a manager's nudge is waited for as an event.
import { waitFor } from "../lib/client.mjs";
import { rawArrivalIndex } from "../lib/engine-events.mjs";
import { eventsOf } from "../lib/never-started.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S, own } from "../lib/runner.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const ACTIVITY_KINDS = "spawn_worker,message_worker,stop_worker,merge_request,merge_done,merge_rejected,merge_cancelled,merge_landing_started,merge_landing_aborted,recycle_begin,recycle_complete,build_gate,kill_switch,deploy";
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), "[loom:idle]");
const soon = async (fn, what, timeoutMs = 45000) => { try { return await waitFor(fn, { what, timeoutMs }); } catch { return null; } };

export default [
  own("mcp-a-done-report-to-a-live-idle-manager-is-delivered-live-and-wakes-a-manager-that-reported-waiting", "a worker's done report to a live idle manager is answered delivered-live and reaches the manager as a prompt carrying its summary, and a manager that reported waiting while its worker was live is nudged after the report, once that worker is gone and with no other new work of its own recorded since, and the nudge comes after the report prompt", ["worker_report", "idle_report", "POST /api/projects/:id/tasks"], async (c) => {
    const p = await c.project();
    await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): open card of the parked manager", body: "judge body" });
    const mgr = await c.manager(p);
    const id = mgr.sess.id;
    const w = await c.worker(mgr, { title: "feat(judge): a report to a parked manager" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(id);
    c.eq("(setup) the manager reports waiting", (await mgr.orch.call("idle_report", { state: "waiting" })).data.recorded, true);
    const before = nudgesOf(c, id).length;
    const rep = await wmcp.call("worker_report", { status: "done", summary: "REPORT TO THE PARKED MANAGER" });
    c.eq("(1) a done report to a live idle manager is accepted and delivered live", [rep.data?.reported, rep.data?.deliveryStatus], [true, "delivered-live"]);
    c.check("(1) the framed report reached the manager's engine with its summary", !!(await soon(() => c.promptsOf(id).some((x) => x.includes("REPORT TO THE PARKED MANAGER")), "the report prompt", 20000)), JSON.stringify(c.promptsOf(id).map((x) => x.slice(0, 80))));
    c.check("(1) no boolean delivered field is answered beside the status", !("delivered" in (rep.data ?? {})), JSON.stringify(rep.data));
    c.status("(setup) the reporting worker is stopped from outside, so the manager has no live worker left", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the worker no longer live" });
    const all = (await eventsOf(c, `idle_report,${ACTIVITY_KINDS}`)).filter((e) => e.managerSessionId === id);
    const waitingAt = all.find((e) => e.kind === "idle_report")?.ts;
    c.check("(setup) the manager's waiting was recorded", typeof waitingAt === "string", JSON.stringify(all.map((e) => e.kind)));
    c.eq("(control) no event the watcher counts as the manager's own new work followed its waiting, so only the report can have re-armed it", all.filter((e) => e.kind !== "idle_report" && e.ts > waitingAt).map((e) => e.kind), []);
    const nudged = await soon(() => nudgesOf(c, id).length > before, `a nudge of the parked manager past the ${before} it had when the worker reported`);
    c.check("(2) the parked manager is nudged again once the report has been delivered", !!nudged, c.daemon.stdoutTail.slice(-500));
    const prompts = c.promptsOf(id);
    const reportAt = prompts.findIndex((x) => x.includes("REPORT TO THE PARKED MANAGER"));
    const lastNudgeAt = prompts.map((x, i) => (x.includes("[loom:idle]") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    c.check("(2) and that nudge comes after the report prompt", reportAt >= 0 && lastNudgeAt > reportAt, JSON.stringify(prompts.map((x) => x.slice(0, 40))));
  }, { own: true, env: ENV }),

  S("mcp-worker-reads-an-outstanding-unconfirmed-delivery-as-a-growing-number-beside-a-clean-composer-and-null-once-confirmed", "after a message to an idle worker whose engine holds back the confirmation of its prompt, worker_list, worker_status and the worker's own my_context read unconfirmedDeliveryMs as a number that grows between two reads while composerDirtyLen and composerDirtyLenBelieved read 0, and all three read null once the engine confirms the prompt, after reading null before the message", ["worker_message", "worker_list", "worker_status", "my_context"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): an unconfirmed delivery" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    const row = async () => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === w.id);
    c.eq("(1) before any message an idle worker reads unconfirmedDeliveryMs null", (await row())?.unconfirmedDeliveryMs, null);
    const sent = await mgr.orch.call("worker_message", { workerSessionId: w.id, message: "FAKE:HOLD_CONFIRM 9000 hold the confirmation" });
    c.check("(setup) the message is accepted", !sent.isError, JSON.stringify(sent.data));
    const held = await soon(async () => { const r = await row(); return typeof r?.unconfirmedDeliveryMs === "number" ? r : null; }, "an outstanding unconfirmed delivery on the worker's row", 8000);
    c.check("(2) worker_list reads a real elapsed number while the confirmation is held back", Number.isFinite(held?.unconfirmedDeliveryMs) && held.unconfirmedDeliveryMs >= 0, JSON.stringify((await row())?.unconfirmedDeliveryMs));
    c.eq("(2) with the composer still reading clean on both counts", [held?.composerDirtyLen, held?.composerDirtyLenBelieved], [0, 0]);
    c.eq("(2) and the worker still busy, no give-up having resolved the delivery", held?.busy, true);
    const grown = held ? await soon(async () => { const r = await row(); return typeof r?.unconfirmedDeliveryMs === "number" && r.unconfirmedDeliveryMs > held.unconfirmedDeliveryMs ? r : null; }, "the elapsed number growing", 6000) : null;
    c.check("(2) a later read is larger, so it is elapsed time and not a stuck marker", !!grown, JSON.stringify([held?.unconfirmedDeliveryMs, grown?.unconfirmedDeliveryMs]));
    const status = (await mgr.orch.call("worker_status", { workerSessionId: w.id })).data;
    c.check("(3) worker_status reads the same outstanding signal with the composer clean", typeof status.unconfirmedDeliveryMs === "number" && status.composerDirtyLen === 0, JSON.stringify([status.unconfirmedDeliveryMs, status.composerDirtyLen]));
    const own1 = (await wmcp.call("my_context")).data;
    c.check("(3) and the worker's own my_context reads it too", typeof own1.unconfirmedDeliveryMs === "number" && own1.composerDirtyLen === 0, JSON.stringify([own1.unconfirmedDeliveryMs, own1.composerDirtyLen]));

    await soon(async () => (await row())?.unconfirmedDeliveryMs === null, "the confirmation landing", 30000);
    c.eq("(4) once the engine confirms the prompt worker_list reads null", (await row())?.unconfirmedDeliveryMs, null);
    c.eq("(4) and worker_status and the worker's own my_context read null too", [(await mgr.orch.call("worker_status", { workerSessionId: w.id })).data.unconfirmedDeliveryMs, (await wmcp.call("my_context")).data.unconfirmedDeliveryMs], [null, null]);
  }),

  S("mcp-a-done-report-to-an-exited-manager-is-boarded-moves-the-card-to-review-and-files-a-wake-trigger-under-the-manager", "a worker's done report whose manager is stopped is answered boarded, is recorded as one worker_report event, still moves the card to review and files one worker_report_undelivered event under the manager, while the same report to a live manager files none", ["worker_report", "POST /api/sessions/:id/stop", "GET /api/orchestration/events", "GET /api/projects/:id/tasks"], async (c) => {
    const p = await c.project(c.uniq("deliv"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const live = await c.worker(mgr, { title: "feat(judge): report to a live manager" });
    const gone = await c.worker(mgr, { title: "feat(judge): report to a stopped manager" });
    const lmcp = await live.mcp("loom-orchestration");
    const gmcp = await gone.mcp("loom-orchestration");
    await c.idle(live.id);
    await c.idle(gone.id);
    await c.idle(mgr.sess.id);
    const column = async (task) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.find((t) => t.id === task.id)?.columnKey;
    const wake = async () => (await eventsOf(c, "worker_report_undelivered")).filter((e) => e.workerSessionId === mgr.sess.id);

    const first = await lmcp.call("worker_report", { status: "done", summary: "TO THE LIVE MANAGER" });
    c.eq("(setup) the report to the live manager is delivered live", first.data?.deliveryStatus, "delivered-live");
    c.eq("(control) a report that reached a live manager files no wake trigger", (await wake()).length, 0);

    c.status("(setup) the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: "the manager no longer live" });
    const rep = await gmcp.call("worker_report", { status: "done", summary: "TO THE STOPPED MANAGER" });
    c.eq("(3) a report with no live taker is accepted and boarded", [rep.data?.reported, rep.data?.deliveryStatus], [true, "boarded"]);
    c.eq("(3) the card still moved to review", await column(gone.task), "review");
    const reports = (await eventsOf(c, "worker_report")).filter((e) => e.workerSessionId === gone.id);
    c.eq("(3) the durable worker_report event is recorded once with the summary", [reports.length, reports[0]?.detail?.summary], [1, "TO THE STOPPED MANAGER"]);
    const trig = await wake();
    c.eq("(3) one worker_report_undelivered event is filed under the manager", trig.length, 1);
  }),

  own("mcp-a-done-report-to-a-live-busy-manager-is-queued-and-files-no-wake-trigger", "a worker's done report whose manager is live and in the middle of a turn is answered queued, still moves the card to review and files no worker_report_undelivered event, the same report to an exited manager having filed one", ["worker_report", "POST /api/sessions/:id/input", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project(c.uniq("busy"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const w = await c.worker(mgr, { title: "feat(judge): report to a busy manager" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is given a long turn", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 20000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.busy === true, { what: "the manager busy", timeoutMs: 10000 });
    const rep = await wmcp.call("worker_report", { status: "done", summary: "TO THE BUSY MANAGER" });
    c.eq("(1) a report to a live manager mid-turn is accepted and queued", [rep.data?.reported, rep.data?.deliveryStatus], [true, "queued"]);
    c.eq("(1) the card still moved to review", (await c.api.get(`/api/projects/${p.id}/tasks`)).json.find((t) => t.id === w.task.id)?.columnKey, "review");
    c.eq("(1) no worker_report_undelivered event is filed for a manager whose queue will drain", (await eventsOf(c, "worker_report_undelivered")).filter((e) => e.workerSessionId === mgr.sess.id).length, 0);
    await soon(() => c.promptsOf(mgr.sess.id).some((x) => x.includes("TO THE BUSY MANAGER")), "the queued report drained into the manager's next turn", 40000);
    const log = c.eventsOfBoot(c.bootOf(mgr.sess.id));
    const sleptAt = log.findIndex((e) => e.ev === "sleep-end");
    const firstBytesAt = rawArrivalIndex(log, "TO THE BUSY MANAGER");
    c.check("(2) the first bytes of the queued report reach the manager's terminal only after its sleeping turn has ended", sleptAt >= 0 && firstBytesAt > sleptAt, JSON.stringify(log.map((e) => e.ev)));
  }, { own: true }),
];
