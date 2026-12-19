// B1 park round 3, review sections K of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts parkWorker, parkSelf, resumeWorkerForManager, resumeForWake and killAllWorkers):
// K1 a stop of a parked worker ends the park and a later park really parks; K3b/K7/K12 the park's own wake (bounded default, not an earlier wake_me, deleted alone by a human resume); K4 concurrent resumes; K13 the park_me wake maximum;
// K5 the dropped-wake manager notice (PLANTED: the worker's worktree directory is deleted by the scenario, no product route removes it under a parked worker); K9 the kill route retires a parked worker; K10 the pause deferral; K11 the merge-in-flight deferral; K5b a dead parked row releases its task (PLANTED: the scenario deletes the engine transcript).
// K2b (a predecessor with a recycle successor is never parked) IS mapped (round 5), through the order the round 4 reason ruled out: recycle W into W2, stop W2, a human resume of W (gateway/server.ts:7110 passes allowSuperseded, which skips the superseded refusal at service.ts:5215; the task claim passes because the stopped W2 is not live, :5279), then worker_park W, which has no successor check (parkRefusal :12667-12682). At W's exit isWorkerParked reads false through the successor clause (db.ts:9837), so W is archived and its task released. The round 4 note that only a worker_park inside the predecessor's hard stop could reach the state was wrong.
// NOT mapped, with the reason (round 4):
// K11a (a spawn or recycle in flight defers the park wake): inFlightSpawnTaskIds is only populated for a spawn the claim predicate admitted (service.ts:3500-3512), which needs no live and no parked holder on the task; a resume of a stopped worker is refused while it is set (:3528), and a park needs a live worker (:12670), so a parked worker and a spawn in flight on the same task cannot coexist; a recycle of a parked worker is refused first (:17845). Rust unit test, card 60b192b7.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, fixture, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { idleWorker, wake } from "../lib/idle.mjs";
import { successorOf } from "../lib/recycle.mjs";
import { archived, awaited, eventsFor, ignoreCtrlC, rowOf, sameEngineFacts, stateOf, stopAndWait, wakesOf } from "../lib/park.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_WAKE_INTERVAL_MS: "5000" };
const CAP = (n) => ({ config: { orchestration: { maxConcurrentWorkers: n } } });
const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString();
const exitedRow = async (c, mgr, id) => waitFor(async () => (await rowOf(mgr, id))?.processState === "exited", { what: `worker ${id} process gone`, timeoutMs: 30000 });
const firedOf = async (c, id) => ((await c.api.get("/api/orchestration/events?kinds=wake_fired")).json ?? []).filter((e) => e.managerSessionId === id).length;
const droppedEventsOf = async (c, id) => ((await c.api.get("/api/orchestration/events?kinds=wake_dropped")).json ?? []).filter((e) => e.managerSessionId === id);
const droppedOf = async (c, id) => (await droppedEventsOf(c, id)).length;
/** A later wake on a live session whose firing proves a wake tick ran after the park wake was due. */
const anchorWake = async (c, w, wakeAt, note) => {
  const t = w.mcp ? await w.mcp("loom-tasks") : c.mcp(w.sess, "loom-tasks");
  if (!w.mcp) await t.init();
  const r = await t.call("wake_me", { wakeAt, note });
  c.check(`(setup) ${note}: the anchor wake is scheduled`, !r.isError, JSON.stringify(r.data));
};
const held = async (c, mgr, id) => [(await rowOf(mgr, id))?.processState, (await rowOf(mgr, id))?.parked, await archived(c, id), c.bootCount(id), (await eventsFor(c, id, "worker_unparked")).length, await droppedOf(c, id), (await wakesOf(c, id)).map((x) => x.id)];

