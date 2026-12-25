// The owner's pause survives a daemon restart (card b4256302): what boot starts, what it holds, and the lift.
// Covers the two boot paths over a fake pty; not the real daemon entry point.
import {
  makeWorld, check, exitCode, refusal, arrives, SessionService, OrchestrationControl, randomUUID,
} from "./_pause-restart-fixture.mjs";
import { finishAndExit } from "./_tmp-fixture.mjs";

process.env.LOOM_SUPERVISED = "1"; // requestDaemonRestart refuses outright when unsupervised

const ids = (list) => [...list].sort();
const sinceOf = (w) => w.control.standingPauses()[0]?.since;
const count = (text, needle) => text.split(needle).length - 1;

// ── global pause, crash path: held, then lifted, then resumed by the manager ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  const fresh = await w.worker("a", "first prompt never landed", { turns: 0 });
  const parked = await w.worker("a", "parked");
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: parked.id, taskId: parked.taskId, kind: "worker_parked", detail: {} });
  await w.stopProcess(parked.id);
  w.control.pause("global");
  const since = sinceOf(w);
  w.svc.messageWorker("mgr-a", live.id, "DIRECTION-BEFORE-RESTART");
  const r = w.restart({ path: "crash" });

  check("crash: the pause stands after the restart, dated from the owner's pause", w.control.isPaused("mgr-a") && sinceOf(w) === since, w.control.standingPauses());
  check("crash: the manager is resumed", w.host.isAlive("mgr-a"), r);
  check("crash: no worker process is started", [live, fresh, parked].every((s) => !w.host.isAlive(s.id)), r);
  check("crash: the two running workers are reported held", ids(r.heldByPause).join() === ids([live.id, fresh.id]).join(), r.heldByPause);
  check("crash: held workers are not archived, so worker_list shows them", [live, fresh].every((s) => !w.db.getSession(s.id).archivedAt && w.db.listWorkers("mgr-a").some((x) => x.id === s.id)));
  check("crash: a held worker says why, and not to resume it yet", /do not resume it until the pause is lifted/.test(w.svc.pauseHoldReason(live.id) ?? ""), w.svc.pauseHoldReason(live.id));
  check("crash: a parked worker stays parked, not held", !w.db.isWorkerPauseHeld(parked.id) && w.db.isWorkerParked(parked.id));
  await arrives("crash: the pause-standing note", () => w.queued("mgr-a").includes("[loom:pause-standing]"));
  const standing = w.queued("mgr-a");
  check("crash: the manager is told the pause stands, its age and who is held", standing.includes("[loom:pause-standing]") && standing.includes(since) && / ago/.test(standing) && standing.includes(live.id), standing);
  check("crash: nothing says lifted while it stands", !standing.includes("[loom:pause-lifted]"), standing);
  const held = w.svc.messageWorker("mgr-a", live.id, "DIRECTION-WHILE-HELD");
  check("crash: direction to a held worker is queued, not dropped", held.deliveryState !== "dropped" && !held.delivered, held);
  check("crash: a wake target that is held is refused", /orchestration is paused/.test(await refusal(() => w.svc.resolveWakeDeliveryTarget(live.id))) && !w.host.isAlive(live.id));
  const restartAnswer = await w.svc.requestDaemonRestart("mgr-a", "test", {
    buildDeps: { runStep: async () => ({ code: 0, out: "" }) }, isSupervisorAlive: async () => ({ alive: true }), exit: () => {},
    mergeDangerGraceMs: 50, armHardShutdownWatchdog: () => ({ disarm() {} }),
  });
  check("crash: daemon_restart is not refused and names the pause", restartAnswer.restarting === true && /owner's pause stands/.test(restartAnswer.standingPause ?? "") && /HELD/.test(restartAnswer.standingPause ?? ""), restartAnswer);

  // Lift.
  w.control.resume("global");
  await arrives("lift: the notice", () => w.queued("mgr-a").includes("[loom:pause-lifted]"));
  const lifted = w.queued("mgr-a");
  check("lift: nothing restarts by itself", [live, fresh, parked].every((s) => !w.host.isAlive(s.id)));
  check("lift: the notice names both held workers", lifted.includes(live.id) && lifted.includes(fresh.id), lifted);
  check("lift: it flags only the worker whose first prompt left no trace",
    lifted.includes(`session ${fresh.id}) never got its first prompt`) && !lifted.includes(`session ${live.id}`), lifted);
  check("lift: the held reason now says to resume it", /worker_resume it/.test(w.svc.pauseHoldReason(live.id) ?? ""), w.svc.pauseHoldReason(live.id));
  w.svc.notifyPauseLifted();
  check("lift: a second pass tells nobody again", w.events("worker_pause_lift_notified").length === 2 && count(w.queued("mgr-a"), "[loom:pause-lifted]") === 1);

  w.svc.resume(live.id);
  const got = w.queued(live.id);
  check("resume: the held worker is up in its worktree", w.host.isAlive(live.id) && w.db.getSession(live.id).worktreePath === live.worktreePath && w.db.getSession(live.id).branch === live.branch);
  check("resume: it gets the direction sent before the restart and while held", got.includes("DIRECTION-BEFORE-RESTART") && got.includes("DIRECTION-WHILE-HELD"), got);
  check("resume: the hold is over", !w.db.isWorkerPauseHeld(live.id) && w.svc.pauseHoldReason(live.id) === undefined);
  const why = await refusal(() => w.svc.resume(fresh.id));
  check("resume: a worker whose first prompt never landed is refused aloud, not started empty", /transcript missing/.test(why) && !w.host.isAlive(fresh.id), why);
  w.db.close();
}

