// B1 DB round 11, a manager recycle whose wakes handoff fails (TS tests recycle-halted-successor-self-recycles and the halt part of the halted-recycle family).
// The failure is PLANTED, not a product route: a BEFORE UPDATE trigger on the wakes table, written through a second writer under the live daemon, makes the ownership move of the manager's wake abort.
import { waitFor } from "../lib/client.mjs";
import { BLOCKED, FAILED, forwardRefusal, halted, nudged, plant, softWait, triggerCount, unplant, wakesOf } from "../lib/halted-recycle.mjs";
import { eventsOf, nextOf, rowOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-halted-recycle-a-wake-that-cannot-change-owner-halts-the-handoff-and-leaves-the-predecessor-live-with-its-wake", "a manager recycle whose wake handoff aborts answers halted with the failed step, files one transfer-failed event under the successor naming the stranded wake, nudges the predecessor, keeps it live with the wake, and an ordinary recycle moves the wake and halts nothing", ["recycle_me", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const ctl = await c.manager();
    const ctlTasks = c.mcp(ctl.sess, "loom-tasks");
    await ctlTasks.init();
    c.check("(control setup) the ordinary manager's wake is scheduled", !(await ctlTasks.call("wake_me", { minutes: 600, note: "wake of the ordinary recycle" })).isError);
    c.eq("(control setup) no trigger is planted yet", triggerCount(c), 0);
    const ok = (await ctl.orch.call("recycle_me", { continuationPrompt: "successor: ordinary handoff" })).data;
    const ctlNext = await nextOf(c, ctl.sess.id);
    c.eq("(control) an ordinary recycle answers the successor without a halt and moves the wake onto it", [ok.error ?? null, ok.halted ?? null, ok.newManagerSessionId === ctlNext.id, (await wakesOf(c, ctlNext.id)).map((w) => w.note), (await wakesOf(c, ctl.sess.id)).length], [null, null, true, ["wake of the ordinary recycle"], 0]);
    c.eq("(control) no transfer-failed event was filed for the ordinary successor", (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === ctlNext.id).length, 0);

    const { a, b, wake, result } = await halted(c, "wake stuck under its manager");
    c.eq("recycle_me answers the successor, halted, with the wakes step as the failed one", [result.error ?? null, result.newManagerSessionId === b.id, result.halted, result.failedSteps], [null, true, true, ["wakes"]]);
    const failed = (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === b.id);
    c.eq("one transfer-failed event is filed under the successor, naming the predecessor, the failed step and the stranded wake", [failed.length, failed[0]?.workerSessionId, failed[0]?.detail?.failedSteps, failed[0]?.detail?.strandedWakeIds, failed[0]?.detail?.recycledFrom], [1, a.sess.id, ["wakes"], [wake.id], a.sess.id]);
    const nudge = await nudged(c, a.sess.id, FAILED);
    c.check("the predecessor is nudged that its handoff failed and names the stranded wake", !!nudge && nudge.includes(b.id.slice(0, 8)) && nudge.includes(wake.id.slice(0, 8)), String(nudge).slice(0, 300));
    const row = await rowOf(c, a.sess.id);
    c.eq("the predecessor was not retired: still live and not archived, and the successor is recycled from it", [row?.processState, row?.archivedAt ?? null, (await rowOf(c, b.id))?.recycledFrom], ["live", null, a.sess.id]);
    c.eq("the wake is still the predecessor's and the successor holds none", [(await wakesOf(c, a.sess.id)).map((w) => w.id), (await wakesOf(c, b.id)).length], [[wake.id], 0]);
  }),

  own("db-halted-recycle-a-halted-successor-cannot-recycle-itself-until-its-predecessor-resolves-the-handoff", "a successor of a halted manager recycle that tries to recycle itself is refused and left live with no further successor, the predecessor gets one blocked event however often it tries, and once the fault is removed and the predecessor's reattempt resolves the handoff the same successor recycles", ["recycle_me", "recycle_reattempt", "GET /api/sessions", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const { a, b, wake } = await halted(c, "wake of the halted pair");
    await waitFor(async () => (await rowOf(c, b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 40000 });
    const bOrch = c.mcp({ id: b.id, boot: () => c.bootOf(b.id) }, "loom-orchestration");
    await bOrch.init();
    const short = a.sess.id.slice(0, 8);
    const blockedOf = async () => (await eventsOf(c, "recycle_self_recycle_blocked")).filter((e) => e.managerSessionId === a.sess.id);
    const attempt = async (n) => (await bOrch.call("recycle_me", { continuationPrompt: `successor: self recycle attempt ${n}` })).data;
    const refused = (r) => [typeof r.error, r.error?.includes(`cannot recycle: your own immediate predecessor ${short}'s ownership-transfer handoff to you is still unresolved (halted)`), r.error?.endsWith("You have NOT been recycled and remain fully live.")];
    const first = await attempt(1);
    const afterFirst = await blockedOf();
    c.eq("the first self-recycle attempt is refused with the unresolved-handoff text and files exactly one blocked event naming the successor and the live channel", [refused(first), afterFirst.length, afterFirst[0]?.workerSessionId, afterFirst[0]?.detail?.blockedSuccessorId, afterFirst[0]?.detail?.predecessorLive], [["string", true, true], 1, b.id, b.id, true]);
    const second = await attempt(2);
    c.eq("the second attempt is refused the same way", refused(second), ["string", true, true]);
    const sessions = (await c.api.get("/api/sessions")).json;
    c.eq("no session is recycled from the successor and it is still live", [sessions.filter((s) => s.recycledFrom === b.id).length, (await rowOf(c, b.id))?.processState], [0, "live"]);
    const blocked = await blockedOf();
    c.eq("the repeat attempt filed no further blocked event: still the one, naming the successor", [blocked.length, blocked[0]?.workerSessionId], [1, b.id]);
    const nudge = await nudged(c, a.sess.id, BLOCKED);
    c.check("(control) the predecessor received the blocked nudge naming the successor", !!nudge && nudge.includes(b.id.slice(0, 8)), String(nudge).slice(0, 300));

    unplant(c);
    c.eq("(setup) the planted trigger is removed", triggerCount(c), 0);
    const re = (await a.orch.call("recycle_reattempt", { handoffNote: "successor: handoff resolved" })).data;
    c.check("(setup) the predecessor's reattempt is accepted and resolves the handoff", !re.error && re.outcome === "resolved", JSON.stringify(re).slice(0, 300));
    const resolved = await softWait(async () => (await eventsOf(c, "recycle_ownership_transfer_resolved")).find((e) => e.managerSessionId === b.id), { what: "the resolved marker under the successor", timeoutMs: 30000 });
    c.eq("the reattempt files the resolved marker and the wake now belongs to the successor", [resolved?.workerSessionId, (await wakesOf(c, b.id)).map((w) => w.id), (await wakesOf(c, a.sess.id)).length], [a.sess.id, [wake.id], 0]);
    const again = (await bOrch.call("recycle_me", { continuationPrompt: "successor: the guard has lifted" })).data;
    c.check("the successor's recycle is accepted once the handoff is resolved", !again.error, JSON.stringify(again).slice(0, 300));
    const c2 = await nextOf(c, b.id);
    c.eq("a session is now recycled from the successor", c2.recycledFrom, b.id);
  }),

  own("db-halted-recycle-a-dead-predecessor-is-settled-forward-from-the-successor-side-and-only-once-the-fault-is-gone", "a halted manager's successor whose predecessor was hard-stopped is refused a self-recycle while the handoff still cannot complete, with a forward-settle failure event, and once the fault is removed its recycle settles the dead predecessor's handoff, files the resolved marker and carries the wake on to its own successor", ["recycle_me", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const { a, b, wake } = await halted(c, "wake of the dead predecessor");
    await waitFor(async () => (await rowOf(c, b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 40000 });
    const haltFailed = (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === b.id);
    c.eq("(control) the predecessor-to-successor handoff failure is filed under the successor, naming the predecessor, so the new successor's absence of one below can fail", [haltFailed.length, haltFailed[0]?.workerSessionId], [1, a.sess.id]);
    c.status("(setup) the halted predecessor is hard-stopped", await c.api.post(`/api/sessions/${a.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await rowOf(c, a.sess.id))?.processState !== "live", { what: "the predecessor leaving live", timeoutMs: 20000 });
    const bOrch = c.mcp({ id: b.id, boot: () => c.bootOf(b.id) }, "loom-orchestration");
    await bOrch.init();
    const short = a.sess.id.slice(0, 8);

    const stuck = (await bOrch.call("recycle_me", { continuationPrompt: "successor: dead predecessor, fault still planted" })).data;
    c.eq("the self-recycle is refused with the whole forward-settle text: the predecessor is not live and the forward settle still fails on the wakes step", stuck.error, forwardRefusal(a.sess.id));
    const failed = (await eventsOf(c, "recycle_reattempt_failed")).filter((e) => e.managerSessionId === b.id);
    c.eq("one forward-settle failure event is filed under the successor, naming the dead predecessor, the failed step and the successor", [failed.length, failed[0]?.workerSessionId, failed[0]?.detail?.source, failed[0]?.detail?.failedSteps, failed[0]?.detail?.successorId], [1, a.sess.id, "forward-settle", ["wakes"], b.id]);
    c.eq("nothing moved: no session is recycled from the successor, it is still live, and the wake is still the dead predecessor's", [(await c.api.get("/api/sessions")).json.filter((s) => s.recycledFrom === b.id).length, (await rowOf(c, b.id))?.processState, (await wakesOf(c, a.sess.id)).map((w) => w.id), (await wakesOf(c, b.id)).length], [0, "live", [wake.id], 0]);
    c.eq("no resolved marker exists yet for the dead predecessor", (await eventsOf(c, "recycle_ownership_transfer_resolved")).filter((e) => e.workerSessionId === a.sess.id).length, 0);

    unplant(c);
    c.eq("(setup) the planted trigger is removed", triggerCount(c), 0);
    const ok = (await bOrch.call("recycle_me", { continuationPrompt: "successor: dead predecessor, fault gone" })).data;
    const cNext = await nextOf(c, b.id);
    c.eq("the self-recycle now succeeds without a halt", [ok.error ?? null, ok.halted ?? null, ok.newManagerSessionId === cNext.id], [null, null, true]);
    const resolved = (await eventsOf(c, "recycle_ownership_transfer_resolved")).filter((e) => e.workerSessionId === a.sess.id);
    c.eq("the forward settle files the resolved marker under the successor, naming the dead predecessor", [resolved.length, resolved[0]?.managerSessionId, resolved[0]?.detail?.successorId], [1, b.id, b.id]);
    c.eq("the wake travelled predecessor to successor to the new successor, and no handoff failure is filed under the new successor", [(await wakesOf(c, cNext.id)).map((w) => w.id), (await wakesOf(c, b.id)).length, (await wakesOf(c, a.sess.id)).length, (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === cNext.id).length], [[wake.id], 0, 0, 0]);
    c.eq("the dead predecessor stays dead", (await rowOf(c, a.sess.id))?.processState !== "live", true);
  }),
];
