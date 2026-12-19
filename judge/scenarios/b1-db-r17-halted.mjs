// B1 DB round 17, a halted manager recycle whose successor reaches ready after the watch's unresolved alert (TS test recycle-manager-halted-successor-dies, section A2).
// The watch's own timeout and poll are env knobs (service.ts RECYCLE_SUCCESSOR_SETTLE_*), so a 1 ms timeout makes the unresolved alert an observable event before ready, and the resolved event the watch files on its next poll after ready is the anchor of the "left alone" absence reads. The SessionStart is posted through the real hook door with the successor's own hook token, as its engine's relay does.
import { postHook } from "../lib/client.mjs";
import { halted, softWait, wakesOf } from "../lib/halted-recycle.mjs";
import { bootedWithheld, eventsOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { S } from "../lib/runner.mjs";

const under = async (c, kinds, id) => (await eventsOf(c, kinds)).filter((e) => e.managerSessionId === id);
const parentOf = async (c, id) => (await c.api.get("/api/sessions")).json.find((s) => s.id === id)?.parentSessionId;
const NUDGE = (bId) => `[loom:recycle-failed] your halted recycle's successor ${bId.slice(0, 8)} never confirmed reaching SessionStart or dying — its fate is unknown; you remain the live owner of whatever did not transfer. Loom recorded this and is still watching.`;

export default [
  S("db-halted-recycle-a-halted-successor-that-reaches-ready-after-the-unresolved-alert-resolves-it-and-the-fleet-stays-split", "a halted manager recycle whose successor is still silent past the watch's timeout gets one unresolved alert and a nudge to the predecessor, and when the successor then reaches ready the watch files one resolved event and reclaims nothing: the predecessor stays live, the transferred worker stays on the successor, the successor stays linked and live, and the stranded wake stays put", ["recycle_me", "wake_me", "worker_spawn", "POST /internal/hook", "GET /api/sessions", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const h = await halted(c, "wake of the late-ready lineage", { withWorker: true, beforeRecycle: async () => { withholdSessionStart(c); } });
    await bootedWithheld(c, h.b.id);
    const haltFailed = await under(c, "recycle_ownership_transfer_failed", h.b.id);
    c.eq("(setup) the recycle halted: one transfer-failed event under the successor naming the predecessor", [haltFailed.length, haltFailed[0]?.workerSessionId], [1, h.a.sess.id]);
    await softWait(async () => (await under(c, "recycle_fleet_unresolved", h.a.sess.id)).length > 0, { what: "the unresolved alert", timeoutMs: 30000 });
    const alerts = await under(c, "recycle_fleet_unresolved", h.a.sess.id);
    c.eq("(setup) one unresolved alert names the silent successor, the live predecessor and the timeout, halted", [alerts.length, alerts[0]?.detail], [1, { deadSuccessorId: h.b.id, oldStillLive: true, reason: "timeout", halted: true }]);
    const told = async () => (await softWait(() => c.promptsOf(h.a.sess.id).filter((p) => p.includes(NUDGE(h.b.id))).length > 0, { what: "the unresolved nudge reaching the predecessor", timeoutMs: 30000 })) ?? false;
    c.check("(setup) the predecessor was told, in full, that the successor's fate is unknown (a message may carry other text with it)", await told());
    c.eq("(setup) nothing is resolved or reclaimed yet and the successor has not reached ready", [(await under(c, "recycle_fleet_resolved,recycle_fleet_recovered", h.a.sess.id)).length, !!(await rowOf(c, h.b.id))?.reachedReadyAt], [0, false]);
    const bootsBefore = c.bootCount(h.a.sess.id);
    const post = await postHook(c.daemon, h.b.id, { hook_event_name: "SessionStart", session_id: "eng-judge-late-ready", source: "startup" }, c.hookToken({ boot: () => c.bootOf(h.b.id) }));
    c.eq("the successor's SessionStart hook is accepted", post.status, 200);
    await softWait(async () => (await under(c, "recycle_fleet_resolved", h.a.sess.id)).length > 0, { what: "the resolved event", timeoutMs: 30000 });
    const resolved = await under(c, "recycle_fleet_resolved", h.a.sess.id);
    c.eq("exactly one resolved event is filed under the predecessor naming the successor", [resolved.length, resolved[0]?.detail], [1, { successorId: h.b.id }]);
    const b = await rowOf(c, h.b.id);
    c.eq("the successor is ready, live and still linked to the predecessor, which is live and was not re-booted", [!!b?.reachedReadyAt, b?.processState, b?.recycledFrom, (await rowOf(c, h.a.sess.id))?.processState, c.bootCount(h.a.sess.id) === bootsBefore], [true, "live", h.a.sess.id, "live", true]);
    c.eq("the worker stays on the successor and the stranded wake stays the predecessor's", [await parentOf(c, h.w.id), (await wakesOf(c, h.a.sess.id)).map((x) => x.id)], [h.b.id, [h.wake.id]]);
    c.eq("no fleet-recovered event and no retired-successor event exists", [(await under(c, "recycle_fleet_recovered", h.a.sess.id)).length, (await eventsOf(c, "recycle_successor_retired")).length], [0, 0]);
  }, { own: true, env: { LOOM_READY_FALLBACK_MS: "3600000", LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS: "3600000", LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS: "1", LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS: "100", LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS: "200" } }),
];
