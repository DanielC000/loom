// B1 idle round 12: the broken-spawn holdoff (TS test broken-spawn-holdoff, card 738f2109, cases A and B): a tasked worker whose engine session is established but whose first turn never completes has no never-started notice DELIVERED to its manager before the 60 s holdoff,
// and exactly one once the kickoff-confirm recheck TIMER (armKickoffConfirmRecheck, which calls notifyManagerOfIdleWorker) fires past it. The TS test mocks pty.liveStartedAt; here the busy->idle edges are real: the held kickoff (FAKE:HOLD_CONFIRM, no boot transcript records) makes the give-up ladder's own busy heals drop the worker's busy flag at turnSeq 0, several times inside the first minute.
// What is pinned is the delivered notice: its own text reports the age since the pty last started (at least 60 s, and no more than the time since the engine's boot plus a stated slack), it is the only one (re-read behind a delivery barrier), and a timer-sourced escalation event names it. NOT pinned: that a given inside edge drew no notice BECAUSE of the holdoff rather than because the worker's pending queue was non-empty (the queue at an edge instant is not observable by polling), an edge notice drawn at an idle manager (its enqueue throws and is swallowed), or one drawn at a busy manager and purged on the worker's next busy rise (the judge does not drive that rise). The onBusy edge caller (index.ts) past the holdoff is not asserted either.
// BROKEN_SPAWN_HOLDOFF_MS has no env knob, so the past-the-holdoff half is a real wait: the wait ends at the notice's arrival, bounded by the constant plus a stated margin, never a sleep.
import { waitFor } from "../lib/client.mjs";
import { events } from "../lib/fsgit.mjs";
import { afterQueued, neverStartedAges } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const HOLDOFF_S = 60;
const MARGIN_S = 75;
// The age text counts from the pty start, the arrival clock from the engine's boot event (28-355 ms later over all fresh worker spawns of the r12b and r12c hosted failure logs; the holdoff scenario's own 45 pairs give 28-214 ms), plus the 250 ms poll, the delivery and the rounding of the age: 3 s covers it (judge/runs/c570c086-r12d/README.md).
const SLACK_S = 3;
const KICKOFF = "FAKE:HOLD_CONFIRM 400000 FAKE:LATE_TRANSCRIPT small kickoff";
const agesOf = (c, mgr, id) => neverStartedAges(c.promptsOf(mgr.sess.id), id);

export default [
  S("mcp-never-started-worker-has-no-delivered-broken-spawn-notice-before-the-holdoff-and-exactly-one-from-the-recheck-timer-after-it", "a tasked worker with an established engine session and no completed turn that goes idle several times inside the first minute has exactly one never-started notice delivered to its manager, reporting at least the 60 s holdoff since the pty last started and no more than the time since its engine boot plus a slack, and drawn by the kickoff-confirm recheck timer (a timer-sourced escalation event)", ["worker_spawn", "worker_status", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("hold"), { config: { orchestration: { maxConcurrentWorkers: 2 } } }));
    const w = await c.worker(mgr, { title: "feat(judge): held kickoff worker for the holdoff", kickoffPrompt: KICKOFF });
    const boot = await waitFor(() => c.bootOf(w.id) ?? null, { what: "the worker's engine boot" });
    const t0 = boot.t;
    const edges = [];
    let was;
    const arrived = await waitFor(async () => {
      const r = await c.sessionRow(w.id);
      if (was === true && r?.busy === false) edges.push({ atS: (Date.now() - t0) / 1000, turnSeq: r.turnSeq, established: !!r.engineSessionId });
      was = r?.busy;
      return agesOf(c, mgr, w.id).length > 0 ? true : null;
    }, { what: "the never-started notice of the worker", timeoutMs: (HOLDOFF_S + MARGIN_S) * 1000, intervalMs: 250 }).catch(() => false);
    const arrivalS = (Date.now() - t0) / 1000;
    c.check("(1) the never-started notice arrived within the holdoff plus the stated margin", arrived === true, `${edges.length} edges seen`);
    const inside = edges.filter((e) => e.atS < HOLDOFF_S - 5);
    c.check("(2) (precondition) at least one busy-to-idle edge was seen inside the holdoff, at turnSeq 0 with the engine session established", inside.length >= 1 && inside.every((e) => e.turnSeq === 0 && e.established), JSON.stringify(inside));
    const timerEsc = await waitFor(async () => (await events(c, mgr, "kickoff_confirm_escalated")).find((e) => e.workerSessionId === w.id && e.detail?.source === "timer") ?? null, { what: "the timer-sourced kickoff_confirm_escalated event of the worker", timeoutMs: 30000, intervalMs: 500 }).catch(() => null);
    await afterQueued(c, mgr.sess.id);
    const ages = agesOf(c, mgr, w.id);
    c.eq("(3) exactly one never-started notice reached the manager for the worker, read after a delivery barrier", ages.length, 1);
    c.check("(4) every never-started notice reports an age of at least the 60 s holdoff and at most the time since the engine boot plus the slack", ages.length > 0 && ages.every((a) => a >= HOLDOFF_S && a <= Math.ceil(arrivalS) + SLACK_S), `ages ${JSON.stringify(ages)}, arrival ${arrivalS.toFixed(1)} s after the engine boot`);
    c.check("(4b) the notice came from the kickoff-confirm recheck timer: a timer-sourced kickoff_confirm_escalated event exists for the worker", !!timerEsc, "no timer-sourced event within 30 s of the notice");
    const status = (await mgr.orch.call("worker_status", { workerSessionId: w.id })).data;
    c.eq("(5) the worker still has no completed turn", status?.neverCompletedTurn, true);
  }, { own: true, env: { LOOM_GIVE_UP_HOLD_MS: "3000", JUDGE_FAKE_NO_BOOT_TRANSCRIPT: "empty" } }),
];
