// When a loss counts as told, who is told at a boot, and whose words end it (card 96c8bd32). Fake pty.
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, arrives, randomUUID, reach, reboot, settle, spawnWorker, takeTurn, got, fresh, count, row, alerts, resolved, typedOn,
  SENTINEL, LOST,
} from "./_first-prompt-fixture.mjs";

const lostWorker = async (w, tag) => { const s = await spawnWorker(w, tag); await reach(w, s); await w.stopProcess(s.id); return s; };
const up = (w) => { w.svc.resume("mgr-a"); w.host.deliverHook("mgr-a", { hook_event_name: "SessionStart", session_id: "eng-mgr-a" }); };
const resumeWorker = async (w, id) => { await w.svc.resumeWorkerForManager("mgr-a", id, { source: "resume_tool" }); await settle(w); };
const toManager = (w, id) => w.host.sent.filter(([to, t]) => to === "mgr-a" && t.includes(id)).length;
/** The notice is queued at once and written when the manager's TUI is ready. */
const typed = (w, id) => arrives("the manager is typed the notice", () => { w.host.reconcile(); return typedOn(w.host, "mgr-a", id).length > 0; });

// ── the Companion's message is the owner's direction ──
for (const role of ["assistant", "worker"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, `from ${role}`);
  await reach(w, s, { write: true });
  await reboot(w, { path: "crash" });
  await takeTurn(w, s.id, LOST);
  const now = new Date().toISOString();
  w.db.insertSession({ id: "sender-1", projectId: "p-a", agentId: "am-a", engineSessionId: null, title: null, cwd: w.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, gen: 0 });
  w.svc.messageSessionAsCompanion(s.id, "here is the task", "sender-1");
  await takeTurn(w, s.id, "here is the task");
  check(`message from a ${role} session: ${role === "assistant" ? "ends the loss" : "does not end it"}`, row(w, s.id)?.state === (role === "assistant" ? "ended" : "lost"), row(w, s.id));
  w.db.close();
}

// ── told = the turn that carried the notice was confirmed ──
{
  const w = await makeWorld();
  const s = await lostWorker(w, "idle manager");
  up(w);
  await resumeWorker(w, s.id);
  check("idle manager: the worker's resume sends the manager its notice", toManager(w, s.id) === 1, got(w, "mgr-a"));
  await typed(w, s.id);
  check("idle manager: typed is not yet told",!row(w, s.id).told_at, row(w, s.id));
  await takeTurn(w, "mgr-a", s.id);
  check("idle manager: confirmed is told", !!row(w, s.id).told_at, row(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = await lostWorker(w, "dies unconfirmed");
  up(w);
  await resumeWorker(w, s.id);
  await typed(w, s.id);
  await reboot(w, { path: "crash" });
  check("dies before the confirm: told again", toManager(w, s.id) >= 1, got(w, "mgr-a"));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = await lostWorker(w, "queued notice");
  up(w);
  w.host.live.get("mgr-a").drainHeld = true;
  await resumeWorker(w, s.id);
  await w.stopProcess(s.id);
  await resumeWorker(w, s.id);
  check("queued notice: not told again while it can still be delivered", toManager(w, s.id) === 1 && !row(w, s.id).told_at, { n: toManager(w, s.id), row: row(w, s.id) });
  w.host.live.get("mgr-a").drainHeld = false;
  await takeTurn(w, "mgr-a", s.id);
  check("queued notice: confirmed later is told", !!row(w, s.id).told_at, row(w, s.id));
  w.db.close();
}
// The prompt hook is lost: the hold on a second telling ends with the recipient's completed turn or exit.
for (const ends of ["turn", "exit"]) {
  const w = await makeWorld();
  const s = await lostWorker(w, `hook lost ${ends}`);
  up(w);
  await resumeWorker(w, s.id);
  await typed(w, s.id);
  await w.stopProcess(s.id);
  await resumeWorker(w, s.id);
  check(`hook lost, ${ends}: control, not told twice while the first is unconfirmed`, toManager(w, s.id) === 1, toManager(w, s.id));
  if (ends === "turn") w.host.deliverHook("mgr-a", { hook_event_name: "Stop", session_id: "eng-mgr-a" });
  else { await w.stopProcess("mgr-a"); up(w); }
  check(`hook lost, ${ends}: not told by itself`, !row(w, s.id).told_at, row(w, s.id));
  await w.stopProcess(s.id);
  await resumeWorker(w, s.id);
  check(`hook lost, ${ends}: told once more at the next worker_resume`, toManager(w, s.id) === 2, toManager(w, s.id));
  w.db.close();
}

// ── a usage-limit park that the boot did not resume is judged in the closing pass ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "parked, gone");
  await reach(w, s, { hook: false });
  w.db.setRateLimitedUntil(s.id, new Date(Date.now() + 3600_000).toISOString(), "usage limit");
  await reboot(w, { path: bootPath });
  check(`parked and not resumed, ${bootPath}: control, it is down`, !w.host.isAlive(s.id));
  check(`parked and not resumed, ${bootPath}: judged and told`, row(w, s.id)?.state === "lost" && got(w, "mgr-a").includes(s.id), { row: row(w, s.id), m: got(w, "mgr-a") });
  w.db.close();
}

// ── a session that died on its own before the restart is judged; a deliberately stopped one stays quiet ──
for (const then of ["died", "stopped on purpose"]) {
  const w = await makeWorld();
  const s = await lostWorker(w, then);
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: s.id, taskId: s.taskId, kind: "session_died", detail: { role: "worker" } });
  if (then !== "died") w.svc.recordHumanStop(s.id, "human_stop");
  await reboot(w, { path: "intent" });
  check(`${then}: control, this boot did not take it down`, !w.host.isAlive(s.id));
  if (then === "died") check("died before the restart: judged and told", row(w, s.id)?.state === "lost" && got(w, "mgr-a").includes(s.id), { row: row(w, s.id), m: got(w, "mgr-a") });
  else check("stopped on purpose: stays quiet", row(w, s.id)?.state === "given" && !got(w, "mgr-a").includes(s.id), row(w, s.id));
  w.db.close();
}