export default [
  S("worker-stop-of-a-parked-worker-ends-the-park-and-after-worker-resume-a-later-park-really-parks", "worker_stop of a parked worker retires it, ends the park and cancels its wake, worker_resume brings it back live and not parked, and a later worker_park parks it again with a new wake and a second worker_parked event", ["worker_park", "worker_stop", "worker_resume", "worker_list", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k1"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): park, stop, resume, park");
    const first = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    c.check("(setup) the worker is parked", first.data?.parked === true, JSON.stringify(first.data));
    await exitedRow(c, mgr, w.id);
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    c.eq("the stop of the parked worker retired it, left no park wake and the park event stays the only one", [stopped.isError, (await eventsFor(c, w.id, "worker_retired")).length, (await wakesOf(c, w.id)).length, (await eventsFor(c, w.id, "worker_parked")).length], [false, 1, 0, 1]);
    const boots = c.bootCount(w.id);
    const resumed = await mgr.orch.call("worker_resume", { workerSessionId: w.id });
    await c.bootAfter(w.id, boots, { timeoutMs: 20000 });
    c.eq("worker_resume of the parked-then-stopped worker resumed it, retired and not parked, and the row reads live and not parked", [resumed.isError, resumed.data?.resumed, resumed.data?.wasParked, resumed.data?.wasRetired, (await rowOf(mgr, w.id))?.processState, (await rowOf(mgr, w.id))?.parked], [false, true, false, true, "live", false]);
    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the resumed worker idle", timeoutMs: 40000 });
    const again = await mgr.orch.call("worker_park", { workerSessionId: w.id, minutes: 1000 });
    await exitedRow(c, mgr, w.id);
    const row = await rowOf(mgr, w.id);
    c.eq("a later park really parks: not alreadyParked, a new wake that the row reports, two worker_parked events and the process gone", [again.isError, Object.keys(again.data).sort(), again.data.wakeId !== first.data.wakeId, row?.parked, row?.parkedWakeAt === again.data.wakeAt, (await eventsFor(c, w.id, "worker_parked")).length, row?.processState], [false, ["parked", "wakeAt", "wakeId", "workerSessionId"], true, true, true, 2, "exited"]);
  }, { own: true, env: ENV }),

  S("worker-park-without-a-window-files-the-bounded-day-wake-the-row-reports-the-parks-own-wake-and-a-human-resume-deletes-only-that-wake", "worker_park with no window files a wake just under 24 hours out, worker_list parkedWakeAt is that wake and not the earlier wake_me the worker filed, and the human POST resume of the parked worker unparks it, deletes the park's wake and leaves the wake_me", ["worker_park", "wake_me", "worker_list", "POST /api/sessions/:id/resume", "GET /api/sessions/:id/wakes"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k3"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): park without a window");
    const earlier = await wake(c, w, "judge earlier wake_me");
    const before = await wakesOf(c, w.id);
    c.eq("(setup) the worker holds only its wake_me", before.map((x) => x.note), ["judge earlier wake_me"]);
    const parked = await mgr.orch.call("worker_park", { workerSessionId: w.id });
    const hours = (new Date(parked.data?.wakeAt).getTime() - Date.now()) / 3600000;
    c.eq("a park with no window is a park whose wake lies just under 24 hours out", [parked.isError, parked.data?.parked, hours > 23 && hours <= 24], [false, true, true]);
    await exitedRow(c, mgr, w.id);
    const row = await rowOf(mgr, w.id);
    c.eq("the row reports the park's own wake, which is not the earlier wake_me", [row?.parkedWakeAt === parked.data.wakeAt, row?.parkedWakeAt !== earlier.wakeAt, (await wakesOf(c, w.id)).length], [true, true, 2]);

    const boots = c.bootCount(w.id);
    c.status("the human resume route accepts the parked worker", await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
    await c.bootAfter(w.id, boots, { timeoutMs: 30000 });
    await waitFor(async () => (await eventsFor(c, w.id, "worker_unparked")).length === 1, { what: "the park ended by the human resume", timeoutMs: 20000 });
    c.eq("the human resume unparked the worker, deleted the park's wake and left the wake_me", [(await rowOf(mgr, w.id))?.parked, (await rowOf(mgr, w.id))?.processState, (await wakesOf(c, w.id)).map((x) => x.id)], [false, "live", before.map((x) => x.id)]);
  }, { own: true, env: ENV }),

  S("worker-resume-called-concurrently-on-one-stopped-worker-resumes-it-once-and-refuses-the-rest-already-live", "five concurrent worker_resume calls on the same stopped worker answer resumed exactly once and refuse the other four already-live, whole, boot one engine and deliver exactly one resume nudge", ["worker_resume", "worker_stop", "worker_list"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k4"), CAP(8)));
    const w = await idleWorker(c, mgr, "feat(judge): concurrent resume");
    await stopAndWait(c, mgr, w);
    const boots = c.bootCount(w.id);
    const calls = await Promise.all([1, 2, 3, 4, 5].map(() => mgr.orch.call("worker_resume", { workerSessionId: w.id })));
    await c.bootAfter(w.id, boots, { timeoutMs: 20000 });
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("your manager resumed you after a stop")), { what: "the resume nudge reaching the engine", timeoutMs: 40000 });
    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the resumed worker idle", timeoutMs: 40000 });
    const refused = calls.filter((r) => r.data?.resumed === false);
    c.eq("exactly one call resumed and the other four are refused already-live, whole", [calls.filter((r) => r.data?.resumed === true).length, refused.map((r) => [r.isError, r.data])], [1, Array(4).fill([false, { resumed: false, refused: true, reason: "already-live", message: "that worker is already live" }])]);
    c.eq("one engine boot and one resume nudge followed", [c.bootCount(w.id) - boots, c.promptsOf(w.id).filter((p) => p.includes("your manager resumed you after a stop")).length], [1, 1]);
  }, { own: true, env: ENV }),

  S("worker-park-me-at-the-pending-wake-maximum-is-refused-too-many-wakes-and-schedules-nothing", "a worker's park_me while it holds ten pending wakes is refused too-many-wakes, whole, and files no wake, no park and no event, and with one wake cancelled the same park_me schedules its park", ["park_me", "wake_me", "wake_cancel", "GET /api/sessions/:id/wakes"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k13"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): park_me at the wake maximum");
    const tasks = await w.mcp("loom-tasks");
    for (let i = 0; i < 10; i++) c.check(`(setup) wake ${i + 1} of ten is scheduled`, !(await tasks.call("wake_me", { minutes: 600 + i, note: `judge wake ${i}` })).isError);
    const state = await stateOf(c, mgr, w.id);
    const orch = await w.mcp();
    const r = await orch.call("park_me", { minutes: 1000 });
    c.eq("park_me at the maximum is refused too-many-wakes, whole, and changes nothing", [r.isError, r.data, await stateOf(c, mgr, w.id)], [false, { parkScheduled: false, refused: true, reason: "too-many-wakes", message: "the worker already has the maximum number of pending wakes; cancel one (wake_cancel) before parking, since a park always files its own wake" }, state]);
    c.check("(setup) one wake is cancelled", !(await tasks.call("wake_cancel", { wakeId: (await wakesOf(c, w.id))[0].id })).isError);
    const ok = await orch.call("park_me", { minutes: 1000 });
    c.eq("(control) with a wake cancelled the same park_me schedules its park", [ok.isError, ok.data?.parkScheduled], [false, true]);
  }, { own: true, env: ENV }),

  S("worker-park-wake-that-cannot-resume-is-dropped-with-a-manager-notice-and-the-worker-stays-parked", "PLANTED: after the parked worker's worktree directory is deleted its due wake is dropped (one wake_dropped event, the wake gone) and the manager receives one park-wake-dropped notice naming the worker and its task, while the worker stays parked, exited and unarchived", ["worker_park", "GET /api/orchestration/events", "GET /api/sessions/:id/wakes"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k5"), CAP(4)));
    const p = await idleWorker(c, mgr, "feat(judge): wake that cannot resume");
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, wakeAt: inSeconds(40) });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    await exitedRow(c, mgr, p.id);
    fs.rmSync(p.worktreePath, { recursive: true, force: true });
    c.check("(setup) PLANTED: the parked worker's worktree directory is gone", !fs.existsSync(p.worktreePath));
    await waitFor(async () => (await droppedOf(c, p.id)) >= 1, { what: "the wake dropped", timeoutMs: 120000 });
    await awaited(c, "the drop notice reached the manager", waitFor(() => c.promptsOf(mgr.sess.id).some((x) => x.includes("[loom:park-wake-dropped]")), { what: "the drop notice reaching the manager", timeoutMs: 40000 }));
    const notices = c.promptsOf(mgr.sess.id).filter((x) => x.includes(`[loom:park-wake-dropped] parked worker ${p.id}`));
    c.eq("one park-wake-dropped notice names the worker and its task, and says the wake is gone and the worker still parked", [notices.length, notices[0]?.includes(`(task ${p.task.id}) could not be resumed at its timed wake (`), notices[0]?.includes("); the wake is gone and the worker is still parked. Fix the cause and worker_unpark it, or worker_stop it.")], [1, true, true]);
    const row = await rowOf(mgr, p.id);
    c.eq("the wake was dropped once and is gone, and the worker is still parked, exited and unarchived", [await droppedOf(c, p.id), (await wakesOf(c, p.id)).length, row?.parked, row?.processState, await archived(c, p.id)], [1, 0, true, "exited", false]);
  }, { own: true, env: ENV }),

  S("worker-park-wake-is-deferred-by-a-latched-global-pause-and-by-the-managers-own-pause-and-released-by-unpausing", "a due park wake under a global pause and then under the parent manager's own pause stays deferred (kept as the same wake, worker parked, exited and not booted, no wake dropped) across a later tick, and unpausing lets the next tick resume the same engine session", ["worker_park", "POST /api/orchestration/pause", "POST /api/orchestration/resume", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k10"), CAP(6)));
    const p = await idleWorker(c, mgr, "feat(judge): park wake under a pause");
    const twin = await idleWorker(c, mgr, "feat(judge): tick anchor of the pause");
    const engineId = (await c.sessionRow(p.id))?.engineSessionId;
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, wakeAt: inSeconds(40) });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", {}); await c.api.post("/api/orchestration/resume", { scope: mgr.sess.id }); });
    c.status("(setup) the global pause is latched", await c.api.post("/api/orchestration/pause", {}), 200);
    const due = new Date(parked.data.wakeAt).getTime();
    await anchorWake(c, twin, new Date(due + 12000).toISOString(), "judge anchor one");
    await anchorWake(c, twin, new Date(due + 45000).toISOString(), "judge anchor two");
    await exitedRow(c, mgr, p.id);
    const boots = c.bootCount(p.id);
    const wakeId = parked.data.wakeId;
    await waitFor(async () => (await firedOf(c, twin.id)) >= 1, { what: "a tick after the park wake was due, under the global pause", timeoutMs: 120000 });
    c.eq("under the global pause the due park wake is deferred: parked, exited, unarchived, not booted, not unparked, not dropped, same wake kept", await held(c, mgr, p.id), ["exited", true, false, boots, 0, 0, [wakeId]]);
    c.status("(setup) the manager's own pause is latched", await c.api.post("/api/orchestration/pause", { scope: mgr.sess.id }), 200);
    c.status("(setup) the global pause is lifted", await c.api.post("/api/orchestration/resume", {}), 200);
    c.eq("(setup) only the manager's own pause is latched now and exactly one anchor wake has fired, so the switch to leg two happened before anchor two", [(await c.api.get("/api/orchestration/status")).json?.pausedScopes, await firedOf(c, twin.id)], [[mgr.sess.id], 1]);
    await waitFor(async () => (await firedOf(c, twin.id)) >= 2, { what: "a tick after the park wake was due, under the manager's own pause", timeoutMs: 120000 });
    c.eq("under the manager's own pause the due park wake is deferred too", await held(c, mgr, p.id), ["exited", true, false, boots, 0, 0, [wakeId]]);
    c.status("(setup) the manager's own pause is lifted", await c.api.post("/api/orchestration/resume", { scope: mgr.sess.id }), 200);
    await waitFor(async () => (await eventsFor(c, p.id, "worker_unparked")).length === 1, { what: "the released wake unparking the worker", timeoutMs: 60000 });
    const boot = await c.bootAfter(p.id, boots, { timeoutMs: 30000 });
    c.eq("unpausing released it: the same engine session is resumed and the wake is consumed", [...(await sameEngineFacts(c, p.id, boot)), (await wakesOf(c, p.id)).length], [engineId, engineId, false, engineId, 0]);
  }, { own: true, env: ENV }),

  S("worker-kill-route-retires-a-parked-worker-cancels-its-wake-and-no-later-unpause-or-tick-resumes-it", "POST /api/orchestration/kill answers the number of live workers it stopped, retires the parked worker too (one worker_retired event, its wake cancelled) and after the pause is lifted and a later tick has run the parked worker is still not booted", ["POST /api/orchestration/kill", "POST /api/orchestration/resume", "worker_park", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k9"), CAP(6)));
    const p = await idleWorker(c, mgr, "feat(judge): parked at the kill");
    const l = await idleWorker(c, mgr, "feat(judge): live at the kill");
    const parked = await mgr.orch.call("worker_park", { workerSessionId: p.id, wakeAt: inSeconds(40) });
    c.check("(setup) the worker is parked with its wake", parked.data?.parked === true && (await wakesOf(c, p.id)).length === 1, JSON.stringify(parked.data));
    await exitedRow(c, mgr, p.id);
    const boots = c.bootCount(p.id);
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", {}); });
    const killed = await c.api.post("/api/orchestration/kill", {});
    c.eq("the kill route answers 200 and counts only the live worker it stopped", [killed.status, killed.json], [200, { stopped: 1 }]);
    await waitFor(() => archived(c, l.id), { what: "the live worker stopped and archived", timeoutMs: 30000 }).catch(() => null);
    c.eq("the parked worker is retired and its park wake is gone, and the live worker was stopped and archived", [(await eventsFor(c, p.id, "worker_retired")).length, (await wakesOf(c, p.id)).length, await archived(c, l.id)], [1, 0, true]);
    c.status("(setup) the pause is lifted", await c.api.post("/api/orchestration/resume", {}), 200);
    await anchorWake(c, mgr, new Date(new Date(parked.data.wakeAt).getTime() + 12000).toISOString(), "judge tick anchor after the kill");
    await waitFor(async () => (await firedOf(c, mgr.sess.id)) >= 1, { what: "a tick after the old park wake was due", timeoutMs: 120000 });
    c.eq("after the unpause and a tick past the old wake the parked worker was not booted and not unparked", [c.bootCount(p.id), (await eventsFor(c, p.id, "worker_unparked")).length, (await eventsFor(c, p.id, "worker_retired")).length], [boots, 0, 1]);
  }, { own: true, env: ENV }),

  S("worker-wake-filed-inside-a-stop-window-is-refused-at-its-due-time-because-the-worker-is-retired", "a wake filed through the worker's own wake_me while its engine still ignores the graceful stop survives the stop's wake cancellation, and when it falls due the retired worker is not resumed: one wake_dropped event, the wake gone, no engine boot", ["worker_stop", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kb"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): wake filed inside the stop window");
    const twin = await idleWorker(c, mgr, "feat(judge): tick anchor of the stop window");
    await ignoreCtrlC(c, w.id);
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    c.check("(setup) the stop is accepted", !stopped.isError, JSON.stringify(stopped.data));
    await waitFor(() => c.eventsOf(w.id).some((e) => e.ev === "sigint-ignored"), { what: "the engine refusing the graceful stop", timeoutMs: 30000 });
    const filed = await (await w.mcp("loom-tasks")).call("wake_me", { wakeAt: inSeconds(40), note: "judge wake after the stop" });
    c.check("(setup) the wake is accepted while the stop is still escalating", !filed.isError && !!filed.data?.wakeAt, JSON.stringify(filed.data));
    const boots = c.bootCount(w.id);
    await anchorWake(c, twin, new Date(new Date(filed.data.wakeAt).getTime() + 12000).toISOString(), "judge tick anchor of the stop window");
    await awaited(c, "the anchor wake fired, so a tick ran after the stopped worker's wake was due", waitFor(async () => (await firedOf(c, twin.id)) >= 1, { what: "a tick after the wake was due", timeoutMs: 120000 }));
    c.eq("the due wake of the retired worker was dropped once, is gone, and the worker was not booted again", [await droppedOf(c, w.id), (await wakesOf(c, w.id)).length, c.bootCount(w.id), (await eventsFor(c, w.id, "worker_retired")).length], [1, 0, boots, 1]);
    c.eq("the dropped wake names the retirement as its reason (TS worker-park-and-resume.mjs:199-201)", (await droppedEventsOf(c, w.id)).map((e) => /administratively retired/.test(String(e.detail?.reason ?? ""))), [true]);
  }, { own: true, env: { ...ENV, LOOM_GRACEFUL_KILL_MS: "15000" } }),

  S("worker-park-wake-is-deferred-while-the-parked-workers-merge-is-in-flight-and-nothing-is-dropped", "while worker_merge_confirm of a parked worker holds its gate, the worker's due park wake is deferred: the same wake is kept, the worker stays parked, exited and not booted, and no wake is dropped", ["worker_park", "worker_merge", "worker_merge_confirm", "wake_me", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c, 0);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command, maxConcurrentWorkers: 6 }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const twin = await idleWorker(c, f.mgr, "feat(judge): tick anchor of the merge");
    const w = await idleWorker(c, f.mgr, "feat(judge): parked while merging");
    c.commitIn(w.worktreePath, "park-merge.txt", "x\n", "feat(judge): parked while merging work");
    const parked = await f.mgr.orch.call("worker_park", { workerSessionId: w.id, wakeAt: inSeconds(75) });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    await exitedRow(c, f.mgr, w.id);
    c.check("(setup) the parked worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
    pending = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
    pending.catch(() => null);
    await waitFor(async () => (await c.sessionRow(w.id))?.pendingMerge?.state === "running", { what: "the merge op running on the worker's row", timeoutMs: 25000 });
    c.check("(setup) the merge is in flight before the park wake is due", Date.now() < new Date(parked.data.wakeAt).getTime() - 8000);
    await anchorWake(c, twin, new Date(new Date(parked.data.wakeAt).getTime() + 12000).toISOString(), "judge tick anchor of the merge");
    const boots = c.bootCount(w.id);
    await waitFor(async () => (await firedOf(c, twin.id)) >= 1, { what: "a tick after the park wake was due, with the merge held", timeoutMs: 120000 });
    c.eq("the due park wake was deferred by the merge in flight: parked, exited, unarchived, not booted, not unparked, not dropped, same wake kept", await held(c, f.mgr, w.id), ["exited", true, false, boots, 0, 0, [parked.data.wakeId]]);
  }, { own: true, env: ENV }),

  S("a-parked-worker-whose-engine-transcript-is-gone-is-dead-and-no-longer-holds-its-task-so-a-spawn-on-it-is-accepted", "PLANTED: while a worker is parked a spawn on its task is refused naming it; after the scenario deletes the parked worker's engine transcript (no product route removes it) a human resume fails on it and marks the row resumability dead, the park no longer holds the task and the same spawn is accepted", ["worker_park", "worker_spawn", "POST /api/sessions/:id/resume", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k5b"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): parked then dead");
    const engineId = (await c.sessionRow(w.id))?.engineSessionId;
    const parked = await mgr.orch.call("worker_park", { workerSessionId: w.id, wakeAt: inSeconds(12 * 3600) });
    c.check("(setup) the worker is parked", parked.data?.parked === true, JSON.stringify(parked.data));
    await exitedRow(c, mgr, w.id);
    const spawn = () => mgr.orch.call("worker_spawn", { kickoffPrompt: "judge kickoff", agentId: w.agent.id, taskId: w.task.id.slice(0, 8) });
    const refusal = (r) => r.data?.error ?? (r.isError ? JSON.stringify(r.data) : "");
    c.eq("(control) while the transcript exists the spawn is refused by the parked holder", refusal(await spawn()), `worker_spawn taskId '${w.task.id}' has a PARKED worker (${w.id}); worker_unpark or worker_stop it first`);
    const root = path.join(c.daemon.sandboxHome, ".claude", "projects");
    const files = fs.readdirSync(root).map((d) => path.join(root, d, `${engineId}.jsonl`)).filter((f) => fs.existsSync(f));
    c.eq("(setup) the parked worker's engine transcript exists exactly once", files.length, 1);
    fs.rmSync(files[0], { force: true });
    const resumed = await c.api.post(`/api/sessions/${w.id}/resume`, {});
    c.check("(setup) the human resume of the parked worker fails on the missing transcript", resumed.status >= 400 && /no longer resumable/.test(JSON.stringify(resumed.json)), `${resumed.status} ${JSON.stringify(resumed.json)}`);
    await awaited(c, "the failed resume marked the row with the missing transcript dead", waitFor(async () => (await c.sessionRow(w.id))?.resumability === "dead", { what: "the parked row reading resumability dead", timeoutMs: 60000 }));
    const after = await spawn();
    c.check("the spawn on the dead parked worker's task is accepted: no refusal, no error and a new worker session came back", !/PARKED/.test(refusal(after)) && !after.isError && !after.data?.error && typeof after.data?.workerSessionId === "string" && after.data.workerSessionId !== w.id, JSON.stringify(after.data).slice(0, 300));
  }, { own: true, env: ENV }),

  S("a-recycled-predecessor-resumed-by-a-human-and-then-parked-is-never-read-as-parked-and-its-task-is-released", "the opposite order to the recycle refusal: worker_recycle W gives W2, W2 is stopped, a human resume brings W back (the successor does not hold the task while stopped), worker_park W is accepted, and at its exit W is archived and not parked (the successor clause of the park epoch), so worker_list does not show it parked and a spawn on the task is accepted", ["worker_recycle", "worker_stop", "worker_park", "worker_spawn", "worker_list", "POST /api/sessions/:id/resume", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("k2b"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): recycled then parked");
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "continue the judge task" })).data;
    const next = recycled?.newWorkerSessionId;
    c.check("(setup) the worker was recycled into a successor", typeof next === "string" && next !== w.id, JSON.stringify(recycled).slice(0, 300));
    await successorOf(c, w.id);
    await c.idle(next);
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: next });
    c.check("(setup) the successor is stopped", !stopped.isError, JSON.stringify(stopped.data).slice(0, 200));
    await waitFor(() => archived(c, next), { what: "the stopped successor archived", timeoutMs: 30000 });
    const resumed = await c.api.post(`/api/sessions/${w.id}/resume`, {});
    c.status("(setup) the human resume of the recycled predecessor is accepted", resumed, 200);
    await c.idle(w.id);
    const parked = await mgr.orch.call("worker_park", { workerSessionId: w.id, wakeAt: inSeconds(12 * 3600) });
    c.check("(setup) the park of the predecessor with a successor is accepted", parked.data?.parked === true, JSON.stringify(parked.data));
    await waitFor(async () => (await archived(c, w.id)) || (await c.sessionRow(w.id))?.processState === "exited", { what: "the predecessor's process gone after the park", timeoutMs: 30000 });
    c.eq("the predecessor is never read as parked: archived at its exit and not parked in the fleet view", [(await rowOf(mgr, w.id))?.parked ?? false, await archived(c, w.id)], [false, true]);
    const spawned = await mgr.orch.call("worker_spawn", { kickoffPrompt: "judge kickoff", agentId: w.agent.id, taskId: w.task.id.slice(0, 8) });
    c.check("the park no longer holds the task: a spawn on it is accepted and creates a worker", !spawned.isError && !spawned.data?.error && typeof spawned.data?.workerSessionId === "string" && ![w.id, next].includes(spawned.data.workerSessionId), JSON.stringify(spawned.data).slice(0, 300));
  }, { own: true, env: ENV }),
];
