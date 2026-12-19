// B1 idle round 12: a parked large kickoff is escalated at a boot over a RESTART INTENT (the supervised daemon_restart path, resumeFleetOnBoot), not only at a clean-stop boot (TS test kickoff-confirm-boot-rearm, cards b03e636c and 7970db77, check (2a-e2e), the tasked form; the two-boot case (4) is taskless and its lines are not claimed, the judge spawns a tasked worker).
// Round 11's scenario boots by a clean stop (the crash-orphaned recovery path); this one writes the restart-intent file the daemon_restart tool leaves (lib/legacy-db.mjs downgradeAndBoot, as b1-pty-r2-restart.mjs does) so the boot takes the other, mutually exclusive branch.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { events } from "../lib/fsgit.mjs";
import { calm } from "../lib/idle.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:daemon-restarted]";
const ENV = { LOOM_GIVE_UP_HOLD_MS: "3000", JUDGE_FAKE_NO_BOOT_TRANSCRIPT: "empty", LOOM_MCP_READY_TIMEOUT_MS: "600" };
const KICKOFF = `FAKE:HOLD_CONFIRM 400000 FAKE:LATE_TRANSCRIPT ${"k".repeat(12000)}`;
const ofWorker = async (c, mgr, kind, id) => (await events(c, mgr, kind)).filter((e) => e.workerSessionId === id);
const parkedOf = async (c, mgr, id) => (await ofWorker(c, mgr, "session_message_gave_up", id)).find((e) => e.detail?.outcome === "parked" && e.detail?.origin === "kickoff");
// The manager's own resume turn can carry the notice behind its restart note, so count the notice's occurrences, never the turns that start with it.
const brokenNotices = (c, mgr, id) => notesOf(c.promptsOf(mgr.sess.id), "[loom:worker-spawn-broken]").filter((n) => n.includes(id)).length;

/** Stops the daemon, writes the restart intent naming `entries`, boots over it and waits for every named session's resumed engine. */
async function restartOver(c, requester, entries) {
  const before = entries.map((e) => c.bootCount(e.sessionId));
  const intent = { reason: "deploy merged daemon code", managerSessionId: requester, requestedAt: new Date().toISOString(), resume: entries };
  await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));
  for (const [k, e] of entries.entries()) await c.bootAfter(e.sessionId, before[k], { timeoutMs: 90000 });
}

export default [
  S("mcp-parked-large-kickoff-is-escalated-once-at-a-restart-intent-boot-and-nudged-only-at-the-next", "a large kickoff parked inside its window when a restart intent is left draws, at the boot over it, one boot-sourced kickoff_confirm_escalated event and one broken-spawn notice and no continuation nudge while its healthy sibling gets one; a second intent boot escalates nothing more and then nudges it", ["worker_spawn", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kri"), { config: { orchestration: { maxConcurrentWorkers: 2 } } }));
    const sib = await c.worker(mgr, { title: "feat(judge): healthy sibling across an intent boot" });
    await c.idle(sib.id);
    await calm(c, sib.id);
    const held = await c.worker(mgr, { title: "feat(judge): parked kickoff across an intent boot", kickoffPrompt: KICKOFF });
    const park = await waitFor(() => parkedOf(c, mgr, held.id), { what: "the held worker's kickoff parked", timeoutMs: 150000, intervalMs: 500 });
    c.eq("(setup) nothing escalated the parked kickoff before the intent boot", [(await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id)).length, brokenNotices(c, mgr, held.id)], [0, 0]);
    const entries = [
      { sessionId: mgr.sess.id, role: "manager", parentSessionId: null },
      { sessionId: sib.id, role: "worker", parentSessionId: mgr.sess.id },
      { sessionId: held.id, role: "worker", parentSessionId: mgr.sess.id },
    ];

    c.eq("(setup) the parked worker has completed no turn before the first intent boot", (await c.sessionRow(held.id))?.turnSeq, 0);
    await restartOver(c, mgr.sess.id, entries);
    const sibNote = await waitFor(() => notesOf(c.promptsOf(sib.id), TAG)[0] ?? null, { what: "the healthy sibling's continuation nudge", timeoutMs: 90000, intervalMs: 300 }).catch(() => null);
    c.check("(1) (positive anchor) the healthy sibling of the same intent boot got the restart continuation nudge", /rebuilt \+ restarted/.test(sibNote ?? "") && /Continue your assigned task/.test(sibNote ?? ""), String(sibNote).slice(0, 200));
    const esc = await waitFor(async () => (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id))[0] ?? null, { what: "the kickoff_confirm_escalated event after the intent boot", timeoutMs: 90000, intervalMs: 500 }).catch(() => null);
    c.check("(2) the intent boot escalated the parked kickoff with a kickoff_confirm_escalated event", !!esc, "no event within 90 s of the boot");
    c.eq("(2) its source is boot", esc?.detail?.source, "boot");
    c.eq("(2) and it names the parked chain's root", esc?.detail?.rootMsgId, park.detail?.rootMsgId);
    const told = await waitFor(() => (brokenNotices(c, mgr, held.id) > 0 ? true : null), { what: "the broken-spawn notice in the manager's engine", timeoutMs: 90000, intervalMs: 500 }).catch(() => false);
    c.check("(3) the manager received the broken-spawn notice", told === true);
    await calm(c, held.id);
    c.eq("(4) the parked worker was handed no continuation nudge at the boot that escalated it", notesOf(c.promptsOf(held.id), TAG), []);
    await afterQueued(c, mgr.sess.id);
    c.eq("(5) the manager got exactly one broken-spawn notice for it", brokenNotices(c, mgr, held.id), 1);

    c.eq("(setup) the parked worker has completed no turn before the second intent boot", (await c.sessionRow(held.id))?.turnSeq, 0);
    await restartOver(c, mgr.sess.id, entries);
    const heldNote = await waitFor(() => notesOf(c.promptsOf(held.id), TAG)[0] ?? null, { what: "the parked worker's continuation nudge at the second intent boot", timeoutMs: 90000, intervalMs: 300 }).catch(() => null);
    c.check("(6) (positive anchor) the second intent boot, which declines the escalation, nudges the parked worker instead", /rebuilt \+ restarted/.test(heldNote ?? "") && /Continue your assigned task/.test(heldNote ?? ""), String(heldNote).slice(0, 200));
    await waitFor(() => notesOf(c.promptsOf(sib.id), TAG).length >= 2 ? true : null, { what: "the sibling's second nudge", timeoutMs: 90000, intervalMs: 300 }).catch(() => null);
    await afterQueued(c, mgr.sess.id);
    c.eq("(7) the second intent boot appended no second escalation event", (await ofWorker(c, mgr, "kickoff_confirm_escalated", held.id)).length, 1);
    c.eq("(7) and sent no second notice", brokenNotices(c, mgr, held.id), 1);
  }, { own: true, env: ENV }),
];
