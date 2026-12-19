// B1 idle round 11: a parked large kickoff whose one-shot escalation timer died with the daemon is escalated at the next boot instead (TS test kickoff-confirm-boot-rearm, card b03e636c and 7970db77).
// The TS test drives escalateParkedKickoffAtBoot and resumeFleetOnBoot against a stub pty. Here a real tasked worker's 12000-character kickoff is held back by the fake engine (FAKE:HOLD_CONFIRM, late transcript record, no boot transcript records) until the give-up ladder parks it inside its window; the daemon is then stopped gracefully and started again over the same data (the clean-stop recovery path, not a restart intent) before the window ends, so the timer's escalation never happens in the first daemon.
import { waitFor } from "../lib/client.mjs";
import { events } from "../lib/fsgit.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { calm } from "../lib/idle.mjs";
import { afterQueued, brokenSpawnNoticeCount, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:daemon-restarted]";
// LOOM_MCP_READY_TIMEOUT_MS (pty/host.ts:2210, read by waitForMcpSeen at sessions/service.ts:8978) bounds how long a continuation nudge waits for the resumed engine's MCP before it dispatches.
const ENV = { LOOM_GIVE_UP_HOLD_MS: "3000", JUDGE_FAKE_NO_BOOT_TRANSCRIPT: "empty", LOOM_MCP_READY_TIMEOUT_MS: "600" };
const KICKOFF = `FAKE:HOLD_CONFIRM 400000 FAKE:LATE_TRANSCRIPT ${"k".repeat(12000)}`;
const ofWorker = async (c, mgr, kind, id) => (await events(c, mgr, kind)).filter((e) => e.workerSessionId === id);
const parkedOf = async (c, mgr, id) => (await ofWorker(c, mgr, "session_message_gave_up", id)).find((e) => e.detail?.outcome === "parked" && e.detail?.origin === "kickoff");
const brokenNotices = (c, mgr, id) => brokenSpawnNoticeCount(c.promptsOf(mgr.sess.id), id);

export default [
  S("mcp-parked-large-kickoff-is-escalated-at-the-next-boot-and-never-twice", "a large kickoff parked inside its window when the daemon stops draws, at the next boot, one kickoff_confirm_escalated event with source boot and one broken-spawn notice to its manager, and a further boot sends nothing more", ["worker_spawn", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kcb"), { config: { orchestration: { maxConcurrentWorkers: 2 } } }));
    const sib = await c.worker(mgr, { title: "feat(judge): healthy sibling across a boot" });
    await c.idle(sib.id);
    await calm(c, sib.id);
    const held = await c.worker(mgr, { title: "feat(judge): parked kickoff across a boot", kickoffPrompt: KICKOFF });
    const park = await waitFor(() => parkedOf(c, mgr, held.id), { what: "the held worker's kickoff parked", timeoutMs: 150000, intervalMs: 500 });
    c.eq("(setup) nothing escalated the parked kickoff before the stop", [(await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id)).length, brokenNotices(c, mgr, held.id)], [0, 0]);
    const bootsBefore = c.bootCount(mgr.sess.id);
    const workerBootsBefore = c.bootCount(held.id);
    c.eq("(setup) the parked worker has completed no turn before the first boot", (await c.sessionRow(held.id))?.turnSeq, 0);

    await c.daemon.restart();
    const esc = await waitFor(async () => (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id))[0] ?? null, { what: "the kickoff_confirm_escalated event after the boot", timeoutMs: 120000, intervalMs: 500 }).catch(() => null);
    c.check("(1) the boot escalated the parked kickoff with a kickoff_confirm_escalated event", !!esc, "no event within 120 s of the boot");
    c.eq("(1) its source is boot", esc?.detail?.source, "boot");
    c.eq("(1) and it names the parked chain's root", esc?.detail?.rootMsgId, park.detail?.rootMsgId);
    const told = await waitFor(() => (brokenNotices(c, mgr, held.id) > 0 ? true : null), { what: "the broken-spawn notice of the worker in its manager's engine", timeoutMs: 90000, intervalMs: 500 }).catch(() => false);
    c.check("(2) the worker's manager received the broken-spawn notice", told === true);
    const sibNote = await waitFor(() => notesOf(c.promptsOf(sib.id), TAG)[0] ?? null, { what: "the healthy sibling's continuation nudge", timeoutMs: 90000, intervalMs: 300 }).catch(() => null);
    c.check("(3) (positive anchor) the healthy sibling of the same boot got the clean-stop continuation nudge", /not a crash/.test(sibNote ?? "") && /continue your assigned task/.test(sibNote ?? ""), String(sibNote).slice(0, 200));
    c.eq("(3) the sibling got that nudge exactly once", notesOf(c.promptsOf(sib.id), TAG).length, 1);
    await c.bootAfter(held.id, workerBootsBefore, { timeoutMs: 90000 });
    await calm(c, held.id);
    c.eq("(3) the parked worker, resumed in the same boot, was handed no continuation nudge in its turns", notesOf(c.promptsOf(held.id), TAG), []);
    c.check("(3) and none reached its engine's raw input", !rawInputOf(c.eventsOfBoot(c.bootOf(held.id))).includes(TAG));

    c.check("(setup) the manager's engine booted again for the second start", c.bootCount(mgr.sess.id) > bootsBefore);
    const bootsMid = c.bootCount(mgr.sess.id);
    c.eq("(setup) the parked worker has completed no turn before the second boot", (await c.sessionRow(held.id))?.turnSeq, 0);
    await c.daemon.restart();
    const mgrBoot2 = await c.bootAfter(mgr.sess.id, bootsMid, { timeoutMs: 90000 }).catch(() => null);
    c.check("(setup) the manager's engine booted for the second boot", !!mgrBoot2);
    const heldNote = await waitFor(() => notesOf(c.promptsOf(held.id), TAG)[0] ?? null, { what: "the parked worker's continuation nudge at the second boot", timeoutMs: 90000, intervalMs: 300 }).catch(() => null);
    c.check("(4) (positive anchor) the second boot, which declines the escalation, nudges the parked worker instead", /not a crash/.test(heldNote ?? "") && /continue your assigned task/.test(heldNote ?? ""), String(heldNote).slice(0, 200));
    c.eq("(4) a further boot appended no second escalation event", (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id)).length, 1);
    await afterQueued(c, mgr.sess.id);
    c.eq("(4) and sent no second notice", brokenNotices(c, mgr, held.id), 1);
  }, { own: true, env: ENV }),
];
