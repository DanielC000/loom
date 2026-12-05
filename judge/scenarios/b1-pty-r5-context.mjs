// B1 pty round 5: the manager context watcher (TS test context-watcher). The judge writes the measurement itself, an assistant line with `usage` appended to the
// engine transcript the daemon reads at every Stop (lib/usage.mjs), and its own daemon ticks the watcher every 5 seconds (LOOM_CONTEXT_WATCH_INTERVAL_MS, the floor).
// A negative is anchored to an event: a witness manager measured after every other session is nudged by a later tick, and that tick judged all of them.
import { waitFor } from "../lib/client.mjs";
import { bootsOfSession, eventsOfBoot } from "../lib/engine-events.mjs";
import { afterQueued, notesOf, occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { sleepBusy } from "../lib/busy-turn.mjs";
import { setContext } from "../lib/usage.mjs";

const NUDGE = "[loom:context]";
const OPUS = "claude-opus-4-8";
const SMALL = "claude-judge-small";
const WIND_DOWN = "Wind down NOW: run /loom-session-end to log progress to the vault, then call recycle_me with a self-contained continuation prompt for your successor (current goal, what's done, your in-flight workers + their tasks/status, next steps, key decisions). Your successor boots with this agent's warm-up + your continuation and inherits your workers — finish merges/reviews you can close quickly first.";
const nudgeText = (pct, kw) => `${NUDGE} Your context is ~${pct}% of your ${kw}k window — hand off before it fills. ${WIND_DOWN}`;
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), NUDGE).map((n) => n.trim());

const managerIn = async (c, config, { model, inputTokens }) => {
  const p = await c.project(c.uniq("ctx"));
  if (config) c.status("(setup) the project's own context ratio is set", await c.api.patch(`/api/projects/${p.id}/config`, { orchestration: config }), 200);
  const mgr = await c.manager(p);
  await c.idle(mgr.sess.id);
  const row = await setContext(c, mgr.sess.id, { inputTokens, model });
  c.eq(`(setup) the daemon measured ${inputTokens} tokens on ${model}`, [row.ctxInputTokens, row.model, row.role], [inputTokens, model, "manager"]);
  return mgr.sess.id;
};

const EMERGENCY_TAG = "[loom:context-emergency:redirect]";
const INTERRUPT_TAG = "[loom:worker-context-interrupt:redirect]";
const hasTag = (turn, tag) => turn.includes(tag);
const withTag = (turn, tag) => { const at = turn.indexOf(tag); return at < 0 ? "" : turn.slice(at); };
const HIGH = "[loom:worker-context-high]";
const INTERRUPTED = "[loom:worker-context-interrupt]";
const OPTS = { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } };
// The sleep outlasts the daemon's 20 s give-up hold after the emergency text's unconfirmed Enters: the held text is redelivered into a composer the daemon believes dirty and clears first. The clear's backspaces prefix the NEXT queued write (the first report, then the second) and erase a composer the fake already holds empty. The clear lands about 10 s after an Esc that falls 5-10 s into the sleep, so a 20 s sleep did not reach it in the runs measured (timing-banded, not a bound).
const SLEEP = "FAKE:SLEEP 60000";
const ERASE_BYTES = /[\x08\x7f]/g;
const eventsOf = async (c, kind, workerId) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json.filter((e) => e.workerSessionId === workerId);
const highText = (w, pct) => `${HIGH} worker ${w.id} (task ${w.task.id.slice(0, 8)}) is at ~${pct}% of its 1000k window — approaching exhaustion (auto-compact is OFF). Consider worker_recycle before it runs out, or nudge it to commit and report now.`;
const interruptedText = (w, pct) => `${INTERRUPTED} worker ${w.id} (task ${w.task.id.slice(0, 8)}) is at ~${pct}% context — Loom told it to commit and report. Recycle it once it reports.`;
const readyWorker = async (c, mgr, title, inputTokens) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  await setContext(c, w.id, { inputTokens, model: OPUS });
  return w;
};