// ── a manager that was recycled is still this worker's superior ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "old manager");
  await reach(w, s, { write: true });
  await reboot(w, { path: "crash" });
  await takeTurn(w, s.id, LOST);
  up(w);
  const next = await w.svc.recycleManager("mgr-a", `${SENTINEL} handoff`);
  check("recycled manager: control, the worker moved to the successor", w.db.getSession(s.id).parentSessionId === next.id, w.db.getSession(s.id));
  await new Promise((r) => setTimeout(r, 5));
  w.host.enqueueStdin(s.id, "sent by the one before", "system", undefined, undefined, "agent", undefined, undefined, undefined, "mgr-a");
  await takeTurn(w, s.id, "sent by the one before");
  check("recycled manager: the replaced manager's new message ends the loss", row(w, s.id)?.state === "ended", row(w, s.id));
  w.db.close();
}

// ── the manager dies between the claim and the dispatch ──
{
  const w = await makeWorld();
  const s = await lostWorker(w, "dies before dispatch");
  w.svc.resume("mgr-a");
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  w.host.stop("mgr-a", "hard"); // the notice is claimed and not yet written: its dispatch waits for the MCP client
  await settle(w);
  check("manager gone before dispatch: the owner is told instead", alerts(w, s.id).length === 1 && !!row(w, s.id)?.told_at, { alerts: alerts(w, s.id).length, row: row(w, s.id) });
  w.db.close();
}

// ── a lost predecessor that is recycled has nothing left to tell ──
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  await reach(w, manager, { write: true });
  await reboot(w, { path: "crash" });
  check("lost predecessor: control, filed and alerted", row(w, manager.id)?.state === "lost" && alerts(w, manager.id).length === 1, row(w, manager.id));
  w.host.deliverHook(manager.id, { hook_event_name: "SessionStart", session_id: w.db.getSession(manager.id).engineSessionId });
  await w.svc.recycleManager(manager.id, `${SENTINEL} handoff`);
  check("lost predecessor: recycling it ends the record and the alert", row(w, manager.id)?.state === "ended" && resolved(w, manager.id).length === 1, row(w, manager.id));
  w.db.close();
}

// ── a lost manager gives the Platform Lead a card ──
{
  process.env.LOOM_DEV = "1"; // the dev Lead home is the reserved project inserted here
  const w = await makeWorld();
  w.db.insertProject({ id: "p-home", name: "Loom Platform", repoPath: w.repo, vaultPath: w.repo, config: {}, createdAt: new Date().toISOString(), archivedAt: null, reserved: true });
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  await reach(w, manager, { write: true });
  await reboot(w, { path: "crash" });
  const detail = alerts(w, manager.id)[0]?.detail;
  check("lost manager: the Lead is given a card", !!detail?.leadBoardTaskId && w.db.getTask(detail.leadBoardTaskId)?.projectId === "p-home", detail);
  w.db.close();
}

await finishAndExit(exitCode());
