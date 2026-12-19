// B1 DB round 17, the fleet-resolved event of a recycle (TS test recycle-fleet-resolved-after-halted-settle, sections R-2 to R-5).
// The watch's own timeout and poll are env knobs (service.ts RECYCLE_SUCCESSOR_SETTLE_*, LOOM_READY_FALLBACK_*): a 1 ms timeout makes the unresolved alert an event, and a 10 minute slow poll keeps the halted watch asleep after it, so only the settle a reattempt starts can file anything.
import { postHook } from "../lib/client.mjs";
import { halted, settleMarker, softWait, unplant, triggerCount } from "../lib/halted-recycle.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { bootedWithheld, eventsOf, nextOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { S, own } from "../lib/runner.mjs";

const under = async (c, kinds, id) => (await eventsOf(c, kinds)).filter((e) => e.managerSessionId === id);
const ready = (c, b, engineId = `eng-judge-${b.id.slice(0, 8)}`) => postHook(c.daemon, b.id, { hook_event_name: "SessionStart", session_id: engineId, source: "startup" }, c.hookToken({ boot: () => c.bootOf(b.id) }));
const planted = (c, a, id, detail, kind = "recycle_fleet_unresolved") => editLive(c, (db) => db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json) VALUES (?, ?, ?, ?, ?, ?)").run(id, new Date().toISOString(), a.sess.id, null, kind, JSON.stringify(detail)));
const exited = (c, id) => softWait(async () => (await rowOf(c, id))?.processState === "exited", { what: `${id.slice(0, 8)} exiting`, timeoutMs: 40000 });
const KNOBS = { LOOM_READY_FALLBACK_MS: "3600000", LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS: "3600000", LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS: "1", LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS: "100", LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS: "600000" };
const COMMON = ["recycle_me", "recycle_reattempt", "POST /internal/hook", "GET /api/sessions", "GET /api/orchestration/events"];

