// B1 idle-worker round 2, the timed paths (TS tests idle-worker-watcher, worker-report-nudge, and the fired-wake half of worker-idle-wake-parked): the periodic idle-worker watcher, the manager's own idle message about its
// workers, a wake that has fired, and the reminder Loom writes to an unreported worker itself. Windows and WSL share the reference's constants, so the timers that have a seam use it in their own daemons
// (LOOM_IDLE_WATCH_INTERVAL_MS, LOOM_IDLE_NUDGE_MINUTES, LOOM_WAKE_INTERVAL_MS, the project's idleWorkerMinutes) and the one that has none (the two-minute worker reminder) is waited for as an event.
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { assertManagerBusy, calm, drained, holdManager, idleLines, idleWorker, queueOf, report } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const soon = (fn, what, timeoutMs = 25000) => waitFor(fn, { what, timeoutMs });
const REMINDER = "[loom:worker-report-reminder]";
const MANAGER_HOLD_MS = 90000;
const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const MANAGER_ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const renudged = (c, id) => c.daemon.stdoutAll.includes(`[idle-watcher] re-nudged idle-unreported worker ${id}`);
const events = async (c, kind) => ((await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json ?? []);

export default [
  S("idle-watcher-renudges-an-unreported-worker-after-its-idle-window-and-not-one-whose-own-report-is-queued", "with a one-minute idle-worker window, a worker idle and unreported past it draws the did-NOT-report notice from the periodic watcher and not before the window, while a worker whose own progress report sits in the busy manager's queue is evaluated in the same pass and draws none", ["IdleWatcher.tickIdleWorkers", "worker_report", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) a one-minute idle-worker window", await setCfg(c, mgr.p, { idleWorkerMinutes: 1 }), 200);
    const a = await idleWorker(c, mgr, "feat(judge): report queued");
    const b = await idleWorker(c, mgr, "feat(judge): unreported");
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    const idleSince = Date.now();
    await holdManager(c, mgr, 95000);
    c.check("(setup) the progress report is accepted", (await report(a, { status: "progress", summary: "halfway there" })).data?.reported === true);
    c.check("(setup) the report is held in the manager's queue", (await queueOf(c, mgr.sess.id)).some((q) => q.text.includes(`[loom:worker-report] worker ${a.id} `)));
    await soon(() => renudged(c, b.id), `the watcher's pass over ${b.id}`, 110000);
    const waited = Date.now() - idleSince;
    await soon(() => renudged(c, a.id), `the watcher's pass over ${a.id}`, 30000);
    c.check("(window) the unreported worker was not re-nudged before its one-minute window", waited >= 50000, String(waited));
    await assertManagerBusy(c, mgr);
    const text = await drained(c, mgr, from);
    const tb = idleLines(text, b.id);
    c.eq("(a) the unreported worker draws one notice from the watcher", tb.length, 1);
    c.check("(a) it is the did-NOT-report copy", /did NOT call worker_report/.test(tb[0] ?? ""), tb[0]);
    c.eq("(b) the worker whose own report is queued draws none from the same pass", idleLines(text, a.id).length, 0);
    c.check("(b) its report did reach the manager", text.includes(`[loom:worker-report] worker ${a.id} `));
  }, { own: true, env: WATCH_ENV }),

  S("manager-idle-message-says-its-workers-are-idle-and-unreported-only-for-a-stranded-one", "an idle manager whose one live worker is idle and unreported is told its live worker is ALSO idle and unreported and that nobody else watches it, while an idle manager whose one live worker reported progress is not told anything is unreported", ["IdleWatcher.tick", "worker_report"], async (c) => {
    const stranded = await c.manager();
    const parked = await c.manager();
    for (const m of [stranded, parked]) await c.api.post(`/api/projects/${m.p.id}/tasks`, { title: "feat(judge): open card", body: "judge body" });
    const froms = new Map();
    for (const m of [stranded, parked]) { await holdManager(c, m, MANAGER_HOLD_MS); froms.set(m.sess.id, c.promptsOf(m.sess.id).length); }
    const nudgesOf = (id) => notesOf(c.promptsOf(id).slice(froms.get(id)), "[loom:idle]");
    await idleWorker(c, stranded, "feat(judge): stranded worker");
    const pw = await idleWorker(c, parked, "feat(judge): parked worker");
    c.check("(setup) the progress report is accepted", (await report(pw, { status: "progress", summary: "approach X, will proceed unless redirected" })).data?.reported === true);
    for (const m of [stranded, parked]) await assertManagerBusy(c, m);
    await soon(() => nudgesOf(stranded.sess.id).length >= 1 && nudgesOf(parked.sess.id).length >= 1, "an idle message for each manager once its sleep ended", MANAGER_HOLD_MS + 60000);
    const s = nudgesOf(stranded.sess.id)[0] ?? "";
    const p = nudgesOf(parked.sess.id)[0] ?? "";
    c.check("(a) the manager with a stranded worker is told its 1 live worker is ALSO idle and unreported and that nobody else watches it", /your 1 live worker\(s\) are ALSO idle and unreported — nobody else watches this/.test(s) && !/no live workers/.test(s), s);
    c.check("(b) the manager whose worker reported is not told it is unreported, nor that it has no live workers, and is asked why it is idle", !/unreported|no live workers/.test(p) && /Why are you idle\?/.test(p), p);
  }, { own: true, env: MANAGER_ENV }),

  S("wake-that-has-fired-no-longer-parks-its-worker-as-wake-parked", "a worker that reported progress and one that never reported, each holding a wake, get the wake's note once when it fires and find the wake gone from their lists, and their next idle edges draw the parked-awaiting-your-reply notice for the reported one and the did-NOT-report notice for the unreported one, neither saying own scheduled wake, delivered to a manager that was busy at those edges", ["wake_me", "wake_list", "worker_report"], async (c) => {
    const mgr = await c.manager();
    const r = await idleWorker(c, mgr, "feat(judge): fired wake reported");
    const u = await idleWorker(c, mgr, "feat(judge): fired wake unreported");
    c.check("(setup) the progress report is accepted", (await report(r, { status: "progress", summary: "kicked off a long build, waiting on it" })).data?.reported === true);
    const held = new Map();
    for (const w of [r, u]) {
      const t = await w.mcp("loom-tasks");
      const note = c.uniq("WAKENOTE").toUpperCase();
      const set = await t.call("wake_me", { delaySeconds: 31, note });
      c.check("(setup) the wake is scheduled", !set.isError, JSON.stringify(set.data));
      held.set(w.id, { t, note });
    }
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 60000);
    for (const w of [r, u]) await soon(async () => c.promptsOf(w.id).some((p) => p.includes(held.get(w.id).note)) && (await c.sessionRow(w.id)).busy === false, `worker ${w.id} took the wake note and ended its turn`, 60000);
    await assertManagerBusy(c, mgr);
    const text = await drained(c, mgr, from);
    for (const [label, w] of [["reported", r], ["unreported", u]]) {
      const { t, note } = held.get(w.id);
      c.eq(`(${label}) the wake note reached the worker once`, c.promptsOf(w.id).filter((p) => p.includes(note)).length, 1);
      c.eq(`(${label}) the wake is no longer in the worker's list`, ((await t.call("wake_list")).data?.wakes ?? []).length, 0);
      c.eq(`(${label}) a wake_fired event was recorded once`, (await events(c, "wake_fired")).filter((e) => e.managerSessionId === w.id).length, 1);
    }
    const tr = idleLines(text, r.id);
    c.eq("(reported) one notice for the worker's edge after the wake", tr.length, 1);
    c.check("(reported) it is the parked-awaiting-your-reply copy and not the own-scheduled-wake one", /it IS parked awaiting your reply/.test(tr[0] ?? "") && !/OWN scheduled wake/.test(tr[0] ?? ""), tr[0]);
    const tu = idleLines(text, u.id);
    c.eq("(unreported) one notice for the worker's edge after the wake", tu.length, 1);
    c.check("(unreported) it is the did-NOT-report copy, as for any unreported worker", /did NOT call worker_report/.test(tu[0] ?? "") && !/OWN scheduled wake/.test(tu[0] ?? ""), tu[0]);
  },{ own: true, env: { LOOM_WAKE_INTERVAL_MS: "1000" } }),

  S("worker-report-repeated-byte-for-byte-after-a-crash-recovery-resume-is-dropped-but-not-one-that-changes-its-flag", "after its worker crashed and the watchdog resumed it, an identical re-report is acknowledged and dropped without a second notice to the manager, while the same report re-sent with only the background flag added is accepted and delivered, and an identical re-report with no resume between is delivered too", ["worker_report", "CrashRecoveryWatcher"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): echo");
    const args = { status: "progress", summary: "approach X, will proceed unless redirected" };
    const noticesOf = () => notesOf(c.promptsOf(mgr.sess.id), `[loom:worker-report] worker ${w.id} `).length;
    const send = async (a) => { const r = (await report(w, a)).data; await calm(c, mgr.sess.id); return r; };
    const first = await send(args);
    c.check("(setup) the first report is accepted and delivered", first?.reported === true && first.deliveryStatus !== "dropped", JSON.stringify(first));
    const second = await send(args);
    c.check("(control) the same report again with no resume between is delivered, not dropped", second?.reported === true && second.deliveryStatus !== "dropped", JSON.stringify(second));
    const before = noticesOf();
    const boots = c.bootCount(w.id);
    c.status("(setup) the worker's engine exits", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await soon(async () => (await events(c, "session_resume_attempt")).some((e) => e.workerSessionId === w.id || e.managerSessionId === w.id), `the watchdog's resume of ${w.id}`, 90000);
    await soon(async () => c.bootCount(w.id) > boots && (await c.sessionRow(w.id))?.processState === "live" && (await c.sessionRow(w.id))?.busy === false, `worker ${w.id} resumed and idle`, 60000);
    await calm(c, mgr.sess.id);
    const echoed = await send(args);
    c.eq("(a) the identical re-report after the resume is acknowledged and dropped", [echoed?.reported, echoed?.deliveryStatus], [true, "dropped"]);
    c.eq("(a) it sent the manager no second notice", noticesOf(), before);
    const flagged = await send({ ...args, awaiting: "background" });
    c.check("(b) the same report with only the background flag added is accepted and delivered", flagged?.reported === true && flagged.deliveryStatus !== "dropped", JSON.stringify(flagged));
    c.eq("(b) the manager got its notice", noticesOf(), before + 1);
    c.eq("(b) three report events are on record for the worker: the first, the control repeat and the flagged one, and not the dropped echo", (await events(c, "worker_report")).filter((e) => e.workerSessionId === w.id).length, 3);
  }, { own: true, env: { LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS: "5000" } }),

  S("worker-turn-end-without-a-report-draws-a-reminder-written-to-the-worker-after-two-minutes-and-not-for-a-reported-parked-or-taskless-worker", "a worker whose turn ended on an in-progress card with no report is told by Loom itself, once and not through its manager, two minutes later to call worker_report, while a worker that reported done, one parked after a progress report and a taskless one are told nothing", ["worker_report", "worker_spawn", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
    const agent = await c.agent(mgr.p.id, c.uniq("w"));
    const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, kickoffPrompt: "judge kickoff" });
    if (spawn.isError || !spawn.data?.workerSessionId) throw new Error(`taskless worker_spawn failed: ${JSON.stringify(spawn.data)}`);
    const t = { id: spawn.data.workerSessionId };
    await c.idle(t.id);
    const r = await idleWorker(c, mgr, "feat(judge): reported done");
    const p = await idleWorker(c, mgr, "feat(judge): parked after progress");
    c.check("(setup) the done report is accepted", (await report(r, { status: "done", summary: "s" })).data?.reported === true);
    c.check("(setup) the progress report is accepted", (await report(p, { status: "progress", summary: "approach X, will proceed unless redirected" })).data?.reported === true);
    await calm(c, mgr.sess.id);
    const n = c.promptsOf(p.id).length;
    c.status("(setup) the parked worker is given a turn that ends with no new report", await c.api.post(`/api/sessions/${p.id}/input`, { text: "go on" }), 200);
    await soon(async () => c.promptsOf(p.id).length > n && (await c.sessionRow(p.id)).busy === false, `worker ${p.id} turn ended`, 30000);
    const u = await idleWorker(c, mgr, "feat(judge): unreported");
    await soon(() => notesOf(c.promptsOf(u.id), REMINDER).length >= 1, `worker ${u.id} given Loom's reminder`, 200000);
    for (const w of [t, r, p]) await afterQueued(c, w.id);
    const mine = notesOf(c.promptsOf(u.id), REMINDER);
    c.eq("the unreported worker was told once", mine.length, 1);
    c.check("it says the turn ended with the task in progress and no report, and asks for worker_report done or blocked", /Your turn ended while your task is still in progress and you have not called worker_report/.test(mine[0] ?? "") && /status done/.test(mine[0] ?? "") && /blocked/.test(mine[0] ?? ""), mine[0]);
    for (const [label, w] of [["taskless", t], ["reported done", r], ["parked after a progress report", p]]) c.eq(`(control) the ${label} worker was told nothing`, notesOf(c.promptsOf(w.id), REMINDER).length, 0);
    c.eq("none of the reminders went through the manager", notesOf(c.promptsOf(mgr.sess.id), REMINDER).length, 0);
  }),
];
