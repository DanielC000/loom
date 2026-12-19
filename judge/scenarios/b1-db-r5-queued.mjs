// B1 DB round 5, a report held behind a busy manager (TS test worker-report-durability): it is stored as a durable queued message and reaches the manager after a daemon crash.
import { waitFor } from "../lib/client.mjs";
import { rawArrivalIndex, rawInputOf, sleeping } from "../lib/engine-events.mjs";
import { queueOf } from "../lib/idle.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";

// Windows runs r3, r4 and r7 of the G2 judge were red here: the TS daemon stores a due wake about 4 s after its due time, and the old wait ended 35 s after the sleep began, 4 s past the due time at best.
// The wait now ends a fixed ceiling past the wake's own due time, and the sleep outlasts that ceiling, so a wake stored inside it was held by the busy manager.
const WAKE_DELAY_S = 31;
const STORE_CEILING_MS = 30000;
const SLEEP_MS = WAKE_DELAY_S * 1000 + STORE_CEILING_MS + 10000;
const events = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;

export default [
  own("db-a-stored-message-without-a-route-key-is-redriven-as-a-plain-nudge", "a queued message stored by an older release, with no route key at all, is handed to its recipient exactly once when the daemon boots over it, the recipient being resumed meanwhile, and its stored message is marked delivered", ["GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const msgId = `legacy-${c.uniq("m")}`;
    const text = "[loom:wake] legacy nudge without a route";
    await rebootManager(c, mgr, (db) => {
      db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json) VALUES (?, ?, ?, ?, 'session_message_queued', ?)")
        .run(`legacy-ev-${msgId}`, "2026-01-01T00:00:00.000Z", mgr.sess.id, mgr.sess.id, JSON.stringify({ msgId, text, sender: "system", kind: "warning" }));
    });
    const count = () => c.promptsOf(mgr.sess.id).join("\n").split("legacy nudge without a route").length - 1;
    await waitFor(() => count() >= 1, { what: "the legacy message reaching the resumed manager", timeoutMs: 40000 }).catch(() => null);
    await waitFor(async () => (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === msgId), { what: "the stored message marked delivered", timeoutMs: 20000 }).catch(() => null);
    c.eq("the route-less stored message reaches the recipient exactly once and is marked delivered", [count(), (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === msgId)], [1, true]);
  }, { own: true }),

  own("db-a-wake-that-fires-while-its-session-is-busy-is-stored-and-delivered-at-the-turn-end", "a wake that falls due while its session is mid-turn is stored as an undelivered queued message carrying the wake's text, is not delivered during that turn and is delivered once, with its stored message marked delivered, after the turn ends", ["wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const tasks = c.mcp(mgr.sess, "loom-tasks");
    await tasks.init();
    const wakeSetAt = Date.now();
    const set = await tasks.call("wake_me", { delaySeconds: WAKE_DELAY_S, note: "check the deploy" });
    c.eq("(setup) the manager sets a wake", [set.isError, (await c.api.get(`/api/sessions/${mgr.sess.id}/wakes`)).json.length], [false, 1]);
    c.status("(setup) the manager is told to sleep through the wake", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: `FAKE:SLEEP ${SLEEP_MS}` }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    await waitFor(() => sleeping(c.eventsOfBoot(c.bootOf(mgr.sess.id))), { what: "the manager's engine in its sleeping turn", timeoutMs: 25000 });
    const count = () => c.promptsOf(mgr.sess.id).join("\n").split("check the deploy").length - 1;
    const storedWake = async () => (await events(c, "session_message_queued")).find((e) => e.workerSessionId === mgr.sess.id && typeof e.detail?.text === "string" && e.detail.text.includes("check the deploy"));
    c.check("(setup) the wake is not yet due when the engine shows its sleeping turn, so what is stored afterwards was held by the busy manager", !(await storedWake()), "the wake was already stored before the sleep-start was observed: the host is too slow for the 31 s wake");
    await waitFor(async () => !!(await storedWake()), { what: "the due wake stored as held", timeoutMs: Math.max(1000, wakeSetAt + WAKE_DELAY_S * 1000 + STORE_CEILING_MS - Date.now()) }).catch(() => null);
    const held = await storedWake();
    const timeline = async () => JSON.stringify({ wakesLeft: (await c.api.get(`/api/sessions/${mgr.sess.id}/wakes`)).json.length, sinceWakeSetMs: Date.now() - wakeSetAt, engine: c.eventsOfBoot(c.bootOf(mgr.sess.id)).filter((e) => /^(sleep-start|sleep-end)$/.test(e.ev)).map((e) => [e.ev, e.t - wakeSetAt]), daemon: (await events(c, "session_message_queued,session_message_delivered")).filter((e) => e.workerSessionId === mgr.sess.id).map((e) => [e.kind, Date.parse(e.ts) - wakeSetAt]) });
    c.check("the wake that fell due mid-turn is stored as a queued message", !!held, held ? "" : await timeline());
    const asleep = c.eventsOfBoot(c.bootOf(mgr.sess.id));
    c.eq("it is still undelivered while the manager's sleep-start has no sleep-end", [sleeping(asleep), (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === held?.detail?.msgId)], [true, false]);
    await waitFor(() => count() >= 1, { what: "the wake text reaching the manager", timeoutMs: 45000 }).catch(() => null);
    await waitFor(async () => (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === held?.detail?.msgId), { what: "the stored message marked delivered", timeoutMs: 15000 }).catch(() => null);
    c.eq("after the turn the wake text is delivered once and its stored message is marked delivered", [count(), (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === held?.detail?.msgId)], [1, true]);
    const log = c.eventsOfBoot(c.bootOf(mgr.sess.id));
    c.check("the wake's first bytes reach the manager's terminal only after its sleeping turn has ended, none having been written into the turn", log.findIndex((e) => e.ev === "sleep-end") >= 0 && rawArrivalIndex(log, "check the deploy") > log.findIndex((e) => e.ev === "sleep-end"), JSON.stringify(log.map((e) => e.ev)));
  }, { own: true, env: { LOOM_WAKE_INTERVAL_MS: "1000" } }),

  S("db-a-blank-handoff-refuses-a-recycle-before-anything-is-torn-down", "a worker recycle with a blank or whitespace-only handoff summary and a manager recycle with a blank or whitespace-only continuation prompt are refused with the reason, leave the predecessor live with no successor and file no recycle_begin event", ["worker_recycle", "recycle_me", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): blank handoff" });
    await c.idle(w.id);
    const wr = [];
    for (const blank of ["", "   ", "\n\t "]) wr.push(await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: blank }));
    c.eq("a blank handoff summary is refused every time with its own reason", wr.map((r) => r.data?.error), ["handoffSummary (or continuationPrompt) is required", "handoffSummary must not be blank", "handoffSummary must not be blank"]);
    const mr = [];
    const sessions = async () => (await c.api.get("/api/sessions")).json;
    for (const blank of ["", "   "]) mr.push(await mgr.orch.call("recycle_me", { continuationPrompt: blank }));
    c.eq("a blank continuation prompt is refused every time with its own reason", mr.map((r) => r.data?.error), ["continuationPrompt (or handoffSummary) is required", "continuationPrompt must not be blank"]);
    const all = await sessions();
    c.eq("the worker and the manager are still live and neither has a successor", [all.find((s) => s.id === w.id)?.processState, all.find((s) => s.id === mgr.sess.id)?.processState, all.some((s) => s.recycledFrom === w.id || s.recycledFrom === mgr.sess.id)], ["live", "live", false]);
    c.eq("no recycle_begin event was filed for the refused calls", (await events(c, "recycle_begin")).filter((e) => e.workerSessionId === w.id || e.managerSessionId === mgr.sess.id).length, 0);
  }),

  own("db-a-report-held-for-a-recycled-manager-follows-it-to-its-successor", "a worker's done report held behind a busy manager that then recycles itself is re-stored as a queued message naming the successor with the worker still the sender, the old stored message is marked delivered as superseded, and the successor receives the report exactly once while the predecessor never does after its recycle", ["worker_report", "recycle_me", "GET /api/orchestration/events", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): carry on recycle" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 8000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const ask = await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: 'FAKE:MCP loom-orchestration recycle_me {"continuationPrompt":"successor: carry on"}' });
    c.eq("(setup) the recycle request queues behind the sleep", [ask.status, ask.json?.delivered], [200, false]);
    const rep = await wmcp.call("worker_report", { status: "done", summary: "CARRY ME", noChanges: true });
    c.eq("the report is answered queued", rep.data?.deliveryStatus, "queued");
    const old = (await events(c, "session_message_queued")).find((e) => typeof e.detail?.text === "string" && e.detail.text.includes("CARRY ME"));
    c.eq("(setup) the held report is stored for the predecessor", old?.workerSessionId, mgr.sess.id);
    const held = await queueOf(c, mgr.sess.id);
    const heldAsk = held.filter((e) => e.text.includes("recycle_me"));
    const heldReport = held.filter((e) => e.text.includes("CARRY ME"));
    c.eq("(L135) the sleeping manager's live queue holds the composer line once as human and the report once as system and agent, with the stored text", [heldAsk.length, heldAsk[0]?.source, heldReport.length, heldReport[0]?.source, heldReport[0]?.kind, heldReport[0]?.text], [1, "human", 1, "system", "agent", old?.detail?.text]);

    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id), { what: "the manager's successor", timeoutMs: 60000 });
    await waitFor(() => c.promptsOf(next.id).some((x) => x.includes("CARRY ME")), { what: "the report reaching the successor", timeoutMs: 40000 }).catch(() => null);
    const count = (id) => c.promptsOf(id).join("\n").split("CARRY ME").length - 1;
    const stored = (await events(c, "session_message_queued")).filter((e) => typeof e.detail?.text === "string" && e.detail.text.includes("CARRY ME"));
    const reminted = stored.find((e) => e.workerSessionId === next.id);
    const reportEvent = (await events(c, "worker_report")).find((e) => e.detail?.summary === "CARRY ME");
    c.eq("a stored message names the successor as recipient with the worker as sender and the report event's id", [!!reminted, reminted?.detail?.sender, reminted?.detail?.kind, reminted?.detail?.reportEventId === reportEvent?.id && !!reportEvent], [true, w.id, "agent", true]);
    c.eq("the successor received the report exactly once and the predecessor never did", [count(next.id), count(mgr.sess.id)], [1, 0]);
    const delivered = (await events(c, "session_message_delivered")).filter((e) => e.detail?.msgId === old.detail.msgId);
    c.eq("the old stored message is marked delivered as superseded", [delivered.length, delivered[0]?.detail?.reason], [1, "superseded"]);
  }, { own: true }),

  own("db-a-report-held-for-a-stopped-manager-is-redriven-once-when-it-is-resumed", "a worker's done report held behind a busy manager stays undelivered while that manager is stopped, and when the manager is resumed with no daemon restart in between it is handed over exactly once and the stored message is marked delivered", ["worker_report", "POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): redrive on resume" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 40000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const rep = await wmcp.call("worker_report", { status: "done", summary: "LATER DISPATCH", noChanges: true });
    c.eq("the report to the busy manager is answered queued", rep.data?.deliveryStatus, "queued");
    const queued = (await events(c, "session_message_queued")).find((e) => typeof e.detail?.text === "string" && e.detail.text.includes("LATER DISPATCH"));
    c.check("(setup) the held report is stored", !!queued);

    const stoppedBoot = c.bootOf(mgr.sess.id);
    c.status("the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: "the manager no longer live" });
    const delivered = async () => (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === queued.detail.msgId);
    const count = () => c.promptsOf(mgr.sess.id).join("\n").split("LATER DISPATCH").length - 1;
    const heldRaw = rawInputOf(c.eventsOfBoot(stoppedBoot));
    c.eq("while the manager is stopped the report is neither written into its terminal (its sleep command, read in the same log, is the control) nor marked delivered", [heldRaw.includes("LATER DISPATCH"), heldRaw.includes("FAKE:SLEEP 40000"), await delivered()], [false, true, false]);

    const before = c.bootCount(mgr.sess.id);
    c.status("the manager is resumed", await c.api.post(`/api/sessions/${mgr.sess.id}/resume`, {}), 200);
    await c.bootAfter(mgr.sess.id, before, { timeoutMs: 40000 });
    await waitFor(() => count() >= 1, { what: "the report reaching the resumed manager", timeoutMs: 25000 }).catch(() => null);
    await waitFor(delivered, { what: "the stored message marked delivered", timeoutMs: 20000 }).catch(() => null);
    c.eq("after the resume the report was handed over exactly once and is marked delivered", [count(), await delivered()], [1, true]);
  }, { own: true }),

  own("db-a-report-held-behind-a-busy-manager-is-stored-and-redriven-after-a-crash", "a worker's done report to a manager that is mid-turn is answered queued and stored as a durable agent-kind queued message from the worker carrying the id of its worker_report event, and after the daemon is killed and restarted the manager receives that report once, and the queued message is marked delivered", ["worker_report", "GET /api/orchestration/events", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): durable report" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 25000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });

    const rep = await wmcp.call("worker_report", { status: "done", summary: "DID THE THING", noChanges: true });
    c.eq("the report to the busy manager is answered queued", rep.data?.deliveryStatus, "queued");
    const reportEvent = (await events(c, "worker_report")).find((e) => e.detail?.summary === "DID THE THING");
    c.check("(setup) a worker_report event was filed for it", !!reportEvent, JSON.stringify(rep.data));
    const queued = (await events(c, "session_message_queued")).find((e) => typeof e.detail?.text === "string" && e.detail.text.includes("DID THE THING"));
    c.check("the held report is a stored queued message", !!queued);
    c.eq("it is agent-kind, from the reporting worker, and carries the report event's id", [queued?.detail?.kind, queued?.detail?.sender, queued?.detail?.reportEventId, queued?.workerSessionId], ["agent", w.id, reportEvent?.id, mgr.sess.id]);
    c.eq("it is not marked delivered yet", (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === queued?.detail?.msgId), false);
    const live = (await queueOf(c, mgr.sess.id)).filter((e) => e.text.includes("DID THE THING"));
    c.eq("(L92) the sleeping manager's live queue holds the report once as a system and agent entry with the stored text", [live.length, live[0]?.source, live[0]?.kind, live[0]?.text], [1, "system", "agent", queued?.detail?.text]);

    const before = c.bootCount(mgr.sess.id);
    await c.daemon.crashAndRestart();
    await c.bootAfter(mgr.sess.id, before, { timeoutMs: 60000 });
    await waitFor(() => c.promptsOf(mgr.sess.id).some((x) => x.includes("DID THE THING")), { what: "the report reaching the resumed manager", timeoutMs: 25000 }).catch(() => null);
    const occurrences = c.promptsOf(mgr.sess.id).join("\n").split("DID THE THING").length - 1;
    c.eq("after the crash the manager receives the report exactly once", occurrences, 1);
    await waitFor(async () => (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === queued.detail.msgId), { what: "the queued message marked delivered", timeoutMs: 20000 }).catch(() => null);
    c.eq("and the queued message is marked delivered", (await events(c, "session_message_delivered")).some((e) => e.detail?.msgId === queued.detail.msgId), true);
  }, { own: true }),
];