export default [
  S("pty-worker-context-over-the-warn-floor-tells-its-manager-once-per-worker-session-and-a-recycled-successor-draws-its-own", "a worker measured at 65% of its 1M window with the warn floor at its default 60% files one worker_context_high event with the percent and its manager is told the worker, its card prefix, the percent, that auto-compact is off and to recycle or nudge, while a worker at 50%, a worker of a project that set the warn ratio to 0 and a worker that stays over the floor through later ticks are told once at most, and the successor of a recycled worker draws its own notice without a second one for the retired worker", ["worker_recycle", "events_search", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const over = await readyWorker(c, mgr, "feat(judge): worker over the warn floor", 650_000);
    const under = await readyWorker(c, mgr, "feat(judge): worker under the warn floor", 500_000);
    const quiet = await c.manager(await c.project(c.uniq("nowarn")));
    c.status("(setup) the other project turns the worker warning off", await c.api.patch(`/api/projects/${quiet.p.id}/config`, { orchestration: { workerContextWarnRatio: 0 } }), 200);
    await c.idle(quiet.sess.id);
    const off = await readyWorker(c, quiet, "feat(judge): worker of a project that turned the warning off", 650_000);

    const note = await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), HIGH).find((n) => n.includes(over.id)), { what: "the warn notice of the worker over the floor", timeoutMs: 60000 }).catch(() => "");
    c.eq("the manager is told the worker, its card prefix, its percent and window, that auto-compact is off and what to do", note.trim(), highText(over, 65));
    const events = await eventsOf(c, "worker_context_high", over.id);
    c.eq("one worker_context_high event is filed under the worker's manager with its percent and its card", [events.length, events[0]?.managerSessionId, events[0]?.taskId, events[0]?.detail], [1, mgr.sess.id, over.task.id, { pct: 65 }]);

    const witness = await readyWorker(c, mgr, "feat(judge): witness worker measured after the first notice", 660_000);
    const witnessNote = await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), HIGH).find((n) => n.includes(witness.id)), { what: "the warn notice of the witness worker, a later tick that judged the first worker again", timeoutMs: 60000 }).catch(() => "");
    c.eq("(witness) the warn notice of the witness worker arrived, so the tick that judged the first worker again has run", witnessNote.includes(witness.id), true);
    c.status("(setup) the worker is recycled", await mgr.orch.call("worker_recycle", { workerSessionId: over.id, handoffSummary: "carry on from here" }).then((r) => ({ status: r.isError ? 500 : 200 })), 200);
    const successor = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === over.id), { what: "the recycled worker's successor row" });
    await waitFor(() => c.bootOf(successor.id), { what: "the successor's engine boot" });
    await c.idle(successor.id);
    await setContext(c, successor.id, { inputTokens: 700_000, model: OPUS });
    const successorNote = await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), HIGH).find((n) => n.includes(successor.id)), { what: "the warn notice of the successor", timeoutMs: 60000 }).catch(() => "");
    c.eq("the successor's own notice names the successor at its own 70%", successorNote.trim(), highText({ id: successor.id, task: over.task }, 70));
    await afterQueued(c, mgr.sess.id);
    await afterQueued(c, quiet.sess.id);
    const named = (id) => notesOf(c.promptsOf(mgr.sess.id), HIGH).filter((n) => n.includes(id)).length;
    c.eq("after later ticks the retired worker is still told once, its successor once, the worker at 50% none", [named(over.id), named(successor.id), named(under.id)], [1, 1, 0]);
    c.eq("the worker under the floor has no event and the worker of the project with the warning off has no event and no notice", [(await eventsOf(c, "worker_context_high", under.id)).length, (await eventsOf(c, "worker_context_high", off.id)).length, notesOf(c.promptsOf(quiet.sess.id), HIGH).length], [0, 0, 0]);
  }, OPTS),

  S("pty-worker-context-over-the-interrupt-floor-interrupts-a-busy-worker-once-with-a-reading-from-its-own-turn-and-tells-its-manager", "a busy worker measured during its turn at 88% of its 1M window with the interrupt floor at its default 85% is interrupted once, one worker_context_interrupt event with the percent is filed, the worker is handed the commit-and-report text as a head-of-queue redirect, and its manager is told, while a worker measured at 88% that is idle gets no event until it goes busy with a fresh reading", ["events_search", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const idleOver = await readyWorker(c, mgr, "feat(judge): idle worker over the interrupt floor", 880_000);
    const busy = await c.worker(mgr, { title: "feat(judge): busy worker over the interrupt floor" });
    await c.idle(busy.id);
    await sleepBusy(c, busy, 40000);
    await setContext(c, busy.id, { inputTokens: 880_000, model: OPUS, midTurn: true });

    const fired = await waitFor(async () => (await eventsOf(c, "worker_context_interrupt", busy.id))[0], { what: "the interrupt event of the busy worker", timeoutMs: 60000 }).catch(() => ({ detail: {} }));
    c.eq("one worker_context_interrupt event is filed under the manager with the percent, the task and an honest delivery shape", [fired.managerSessionId, fired.taskId, fired.detail.pct, typeof fired.detail.interrupting], [mgr.sess.id, busy.task.id, 88, "boolean"]);
    const frame = await waitFor(() => c.promptsOf(busy.id).find((p) => hasTag(p, INTERRUPT_TAG)), { what: "the interrupt text reaching the worker once its turn ends", timeoutMs: 60000 }).catch(() => "");
    c.eq("the worker is handed the commit-and-report text under the interrupt tag, on its own line after the tag, before the late-delivery stamp the daemon appends", withTag(frame, INTERRUPT_TAG).split("[loom:mint-time]")[0].trim(), "[loom:worker-context-interrupt:redirect]\nYour context is at ~88%, near exhaustion (auto-compact is OFF). This interrupt may have landed mid-edit or mid-tool-call: first finish or safely abandon the current edit (reconcile your working tree if you were mid-edit; do not start anything new). Then commit your work as a NEW commit (never amend), worker_report status progress with where you are, then STOP and wait for your manager.");
    const told = await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), INTERRUPTED).find((n) => n.includes(busy.id)), { what: "the interrupt notice reaching the manager", timeoutMs: 40000 }).catch(() => "");
    c.eq("the manager is told which worker, its card prefix and percent, and to recycle it once it reports", told.trim(), interruptedText(busy, 88));
    c.eq("the idle worker over the same floor has no interrupt event though a later tick judged it", (await eventsOf(c, "worker_context_interrupt", idleOver.id)).length, 0);

    await sleepBusy(c, idleOver, 40000);
    await setContext(c, idleOver.id, { inputTokens: 880_000, model: OPUS, midTurn: true });
    const t0 = Date.now();
    const trace = [];
    const later = await waitFor(async () => { const r = await c.sessionRow(idleOver.id); trace.push([Date.now() - t0, r.busy, r.ctxInputTokens, r.ctxUpdatedAt?.slice(14), r.lastActivity?.slice(14)]); return (await eventsOf(c, "worker_context_interrupt", idleOver.id))[0]; }, { what: "the interrupt event once the idle worker is busy with a reading from its turn", timeoutMs: 60000 }).catch(() => ({ detail: {} }));
    c.eq("once it is busy over the floor with a reading from its own turn the idle worker is interrupted at its 88%", later.detail.pct, 88);
    await c.idle(busy.id);
    await sleepBusy(c, busy, 40000);
    await setContext(c, busy.id, { inputTokens: 890_000, model: OPUS, midTurn: true });
    await setContext(c, mgr.sess.id, { inputTokens: 850_000, model: OPUS });
    const ownNudge = await waitFor(() => nudgesOf(c, mgr.sess.id)[0], { what: "the manager's own context nudge, a tick after the worker's second reading", timeoutMs: 60000 }).catch(() => undefined);
    c.eq("(witness) the manager's own context nudge arrived, so a tick after the worker's second reading has run", ownNudge !== undefined, true);
    await afterQueued(c, mgr.sess.id);
    c.eq("each worker was interrupted once and its manager told once, though the first worker stayed over the floor through a second measured turn", [busy, idleOver].map((w) => [notesOf(c.promptsOf(mgr.sess.id), INTERRUPTED).filter((n) => n.includes(w.id)).length]), [[1], [1]]);
    c.eq("one worker_context_interrupt event exists for each worker, counting every event after the later tick", await Promise.all([busy, idleOver].map(async (w) => (await eventsOf(c, "worker_context_interrupt", w.id)).length)), [1, 1]);
    const counts = await Promise.all([busy, idleOver].map(async (w) => (await eventsOf(c, "worker_context_interrupt", w.id)).length));
    if (counts.join() !== "1,1") {
      const rows = await Promise.all([["busy", busy], ["idleOver", idleOver]].map(async ([name, w]) => { const r = await c.sessionRow(w.id); return { name, busy: r.busy, ctxInputTokens: r.ctxInputTokens, ctxUpdatedAt: r.ctxUpdatedAt, lastActivity: r.lastActivity, rateLimitedUntil: r.rateLimitedUntil, events: (await c.api.get("/api/orchestration/events")).json.filter((e) => e.workerSessionId === w.id).map((e) => e.kind) }; }));
      c.check("(dump) the state of both workers when an interrupt count is not one each", false, JSON.stringify({ rows, laterTraceMs_busy_tokens_ctxUpdatedAt_lastActivity: trace.filter((_, i) => i % 4 === 0 || i === trace.length - 1) }));
    }
  }, OPTS),

  S("pty-manager-over-the-emergency-floor-is-interrupted-once-and-its-emergency-text-drains-ahead-of-the-reports-already-queued", "a busy manager measured during its turn at 92% of its 1M window is interrupted once at the emergency floor (one context_emergency_interrupt event with the percent), and the emergency text is delivered first, as its own turn, ahead of the done reports of two workers that were queued before it, which then arrive one turn each in the order they were queued", ["worker_report", "events_search", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const a = await c.worker(mgr, { title: "feat(judge): first worker to report" });
    const b = await c.worker(mgr, { title: "feat(judge): second worker to report" });
    await c.idle(a.id);
    await c.idle(b.id);
    await c.idle(mgr.sess.id);
    const logFrom = c.fakeEvents().length;
    c.status("(setup) the manager is told to sleep",await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: SLEEP }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const from = c.promptsOf(mgr.sess.id).length;
    for (const [w, summary] of [[a, "REPORT-FIRST-JUDGE"], [b, "REPORT-SECOND-JUDGE"]]) {
      const rep = await (await w.mcp()).call("worker_report", { status: "done", summary, noChanges: true });
      c.eq(`(setup) ${summary} is held for the busy manager`, rep.data?.deliveryStatus, "queued");
    }
    await setContext(c, mgr.sess.id, { inputTokens: 920_000, model: OPUS, midTurn: true });
    const emergency = await waitFor(async () => (await c.api.get("/api/orchestration/events?kinds=context_emergency_interrupt")).json.find((e) => e.managerSessionId === mgr.sess.id), { what: "the emergency interrupt event", timeoutMs: 60000 }).catch(() => ({ detail: {} }));
    c.eq("one context_emergency_interrupt event names the manager's 92% and an honest delivery shape", [emergency.detail.pct, emergency.detail.interrupting], [92, true]);
    await waitFor(() => c.promptsOf(mgr.sess.id).slice(from).some((p) => p.includes("REPORT-SECOND-JUDGE")), { what: "both reports delivered once the sleep ends", timeoutMs: 60000 }).catch(() => null);
    await afterQueued(c, mgr.sess.id);
    const all = c.promptsOf(mgr.sess.id);
    const turns = all.slice(all.findLastIndex((p) => p === SLEEP) + 1);
    const at = (s) => turns.findIndex((p) => p.includes(s));
    const reports = turns.slice(1).join("\n");
    c.check("the emergency text is the first turn after the sleep and both reports, the first worker's before the second's, arrive only after it", at(EMERGENCY_TAG) === 0 && at("REPORT-FIRST-JUDGE") > 0 && at("REPORT-SECOND-JUDGE") > 0 && reports.indexOf("REPORT-FIRST-JUDGE") < reports.indexOf("REPORT-SECOND-JUDGE"), JSON.stringify([at("[loom:context-emergency:redirect]"), at("REPORT-FIRST-JUDGE"), at("REPORT-SECOND-JUDGE")]));
    c.eq("the emergency text is delivered once", occurrencesOf(turns, EMERGENCY_TAG), 1);
    const log = c.fakeEvents();
    const erased = eventsOfBoot(log, bootsOfSession(log, mgr.sess.id).pop()).filter((e) => e.ev === "stdin-raw" && log.indexOf(e) >= logFrom).reduce((n, e) => n + (e.chunk.match(ERASE_BYTES)?.length ?? 0), 0);
    const dirty = turns[0].length;
    // the two clears erase one character per character believed dirty: the emergency text, then it and the first report.
    // Exactly two because the give-up alarm is capped after three give-ups, so the count cannot vary with timing (that makes the 1659 pin timing-safe).
    // m2651 (the fake keeps a backspace) is killed through the expected value: the engine's turn keeps the residue, so the witness differs.
    c.eq("(witness) both composer clears reach the engine, one erase per dirty character", erased, 2 * dirty + turns[1].length);
    c.eq("no turn after the sleep carries a control byte or a possible-duplicate re-delivery (the fake's composer was already empty, so the engine applying the clear's backspaces leaves no residue)", turns.flatMap((p) => [/[\x00-\x08\x0e-\x1f\x7f]/.exec(p), /\[loom:possible-duplicate\]/.exec(p)].filter(Boolean).map((m) => `${JSON.stringify(m[0])} in ${JSON.stringify(p.slice(0, 40))}`)), []);
    c.eq("the emergency turn is the whole emergency text under its tag, before any late-delivery stamp", withTag(turns[0] ?? "", EMERGENCY_TAG).split("[loom:mint-time]")[0].trim(), "[loom:context-emergency:redirect]\nYour context is ~92% of your 1000k window — this is the EMERGENCY floor, not the routine recycle nudge. This interrupt may have landed mid-edit or mid-tool-call: first finish or safely abandon the single step that was in flight (reconcile your working tree if you were mid-edit; do not start anything new), then immediately run /loom-session-end and call recycle_me with a self-contained continuation prompt for your successor (current goal, what's done, your in-flight workers + their tasks/status, next steps, key decisions). Do not resume normal orchestration after this message — hand off now.");
  }, OPTS),

  S("pty-context-watcher-nudges-a-manager-over-its-own-projects-ratio-of-its-models-window-once-and-no-one-else", "a manager whose measured context is over its project's recycle ratio of its model's own window (200k for an unknown model, 1M for an opus) is sent the wind-down nudge naming the rounded percent and the window, exactly once across later ticks, while a manager under the ratio at the same tokens on a 1M model, a manager at a low occupancy, a project that disabled the ratio, a plain session at a high occupancy and a manager under its own project's higher ratio at the same tokens as one over its lower ratio get none", ["POST /api/sessions/:id/input", "PATCH /api/projects/:id/config"], async (c) => {
    const small = await managerIn(c, null, { model: SMALL, inputTokens: 170_000 });
    const big = await managerIn(c, null, { model: OPUS, inputTokens: 170_000 });
    const wide = await managerIn(c, null, { model: `${OPUS}[1m]`, inputTokens: 850_000 });
    const low = await managerIn(c, null, { model: OPUS, inputTokens: 100_000 });
    const disabled = await managerIn(c, { recycleAtContextRatio: 0 }, { model: OPUS, inputTokens: 850_000 });
    const lowRatio = await managerIn(c, { recycleAtContextRatio: 0.5 }, { model: OPUS, inputTokens: 600_000 });
    const highRatio = await managerIn(c, { recycleAtContextRatio: 0.88 }, { model: OPUS, inputTokens: 600_000 });
    const plainProject = await c.project(c.uniq("ctxplain"));
    const plain = (await c.session((await c.agent(plainProject.id, "plain")).id, "plain")).id;
    await setContext(c, plain, { inputTokens: 850_000, model: OPUS });

    const first = await waitFor(() => nudgesOf(c, small)[0], { what: "the nudge of the manager over its ratio of a 200k window", timeoutMs: 60000 }).catch(() => undefined);
    c.eq("a manager at 170k tokens of an unknown model is told its context is ~85% of its 200k window, with the whole wind-down instruction", first, nudgeText(85, 200));
    const wideNudge = await waitFor(() => nudgesOf(c, wide)[0], { what: "the nudge of the 1M manager", timeoutMs: 60000 }).catch(() => undefined);
    c.eq("a manager at 850k tokens of a 1M opus is told ~85% of its 1000k window", wideNudge, nudgeText(85, 1000));
    const lowNudge = await waitFor(() => nudgesOf(c, lowRatio)[0], { what: "the nudge of the manager over its project's lower ratio", timeoutMs: 60000 }).catch(() => undefined);
    c.eq("a manager at 600k of a 1M model in a project whose ratio is 0.5 is told ~60%", lowNudge, nudgeText(60, 1000));

    const witness = await managerIn(c, null, { model: OPUS, inputTokens: 850_000 });
    await waitFor(() => nudgesOf(c, witness)[0], { what: "the nudge of the witness manager, measured after every other session", timeoutMs: 60000 }).catch(() => undefined);
    const all = { small, big, wide, low, disabled, lowRatio, highRatio, plain, witness };
    for (const id of Object.values(all)) await afterQueued(c, id);
    c.eq("each manager over its own ratio was nudged exactly once, across every tick up to the witness's", [small, wide, lowRatio, witness].map((id) => nudgesOf(c, id).length), [1, 1, 1, 1]);
    c.eq("the opus at the same 170k tokens, the low occupancy, the project that disabled the ratio, the manager under its project's higher ratio and the plain session were not nudged", [big, low, disabled, highRatio, plain].map((id) => nudgesOf(c, id).length), [0, 0, 0, 0, 0]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),

  S("pty-context-watcher-global-ratio-override-wins-over-every-projects-own-ratio-in-both-directions", "with the daemon's global recycle ratio forced to 0.7, a manager at 60% in a project whose own ratio is 0.2 is not nudged, and a manager at 75% in a project whose own ratio is 0.88 is nudged", ["POST /api/sessions/:id/input", "PATCH /api/projects/:id/config"], async (c) => {
    const under = await managerIn(c, { recycleAtContextRatio: 0.2 }, { model: OPUS, inputTokens: 600_000 });
    const over = await managerIn(c, { recycleAtContextRatio: 0.88 }, { model: OPUS, inputTokens: 750_000 });
    await waitFor(() => nudgesOf(c, over)[0], { what: "the nudge of the manager over the forced ratio", timeoutMs: 60000 }).catch(() => undefined);
    await afterQueued(c, under);
    c.eq("the manager over the forced ratio but under its own project's higher ratio is told ~75% of its window", nudgesOf(c, over), [nudgeText(75, 1000)]);
    c.eq("the manager under the forced ratio is not nudged although it is over its own project's lower ratio", nudgesOf(c, under).length, 0);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000", LOOM_RECYCLE_CONTEXT_RATIO: "0.7" } }),
];
