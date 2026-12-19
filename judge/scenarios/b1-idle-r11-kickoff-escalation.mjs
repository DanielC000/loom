// B1 idle round 11: the one-shot escalation of a parked large kickoff (TS test kickoff-confirm-pending-escalation-e2e, card 8882e2ca).
// The TS test drives a stub pty under a mocked clock. Here two real workers get a 12000-character kickoff whose confirmation the fake engine holds back (FAKE:HOLD_CONFIRM, its transcript record late: FAKE:LATE_TRANSCRIPT, and no boot transcript records: JUDGE_FAKE_NO_BOOT_TRANSCRIPT, so the daemon finds neither a started turn nor a transcript).
// The daemon's give-up hold is shortened (LOOM_GIVE_UP_HOLD_MS); its ladder parks the kickoff inside the confirm window (the park sends the softer notice and arms the timer), and the timer escalates when the window ends. The control's hold ends between the park and the window end.
import { waitFor } from "../lib/client.mjs";
import { events } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_GIVE_UP_HOLD_MS: "3000", JUDGE_FAKE_NO_BOOT_TRANSCRIPT: "1" };
const WINDOW_FLOOR_MS = 60000;
const SCALE_ABOVE_CHARS = 8000;
const CHARS_PER_MS = 0.1;
const WINDOW_MAX_EXTRA_MS = 360000;
const expectedWindowMs = (len) => WINDOW_FLOOR_MS + Math.min(WINDOW_MAX_EXTRA_MS, Math.ceil((len - SCALE_ABOVE_CHARS) / CHARS_PER_MS));
const CONTROL_HOLD_MS = 85000;
const kickoff = (holdMs) => `FAKE:HOLD_CONFIRM ${holdMs} FAKE:LATE_TRANSCRIPT ${"k".repeat(12000)}`;
const rowOf = async (mgr, id) => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === id);
const ofWorker = async (c, mgr, kind, id) => (await events(c, mgr, kind)).filter((e) => e.workerSessionId === id);
const parkedOf = async (c, mgr, id) => (await ofWorker(c, mgr, "session_message_gave_up", id)).find((e) => e.detail?.outcome === "parked" && e.detail?.origin === "kickoff");
const noticeOf = (c, mgr, tag, id) => c.promptsOf(mgr.sess.id).filter((p) => p.includes(`${tag} worker ${id}`)).length;

export default [
  S("mcp-parked-large-kickoff-escalates-on-a-timer-when-its-window-ends-and-a-kickoff-confirmed-inside-the-window-never-does", "a large kickoff parked inside its window sends the softer notice at the park and the terminal broken-spawn notice with a timer-sourced escalation event when the window ends; a kickoff that confirms after the park but inside the window draws no escalation", ["worker_spawn", "worker_list"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kce"), { config: { orchestration: { maxConcurrentWorkers: 3 } } }));
    const t0 = Date.now();
    const held = await c.worker(mgr, { title: "feat(judge): held past the window", kickoffPrompt: kickoff(400000) });
    const ctrl = await c.worker(mgr, { title: "feat(judge): confirmed inside the window", kickoffPrompt: kickoff(CONTROL_HOLD_MS) });

    const park = await waitFor(() => parkedOf(c, mgr, held.id), { what: "the held worker's kickoff parked", timeoutMs: 150000, intervalMs: 500 });
    await waitFor(() => (noticeOf(c, mgr, "[loom:kickoff-confirm-pending]", held.id) > 0 ? true : null), { what: "the softer notice of the held worker in its manager's engine", timeoutMs: 30000 });
    const readAt = Date.now();
    const pending = (await rowOf(mgr, held.id))?.kickoffConfirmPending;
    c.check("(setup) the held kickoff reads pending at the park", pending && pending.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(pending));
    const windowMs = pending?.windowMs;
    c.eq("(setup) its window is the floor plus the scaled extra", windowMs, expectedWindowMs(pending?.composerDirtyLen ?? 0));
    const liveStart = readAt - (pending?.sinceMs ?? 0);
    const parkSince = Date.parse(park.ts) - liveStart;
    c.check("(1) the park came inside the window (the timer branch, not the immediate one)", parkSince > 0 && parkSince < windowMs, `parkSince=${parkSince} windowMs=${windowMs} t0=${t0}`);
    c.eq("(1) and the held worker has no terminal notice and no escalation yet", [noticeOf(c, mgr, "[loom:worker-spawn-broken]", held.id), (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id)).length], [0, 0]);

    const esc = await waitFor(async () => (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id))[0] ?? null, { what: "the held worker's kickoff_confirm_escalated event", timeoutMs: 90000, intervalMs: 500 }).catch(() => null);
    c.check("(2) the window's end escalated the parked kickoff with a kickoff_confirm_escalated event", !!esc, "no event within 90 s of the park");
    c.eq("(2) the escalation is the timer's, not the immediate park's", esc?.detail?.source, "timer");
    c.eq("(2) it names the parked chain's root", esc?.detail?.rootMsgId, park.detail?.rootMsgId);
    const escAt = Date.parse(esc?.ts ?? 0);
    c.check("(3) it came after the park, when the window ended and not before", escAt - Date.parse(park.ts) > 3000 && escAt >= liveStart + windowMs - 1500, `escAt-liveStart=${escAt - liveStart} windowMs=${windowMs} parkSince=${parkSince}`);
    c.check("(3) and promptly at the window end", escAt <= liveStart + windowMs + 15000, `escAt-liveStart=${escAt - liveStart} windowMs=${windowMs}`);
    const terminal = await waitFor(() => (noticeOf(c, mgr, "[loom:worker-spawn-broken]", held.id) > 0 ? true : null), { what: "the terminal broken-spawn notice of the held worker in its manager's engine", timeoutMs: 30000 }).catch(() => false);
    c.check("(2) the terminal broken-spawn notice reached the held worker's manager", terminal === true);

    const ctrlPark = await parkedOf(c, mgr, ctrl.id);
    c.check("(4) the control's kickoff parked too, before the window ended", !!ctrlPark && Date.parse(ctrlPark.ts) - liveStart < windowMs, JSON.stringify(ctrlPark));
    await waitFor(async () => ((await rowOf(mgr, ctrl.id))?.neverCompletedTurn === false ? true : null), { what: "the control's held kickoff confirmed and its first turn ended", timeoutMs: 60000 });
    c.check("(4) the control's hold (85 s) ends after its park and before its window end", Date.parse(ctrlPark?.ts ?? 0) - t0 < CONTROL_HOLD_MS && CONTROL_HOLD_MS < windowMs, `windowMs=${windowMs}`);
    await waitFor(() => (Date.now() > liveStart + windowMs + 20000 ? true : null), { what: "the control's own window end passed", timeoutMs: 60000, intervalMs: 500 });
    c.eq("(5) the confirmed kickoff has no escalation event", (await ofWorker(c, mgr, "kickoff_confirm_escalated", ctrl.id)).length, 0);
    c.eq("(5) and no terminal broken-spawn notice", noticeOf(c, mgr, "[loom:worker-spawn-broken]", ctrl.id), 0);
    for (const x of [held, ctrl]) await mgr.orch.call("worker_stop", { workerSessionId: x.id });
  }, { own: true, env: ENV }),
];