// ── global pause, intent path, with input queued in the intent ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  w.control.pause("global");
  const r = w.restart({ path: "intent", pending: { [live.id]: ["QUEUED-AT-SHUTDOWN"] } });
  check("intent: manager resumed, worker held", w.host.isAlive("mgr-a") && !w.host.isAlive(live.id) && r.heldByPause.join() === live.id, r);
  check("intent: the held worker is not counted as resumed or failed", !r.resumed.includes(live.id) && !r.failed.includes(live.id), r);
  w.restart({ path: "crash" }); // the queued input has to be durable, not only in this daemon's memory
  w.control.resume("global");
  w.svc.resume(live.id);
  check("intent: input queued at shutdown reaches the worker after the lift, across another restart", w.queued(live.id).includes("QUEUED-AT-SHUTDOWN"), w.queued(live.id));
  w.db.close();
}

// ── one fleet paused, the other running: both paths ──
for (const path of ["crash", "intent"]) {
  const w = await makeWorld(["a", "b"]);
  const wa = await w.worker("a", "a");
  const wb = await w.worker("b", "b");
  w.control.pause("mgr-a");
  const r = w.restart({ path });
  check(`${path}, one fleet: both managers resume`, w.host.isAlive("mgr-a") && w.host.isAlive("mgr-b"), r);
  check(`${path}, one fleet: the paused fleet's worker is held`, !w.host.isAlive(wa.id) && r.heldByPause.join() === wa.id, r);
  check(`${path}, one fleet: the other fleet's worker comes back`, w.host.isAlive(wb.id) && !w.db.isWorkerPauseHeld(wb.id), r);
  await arrives(`${path}, one fleet: the pause-standing note`, () => w.queued("mgr-a").includes("[loom:pause-standing]"));
  check(`${path}, one fleet: only the paused manager is told`, w.queued("mgr-a").includes("[loom:pause-standing]") && !w.queued("mgr-b").includes("[loom:pause-standing]"));
  w.db.close();
}

// ── lifted just before the daemon died: the next boot tells the manager, once ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  w.control.pause("global");
  w.restart({ path: "crash" });
  const r = w.restart({ path: "intent", beforeResume: () => w.control.resume("global") });
  check("lift then restart: the held worker is still not started", !w.host.isAlive(live.id), r);
  check("lift then restart: told exactly once", w.events("worker_pause_lift_notified").length === 1 && count(w.queued("mgr-a"), "[loom:pause-lifted]") === 1, w.queued("mgr-a"));
  w.restart({ path: "crash" });
  check("lift then two restarts: still told only once", w.events("worker_pause_lift_notified").length === 1);
  w.db.close();
}

// ── the manager cannot be resumed: the worker is still held and findable ──
for (const path of ["crash", "intent"]) {
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  w.control.pause("global");
  w.db.setEngineSessionId("mgr-a", "eng-gone");
  w.restart({ path });
  check(`${path}, unresumable manager: it stays down and the worker is held`, !w.host.isAlive("mgr-a") && !w.host.isAlive(live.id) && w.db.listPauseHeldWorkers().some((s) => s.id === live.id));
  w.db.close();
}

// ── kill-all: bars the workers, and a later kill-all also bars held ones ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  await w.svc.killAllWorkers();
  w.restart({ path: "crash" });
  check("kill-all: the global pause stands after the restart", w.control.isGloballyPaused());
  check("kill-all: the killed worker is barred, not held", !w.host.isAlive(live.id) && !w.db.isWorkerPauseHeld(live.id) && w.db.isWorkerRetirementActive(live.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  w.control.pause("global");
  w.restart({ path: "crash" });
  w.control.resume("global");
  await w.svc.killAllWorkers();
  check("kill-all after a hold: the held worker is barred", w.db.isWorkerRetirementActive(live.id) && !w.db.isWorkerPauseHeld(live.id));
  w.db.close();
}

// ── a recycled manager keeps its held worker; a successor joins the stored pause ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live");
  w.control.pause("mgr-a");
  w.restart({ path: "crash" });
  const old = w.db.getSession("mgr-a");
  w.db.insertSession({ ...old, id: "mgr-a2", recycledFrom: "mgr-a", processState: "exited", gen: 1 });
  w.db.reparentLiveWorkers("mgr-a", "mgr-a2");
  check("recycle: the held worker moves to the successor", w.db.getSession(live.id).parentSessionId === "mgr-a2");
  const db = w.openDb();
  const control = new OrchestrationControl();
  new SessionService(db, w.host, control, {});
  check("recycle: the successor's place in the pause is on disk", control.isPaused("mgr-a2") && control.pausedScopes().join() === "mgr-a2", control.pausedScopes());
  db.close();
  w.db.close();
}

await finishAndExit(exitCode());