export default [
  S("db-recycle-resolved-a-reattempt-after-the-halted-alert-files-one-resolved-from-its-own-settle-and-keeps-an-unrelated-question", "a halted recycle whose successor stayed silent past the watch's timeout (one unresolved alert, the watch then asleep) and then reached ready is resolved by the predecessor's reattempt: the settle the reattempt starts files exactly one resolved event naming the successor and stops the predecessor, no fleet is reclaimed, and a pending question the predecessor filed after the alert stays pending and moves to the successor", [...COMMON, "question_ask", "GET /api/questions/:id"], async (c) => {
    const h = await halted(c, "wake of the resolved-by-reattempt lineage", { beforeRecycle: async () => { withholdSessionStart(c); } });
    await bootedWithheld(c, h.b.id);
    await softWait(async () => (await under(c, "recycle_fleet_unresolved", h.a.sess.id)).length > 0, { what: "the unresolved alert", timeoutMs: 30000 });
    const alerts = await under(c, "recycle_fleet_unresolved", h.a.sess.id);
    c.eq("(setup) one unresolved alert names the silent successor", [alerts.length, alerts[0]?.detail?.deadSuccessorId], [1, h.b.id]);
    const q = (await h.a.orch.call("question_ask", { title: "unrelated question of the halted predecessor", body: "judge" })).data.questionId;
    const asked = (await c.api.get(`/api/questions/${q}`)).json;
    c.eq("(setup) the question is pending on the predecessor and was filed after the alert", [asked?.state, asked?.sessionId, asked?.createdAt > alerts[0]?.ts], ["pending", h.a.sess.id, true]);
    c.eq("the successor's SessionStart hook is accepted", (await ready(c, h.b)).status, 200);
    c.check("(setup) the successor is ready", await softWait(async () => (await rowOf(c, h.b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 30000 }));
    unplant(c);
    c.eq("(setup) the planted trigger is removed", triggerCount(c), 0);
    const re = (await h.a.orch.call("recycle_reattempt", { handoffNote: "successor: resolved after the alert" })).data;
    c.eq("the reattempt resolves the handoff naming the successor", [re.error ?? null, re.outcome, re.successorId], [null, "resolved", h.b.id]);
    c.check("the settle the reattempt started stops the predecessor", await exited(c, h.a.sess.id));
    const resolved = await under(c, "recycle_fleet_resolved", h.a.sess.id);
    c.eq("exactly one resolved event is filed under the predecessor naming the successor", [resolved.length, resolved[0]?.detail], [1, { successorId: h.b.id }]);
    c.eq("no fleet-recovered event exists and the successor is live and ready", [(await under(c, "recycle_fleet_recovered", h.a.sess.id)).length, (await rowOf(c, h.b.id))?.processState, !!(await rowOf(c, h.b.id))?.reachedReadyAt], [0, "live", true]);
    const after = (await c.api.get(`/api/questions/${q}`)).json;
    c.eq("the unrelated question stays pending and now belongs to the successor", [after?.state, after?.sessionId], ["pending", h.b.id]);
  }, { own: true, env: KNOBS }),

  own("db-recycle-resolved-a-clean-recycle-after-a-reclaimed-halted-episode-files-no-unresolved-and-no-resolved", "a manager whose halted recycle was reclaimed onto it (a fleet-recovered event, no resolved one) and which then recycles cleanly into a successor that reaches ready is settled with no unresolved alert and no resolved event for the new successor, and the earlier recovered record is untouched", [...COMMON, "POST /api/sessions/:id/stop"], async (c) => {
    const h = await halted(c, "wake of the reclaimed lineage", { beforeRecycle: async () => { withholdSessionStart(c); } });
    await bootedWithheld(c, h.b.id);
    c.status("(setup) the halted successor is hard-stopped", await c.api.post(`/api/sessions/${h.b.id}/stop`, { mode: "hard" }), 200);
    await softWait(async () => (await under(c, "recycle_fleet_recovered", h.a.sess.id)).length > 0, { what: "the fleet-recovered event", timeoutMs: 30000 });
    c.eq("(setup) episode A was reclaimed: one recovered event, no resolved one, no unresolved one, and the predecessor is live with no successor", [(await under(c, "recycle_fleet_recovered", h.a.sess.id)).length, (await under(c, "recycle_fleet_resolved,recycle_fleet_unresolved", h.a.sess.id)).length, (await rowOf(c, h.a.sess.id))?.processState, (await c.api.get("/api/sessions")).json.filter((s) => s.recycledFrom === h.a.sess.id).length], [1, 0, "live", 0]);
    unplant(c);
    c.eq("(setup) the planted trigger is removed", triggerCount(c), 0);
    const again = (await h.a.orch.call("recycle_me", { continuationPrompt: "successor: a clean recycle after the reclaim" })).data;
    c.eq("(setup) the second recycle is accepted without a halt", [again.error ?? null, again.halted ?? null], [null, null]);
    const b2 = await nextOf(c, h.a.sess.id);
    c.check("(setup) the second successor is a new session", b2.id !== h.b.id);
    await bootedWithheld(c, b2.id);
    c.eq("the second successor's SessionStart hook is accepted", (await ready(c, b2)).status, 200);
    c.check("the predecessor is stopped by its settle", await exited(c, h.a.sess.id));
    c.eq("no unresolved or resolved event names the new successor and the earlier recovered record is still the only one", [(await under(c, "recycle_fleet_unresolved", h.a.sess.id)).filter((e) => e.detail?.deadSuccessorId === b2.id).length, (await under(c, "recycle_fleet_resolved", h.a.sess.id)).length, (await under(c, "recycle_fleet_recovered", h.a.sess.id)).length, settleMarker(c, h.a.sess.id)], [0, 0, 1, null]);
  }),

  own("db-recycle-resolved-an-unresolved-alert-naming-an-unrelated-successor-is-not-resolved-by-a-clean-recycle", "a manager whose log holds an unresolved alert naming a successor it never had, and which then recycles cleanly into a real successor that reaches ready, gets no resolved event; the control, the same alert naming the real successor, gets exactly one", [...COMMON], async (c) => {
    const a = await c.manager();
    const decoy = `${a.sess.id}-decoy-successor`;
    planted(c, a, "judge-decoy-unresolved", { deadSuccessorId: decoy, oldStillLive: true, reason: "timeout", halted: false });
    c.eq("(setup) the decoy alert is the only fleet event under the manager", (await under(c, "recycle_fleet_unresolved,recycle_fleet_resolved,recycle_fleet_recovered", a.sess.id)).map((e) => [e.kind, e.detail?.deadSuccessorId]), [["recycle_fleet_unresolved", decoy]]);
    const res = (await a.orch.call("recycle_me", { continuationPrompt: "successor: decoy alert" })).data;
    c.eq("(setup) the recycle is accepted", res.error ?? null, null);
    const b = await nextOf(c, a.sess.id);
    c.check("the predecessor is stopped by its settle once the successor is ready", await exited(c, a.sess.id));
    c.eq("no resolved event exists and the decoy alert is untouched", [(await under(c, "recycle_fleet_resolved", a.sess.id)).length, (await under(c, "recycle_fleet_unresolved", a.sess.id)).map((e) => e.detail?.deadSuccessorId), (await rowOf(c, b.id))?.recycledFrom], [0, [decoy], a.sess.id]);
  }),

  own("db-recycle-resolved-an-unresolved-alert-naming-the-real-successor-is-resolved-by-a-clean-recycle", "the control of the decoy scenario: a manager whose log holds an unresolved alert naming its real successor, which then reaches ready, gets exactly one resolved event naming it", [...COMMON], async (c) => {
    const a = await c.manager();
    withholdSessionStart(c);
    const res = (await a.orch.call("recycle_me", { continuationPrompt: "successor: alert names the real successor" })).data;
    c.eq("(setup) the recycle is accepted", res.error ?? null, null);
    const b = await nextOf(c, a.sess.id);
    await bootedWithheld(c, b.id);
    planted(c, a, "judge-real-unresolved", { deadSuccessorId: b.id, oldStillLive: true, reason: "timeout", halted: false });
    c.eq("(setup) the alert naming the real successor is the only fleet event", (await under(c, "recycle_fleet_unresolved,recycle_fleet_resolved,recycle_fleet_recovered", a.sess.id)).map((e) => [e.kind, e.detail?.deadSuccessorId]), [["recycle_fleet_unresolved", b.id]]);
    c.eq("the successor's SessionStart hook is accepted", (await ready(c, b)).status, 200);
    c.check("the predecessor is stopped by its settle", await exited(c, a.sess.id));
    const resolved = await under(c, "recycle_fleet_resolved", a.sess.id);
    c.eq("exactly one resolved event names the successor", [resolved.length, resolved[0]?.detail], [1, { successorId: b.id }]);
  }),

  own("db-recycle-resolved-a-stranded-across-restart-record-naming-the-real-successor-is-not-an-open-alert", "a manager whose log holds a stranded-across-restart record naming the successor it then really has (the other event kind the open-alert read selects, same detail key as an unresolved alert), and which recycles cleanly into that successor and reaches ready, gets no resolved event: only an unresolved alert is an open alert", [...COMMON], async (c) => {
    const a = await c.manager();
    withholdSessionStart(c);
    const res = (await a.orch.call("recycle_me", { continuationPrompt: "successor: stranded record names the real successor" })).data;
    c.eq("(setup) the recycle is accepted", res.error ?? null, null);
    const b = await nextOf(c, a.sess.id);
    await bootedWithheld(c, b.id);
    planted(c, a, "judge-real-stranded", { deadSuccessorId: b.id }, "recycle_fleet_stranded_across_restart");
    c.eq("(setup) the stranded record naming the real successor is the only fleet event, and no unresolved alert exists", [(await under(c, "recycle_fleet_stranded_across_restart,recycle_fleet_resolved,recycle_fleet_recovered", a.sess.id)).map((e) => [e.kind, e.detail?.deadSuccessorId]), (await under(c, "recycle_fleet_unresolved", a.sess.id)).length], [[["recycle_fleet_stranded_across_restart", b.id]], 0]);
    c.eq("the successor's SessionStart hook is accepted", (await ready(c, b)).status, 200);
    c.check("the predecessor is stopped by its settle", await exited(c, a.sess.id));
    c.eq("no resolved event exists and the stranded record is untouched", [(await under(c, "recycle_fleet_resolved", a.sess.id)).length, (await under(c, "recycle_fleet_stranded_across_restart", a.sess.id)).length], [0, 1]);
  }),

  S("db-recycle-resolved-a-halted-successor-resumed-after-a-crash-with-its-alert-still-open-files-one-resolved-when-it-is-ready-again", "a halted recycle whose successor was silent past the watch's timeout (one unresolved alert, the halted watch asleep) and then reached ready, with the daemon killed before anything resolved the alert, files exactly one resolved event naming the successor once the restarted daemon has resumed it and it is ready again, and reclaims nothing", [...COMMON, "GET /api/orchestration/events"], async (c) => {
    const h = await halted(c, "wake of the crash-resumed lineage", { beforeRecycle: async () => {} });
    const lift = withholdSessionStart(c);
    await bootedWithheld(c, h.b.id);
    await softWait(async () => (await under(c, "recycle_fleet_unresolved", h.a.sess.id)).length > 0, { what: "the unresolved alert", timeoutMs: 30000 });
    c.eq("(setup) one unresolved alert names the successor", (await under(c, "recycle_fleet_unresolved", h.a.sess.id)).map((e) => e.detail?.deadSuccessorId), [h.b.id]);
    c.eq("the successor's SessionStart hook, carrying the engine's own session id, is accepted", (await ready(c, h.b, c.bootOf(h.b.id).engineSessionId)).status, 200);
    c.check("(setup) the successor is ready and its engine session id is captured", await softWait(async () => { const r = await rowOf(c, h.b.id); return r?.reachedReadyAt && r?.engineSessionId; }, { what: "the successor ready", timeoutMs: 30000 }));
    c.eq("(setup) nothing is resolved yet: the halted watch is asleep", (await under(c, "recycle_fleet_resolved", h.a.sess.id)).length, 0);
    lift();
    c.daemon.extraEnv.LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS = "60000";
    await c.daemon.crashAndRestart();
    await softWait(async () => (await under(c, "recycle_fleet_resolved", h.a.sess.id)).length > 0, { what: "the resolved event after the restart", timeoutMs: 60000 });
    const resolved = await under(c, "recycle_fleet_resolved", h.a.sess.id);
    c.eq("exactly one resolved event is filed under the predecessor naming the successor", [resolved.length, resolved[0]?.detail], [1, { successorId: h.b.id }]);
    const b = await rowOf(c, h.b.id);
    c.eq("both the predecessor and the successor were resumed and are live, and no fleet was reclaimed", [(await rowOf(c, h.a.sess.id))?.processState, b?.processState, (await under(c, "recycle_fleet_recovered", h.a.sess.id)).length], ["live", "live", 0]);
  }, { own: true, env: KNOBS }),
];
