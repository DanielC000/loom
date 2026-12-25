// Card 4f72d214: a worker that nobody resumes by hand stays down when its card is held, done, gone or moved, and a
// refusal loses nothing. Real git, fake pty, throwaway homes only.
// Run: 1) build daemon, 2) node test/resume-card-states.mjs
import { makeWorld, check, exitCode, finishAndExit, refusal, arrives } from "./_pause-restart-fixture.mjs";
import { later, exited, watcher, wakes, dropped, pendingWakes, told, byOwner, byManager, die, park, restartUnreadable, EventTriggerService, fireWebhookTarget } from "./_resume-holds-fixture.mjs";

const { resolveConfig, columnKeyForRole } = await import("../../shared/dist/index.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const terminalOf = (w, projectId) => columnKeyForRole(resolveConfig(w.db.getProject(projectId).config).kanbanColumns, "terminal");
const hold = (w, A) => w.db.updateTask(A.taskId, { held: true });
const finish = (w, A) => w.db.updateTask(A.taskId, { columnKey: terminalOf(w, A.projectId) });
/** state → [apply it to A's card, what every refusal and warning says of it, can it pass?] */
const STATES = {
  held: [hold, "on hold", true],
  done: [finish, "is finished", false],
  gone: [(w, A) => w.db.deleteTask(A.taskId), "is gone", false],
  "moved repo": [(w, A) => w.db.updateTask(A.taskId, { repoKey: "other" }), "another repository", false],
};

/** Let a worker of `worker()` end its turn, so that it can be parked. */
const idle = (w, A) => w.host.deliverHook(A.id, { hook_event_name: "Stop", session_id: A.engineSessionId });
/** Counts the held notices at the send itself. */
function countHeld(w) {
  const sent = [];
  const send = w.svc.enqueueDurableNudge.bind(w.svc);
  w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
    if (text.includes("[loom:resume-held]")) sent.push(text);
    return send(to, role, text, ...rest);
  };
  return sent;
}
const attempts = (w, id) => w.db.listEventsForWorker(id).filter((e) => e.kind === "session_resume_attempt").length;
const dead = async (w, tag, note) => {
  const A = await w.worker("a", tag);
  if (note) wakes(w).schedule(A.id, { delaySeconds: 60, note });
  await die(w, A.id);
  return A;
};
const parked = async (w, tag) => {
  const A = await w.worker("a", tag);
  idle(w, A);
  await park(w, A.id);
  return A;
};

// ── (1) every automatic route and the card: nothing starts, nothing is lost ──
for (const [state, [apply, says, passes]] of Object.entries(STATES)) {
  const tag = `(1 ${state})`;
  const w = await makeWorld();
  const own = await dead(w, "own", "OWN-NOTE");
  const byPark = await parked(w, "park");
  const other = await dead(w, "other");
  for (const A of [own, byPark, other]) apply(w, A);
  const notices = countHeld(w);

  await wakes(w).tick(later());
  check(`${tag} own wake: not started`, !w.host.isAlive(own.id));
  check(`${tag} park wake: not started`, !w.host.isAlive(byPark.id));
  if (passes) {
    check(`${tag} own wake: kept`, pendingWakes(w, own.id) === 1 && dropped(w, own.id).length === 0, dropped(w, own.id));
    check(`${tag} park wake: kept`, pendingWakes(w, byPark.id) === 1 && dropped(w, byPark.id).length === 0, dropped(w, byPark.id));
  } else {
    check(`${tag} own wake: dropped`, pendingWakes(w, own.id) === 0 && dropped(w, own.id).length === 1, dropped(w, own.id));
    check(`${tag} park wake: dropped`, pendingWakes(w, byPark.id) === 0 && dropped(w, byPark.id).length === 1, dropped(w, byPark.id));
    await arrives(`${tag} own note`, () => told(w, "OWN-NOTE") >= 1);
  }
  watcher(w).tick();
  check(`${tag} crash watcher: not started, no attempt spent`, !w.host.isAlive(other.id) && attempts(w, other.id) === 0, attempts(w, other.id));
  watcher(w).tick();
  check(`${tag} the manager is told once of the refused worker`, notices.filter((t) => t.includes(other.id)).length === 1, notices);
  const viaWake = await refusal(() => w.svc.resolveWakeDeliveryTarget(other.id));
  check(`${tag} webhook/trigger/poll: refused`, viaWake.includes(says) && !w.host.isAlive(other.id), viaWake);
  const companion = await refusal(() => w.svc.resumeSessionAsCompanion(other.id));
  check(`${tag} companion: refused`, companion.includes(says) && !w.host.isAlive(other.id), companion);

  if (state === "held") {
    const mine = await byManager(w, other.id);
    check(`${tag} worker_resume: refused`, mine.startsWith("card-held") && !w.host.isAlive(other.id), mine);
    const unparked = await byManager(w, byPark.id, "unpark");
    check(`${tag} worker_unpark: refused`, unparked.startsWith("card-held") && !w.host.isAlive(byPark.id), unparked);
    w.db.updateTask(own.taskId, { held: false });
    await wakes(w).tick(later());
    check(`${tag} the hold lifted: the kept wake starts it`, w.host.isAlive(own.id) && pendingWakes(w, own.id) === 0);
    let owner = {};
    const refused = await refusal(() => { owner = byOwner(w, other.id); });
    check(`${tag} the owner is not refused`, refused === "", refused);
    check(`${tag} the owner may, and is told why it matters`, w.host.isAlive(other.id) && (owner.resumeWarning ?? "").includes(says), owner.resumeWarning);
    check(`${tag} and that its wakes are kept`, /its own wakes are kept/.test(owner.resumeWarning ?? "") && !/will not start it/.test(owner.resumeWarning ?? ""), owner.resumeWarning);
  } else {
    const r = await w.svc.resumeWorkerForManager("mgr-a", other.id, { source: "resume_tool" });
    check(`${tag} worker_resume: may, with the reason`, r.resumed === true && (r.warning ?? "").includes(says), r);
    check(`${tag} worker_resume: says its wakes will not start it`, /its own wakes will not start it again while that is so: resume it by hand again/.test(r.warning ?? ""), r.warning);
    const restored = w.svc.restoreSession(own.id);
    check(`${tag} the owner's restore may, with the reason`, w.host.isAlive(own.id) && (restored.resumeWarning ?? "").includes(says), restored);
    check(`${tag} the owner's restore says so of its wakes`, /will not start it again/.test(restored.resumeWarning ?? ""), restored.resumeWarning);
  }
}

// ── (1b) a card that is held AND finished: the manager's refusal is the hold's, the wake's is the finish's ──
{
  const w = await makeWorld();
  const A = await dead(w, "a", "BOTH-NOTE");
  hold(w, A);
  finish(w, A);
  await wakes(w).tick(later());
  check("(1b) the wake is dropped, not kept for the hold", !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 0 && dropped(w, A.id).length === 1, dropped(w, A.id));
  await arrives("(1b) the note", () => told(w, "BOTH-NOTE") >= 1);
  const mine = await byManager(w, A.id);
  check("(1b) worker_resume is refused for the hold", mine.startsWith("card-held") && !w.host.isAlive(A.id), mine);
}
{
  const w = await makeWorld();
  const A = await dead(w, "a");
  const notices = countHeld(w);
  hold(w, A);
  w.svc.findTaskClaimRefusal(A.id);
  finish(w, A);
  w.svc.findTaskClaimRefusal(A.id);
  check("(1b) held first, finished later: the manager is told of both", notices.length === 2 && notices[1].includes("is finished"), notices);
}

// ── (2) a webhook and an event trigger hand on their payload ──
for (const [source, fire] of [
  ["event trigger", (w, A, send) => new EventTriggerService({
    db: w.db, pty: w.host, control: w.control, resume: (id) => w.svc.resume(id),
    resolveWakeTarget: (id) => w.svc.resolveWakeDeliveryTarget(id), enqueueDurableNudge: send,
  }).fire({ id: "t1", mode: "wake", targetSessionId: A.id, eventKind: "merge_done" }, [])],
  ["webhook", (w, A, send) => fireWebhookTarget({
    db: w.db, pty: w.host, sessions: { resume: (id) => w.svc.resume(id), enqueueDurableNudge: send },
    resolveWakeTarget: (id) => w.svc.resolveWakeDeliveryTarget(id),
  }, { id: "e1", name: "e1", mode: "wake", targetSessionId: A.id }, "WEBHOOK-PAYLOAD", new Date().toISOString())],
]) {
  const w = await makeWorld();
  const A = await dead(w, "a");
  hold(w, A);
  const sent = [];
  const why = await refusal(() => fire(w, A, (id, role, text, taskId, opts) => {
    sent.push([id, text]);
    opts?.onOutcome?.({ dispatched: true });
  }));
  check(`(2 ${source}) refused`, why.includes("on hold") && !w.host.isAlive(A.id), why);
  const got = sent.filter(([id, text]) => id === "mgr-a" && text.startsWith("[loom:wake-refused]"));
  check(`(2 ${source}) its payload goes to the manager once`, got.length === 1 && got[0][1].includes(source === "webhook" ? "WEBHOOK-PAYLOAD" : "merge_done"), sent);
}

// ── (3) a card that cannot be read is not a card that is gone ──
{
  const w = await makeWorld();
  const A = await dead(w, "a", "A-NOTE");
  const real = w.db.getTask.bind(w.db);
  w.db.getTask = (id) => { if (id === A.taskId) throw new Error("disk I/O error"); return real(id); };
  const notices = countHeld(w);
  await wakes(w).tick(later());
  await wakes(w).tick(later());
  check("(3) the manager is told so, once", notices.length === 1 && notices[0].includes("could not be read"), notices);
  check("(3) the wake is kept", !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 1 && dropped(w, A.id).length === 0, dropped(w, A.id));
  const why = await refusal(() => w.svc.resolveWakeDeliveryTarget(A.id));
  check("(3) it says it could not read the card, not that it is gone", why.includes("could not be read") && !why.includes("is gone"), why);
  const mine = await byManager(w, A.id);
  check("(3) the manager is told to try again", mine.startsWith("not-now") && !w.host.isAlive(A.id), mine);
  const owner = await refusal(() => byOwner(w, A.id));
  check("(3) the owner is not stopped by it", owner === "" && w.host.isAlive(A.id), owner);
}
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  const beforeResume = () => {
    const real = w.db.getTask.bind(w.db);
    let failing = true;
    w.db.getTask = (id) => { if (failing && id === A.taskId) throw new Error("disk I/O error"); return real(id); };
    setImmediate(() => { failing = false; });
  };
  w.restart({ path: "intent", beforeResume });
  check("(3) nor is a restart", w.host.isAlive(A.id));
}

// ── (4) what was running comes back, whatever its card says ──
for (const bootPath of ["crash", "intent"]) {
  const w = await makeWorld();
  const held = await w.worker("a", "held");
  const moved = await w.worker("a", "moved");
  const gone = await w.worker("a", "gone");
  hold(w, held);
  STATES["moved repo"][0](w, moved);
  if (bootPath === "intent") STATES.gone[0](w, gone); // the crash boot leaves a deleted card's worker down, as before
  w.restart({ path: bootPath });
  check(`(4 ${bootPath}) held and moved come back`, w.host.isAlive(held.id) && w.host.isAlive(moved.id));
  if (bootPath === "intent") check(`(4 ${bootPath}) gone comes back`, w.host.isAlive(gone.id));
}
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  finish(w, A);
  w.restart({ path: "intent" });
  check("(4) a finished card's worker comes back at a restart-intent resume", w.host.isAlive(A.id));
  const outcome = await w.svc.resumeWorkerInPlace(A.id, A.taskId, "nudge").catch((e) => e.message);
  check("(4) and an in-place resume does not stop it for good", outcome === "resumed" && w.host.isAlive(A.id), outcome);
}

// ── (5) a waiting worker: only a finished card ends its wait ──
for (const [state, apply, starts] of [["done", finish, false], ["held", hold, true]]) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  restartUnreadable(w, { path: "intent" });
  check(`(5 ${state}) setup: A waits`, w.svc.isWaitingResume(A.id));
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  apply(w, A);
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await wakes(w).tick(later());
  check(`(5 ${state}) its wake ${starts ? "starts it" : "does not start it"}`, w.host.isAlive(A.id) === starts);
}
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  const M = await w.worker("a", "merged");
  const C = await w.worker("a", "owed");
  w.host.enqueueStdin(C.id, "busy", "system"); // mid-turn, so the next one is held for it
  w.host.enqueueStdin(C.id, "C-OWED", "system", undefined, undefined, "agent");
  restartUnreadable(w, { path: "intent", snapshot: true });
  finish(w, A);
  finish(w, M);
  finish(w, C);
  w.db.appendEvent({ id: "md-1", ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: M.id, taskId: M.taskId, kind: "merge_done", detail: {} });
  w.svc.resume("mgr-a", { allowSuperseded: true });
  const said = [];
  const send = w.svc.enqueueDurableNudge.bind(w.svc);
  w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
    if (text.includes("no longer waits")) said.push([to, text]);
    return send(to, role, text, ...rest);
  };
  await w.svc.retryDeferredResumesOnce();
  await w.svc.retryDeferredResumesOnce();
  check("(5 retry) neither is started, neither still waits", ![A, M].some((s) => w.host.isAlive(s.id) || w.svc.isWaitingResume(s.id)));
  check("(5 retry) the end of the wait is told once", said.filter(([to, t]) => to === "mgr-a" && t.includes(A.id)).length === 1, said);
  check("(5 retry) a merged worker's is not told", !said.some(([, t]) => t.includes(M.id)), said);
  await arrives("(5 retry) the owed input", () => told(w, "C-OWED") >= 1);
  check("(5 retry) an end the input already told is not told again", told(w, "C-OWED") === 1 && !w.host.isAlive(C.id) && !said.some(([, t]) => t.includes(C.id)), said);
}

// ── (6) what the card check leaves alone ──
{
  const w = await makeWorld();
  const A = await dead(w, "a", "A-NOTE");
  w.db.updateTask(A.taskId, { repoKey: "primary" });
  await wakes(w).tick(later());
  check("(6) a card naming the primary repository has not moved", w.host.isAlive(A.id), dropped(w, A.id));
}
{
  const w = await makeWorld(["a", "b"]);
  const A = await dead(w, "a", "A-NOTE");
  w.db.relocateTask(A.taskId, { projectId: "p-b", columnKey: "backlog", position: 1 });
  await wakes(w).tick(later());
  await arrives("(6) moved project note", () => told(w, "another project") >= 1);
  check("(6) a card moved to another project stops an automatic resume", !w.host.isAlive(A.id), dropped(w, A.id));
}
{
  const w = await makeWorld();
  const A = await dead(w, "a");
  const B = await w.worker("a", "stopped");
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  finish(w, A);
  finish(w, B);
  const notices = countHeld(w);
  w.svc.findTaskClaimRefusal(B.id);
  check("(6) a stopped (retired) worker on a finished card is not reported", notices.length === 0, notices);
  w.svc.findTaskClaimRefusal(A.id);
  check("(6) CONTROL one that died on its own is", notices.length === 1, notices);
}

// ── (7) worker_recycle does not start a worker on a held card ──
{
  const w = await makeWorld();
  const recycle = (A) => refusal(() => w.svc.recycleWorker("mgr-a", A.id, "handoff"));
  const stopped = await dead(w, "stopped");
  hold(w, stopped);
  const atEntry = await recycle(stopped);
  check("(7) a stopped worker on a held card is not recycled", atEntry.includes("HELD") && !w.db.hasSuccessor(stopped.id), atEntry);

  // The hold is answered first: "unpark it first" would send the manager into a refusal.
  const resting = await parked(w, "resting");
  hold(w, resting);
  const whileParked = await recycle(resting);
  check("(7) a parked worker on a held card is told of the hold", whileParked.includes("HELD") && !whileParked.includes("PARKED"), whileParked);

  const late = await dead(w, "late");
  const pending = recycle(late); // the entry checks have run; it now waits in its first await
  hold(w, late);
  const afterAwait = await pending;
  check("(7) nor when the hold is set while it waits", afterAwait.includes("HELD") && !w.db.hasSuccessor(late.id)
    && !w.db.listEventsForWorker(late.id).some((e) => e.kind === "recycle_begin"), afterAwait);

  const unreadable = await dead(w, "unreadable");
  const real = w.db.getTask.bind(w.db);
  w.db.getTask = (id) => { if (id === unreadable.taskId) throw new Error("disk I/O error"); return real(id); };
  const doubt = await recycle(unreadable);
  w.db.getTask = real;
  check("(7) a card that cannot be read refuses for now", doubt.includes("could not be read") && !w.db.hasSuccessor(unreadable.id), doubt);

  const running = await w.worker("a", "running");
  hold(w, running);
  const replaced = await recycle(running);
  check("(7) a running worker on a held card may still be replaced", replaced === "" && w.db.hasSuccessor(running.id), replaced);
  const free = await dead(w, "free");
  const freed = await recycle(free);
  check("(7) CONTROL a stopped worker on a free card is recycled", freed === "" && w.db.hasSuccessor(free.id), freed);
}

// ── (8) a successor that fails to start: the manager is not sent to doors the hold has shut ──
for (const [state, apply] of [
  ["held", hold],
  ["unreadable", (w, A) => {
    const real = w.db.getTask.bind(w.db);
    w.db.getTask = (id) => { if (id === A.taskId) throw new Error("disk I/O error"); return real(id); };
  }],
  ["free", () => {}],
]) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  apply(w, A);
  w.host.spawn = () => { throw new Error("no pty"); };
  const server = new OrchestrationMcpRouter(w.db, w.svc).buildServer("mgr-a", "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "resume-card-states", version: "0" });
  await client.connect(clientT);
  const r = JSON.parse((await client.callTool({ name: "worker_recycle", arguments: { workerSessionId: A.id, handoffSummary: "handoff" } })).content[0].text);
  await client.close();
  const way = r.recovery ?? "";
  if (state === "free") check("(8 free) CONTROL the retry is offered", way.includes("safer retry"), r);
  else {
    const why = state === "held" ? "once the owner has lifted the hold" : "once the card can be read";
    check(`(8 ${state}) no retry is offered now`, way.includes(why) && !way.includes("safer retry") && !way.includes("worker_spawn"), r);
  }
}

// ── (9) a park wake with a full cap: the refusal is told, not the cap ──
for (const held of [true, false]) {
  const w = await makeWorld();
  const A = await parked(w, "park");
  w.db.setProjectConfig("p-a", { orchestration: { maxConcurrentWorkers: 1 } });
  await w.worker("a", "takes-the-seat");
  if (held) hold(w, A);
  const notices = [];
  const send = w.svc.enqueueDurableNudge.bind(w.svc);
  w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
    notices.push(text.slice(0, text.indexOf("]") + 1));
    return send(to, role, text, ...rest);
  };
  await wakes(w).tick(later());
  check(`(9 ${held ? "held" : "free"}) the wake is kept`, !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 1, dropped(w, A.id));
  if (held) check("(9 held) the hold is told, not the cap", notices.includes("[loom:resume-held]") && !notices.includes("[loom:park-wake-deferred]"), notices);
  else check("(9 free) CONTROL the cap is told", notices.includes("[loom:park-wake-deferred]"), notices);
}

// ── (10) a worker Loom had given up on: the crash watcher says nothing again, every other route still does ──
{
  const w = await makeWorld();
  const A = await dead(w, "a", "A-NOTE");
  w.db.appendEvent({ id: `abandoned-${A.id}`, ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: A.id, taskId: A.taskId, kind: "session_recovery_abandoned", detail: {} });
  hold(w, A);
  const notices = countHeld(w);
  await wakes(w).tick(later());
  await wakes(w).tick(later());
  check("(10) its own wake is kept", !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 1, dropped(w, A.id));
  check("(10) and the manager is told once that it waits", notices.length === 1 && notices[0].includes("on hold"), notices);
}
{
  const w = await makeWorld();
  const A = await dead(w, "a");
  const file = (kind) => w.db.appendEvent({ id: `${kind}-${A.id}`, ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: A.id, taskId: A.taskId, kind, detail: {} });
  file("session_recovery_abandoned");
  finish(w, A);
  const notices = countHeld(w);
  const why = w.svc.findTaskClaimRefusal(A.id) ?? "";
  check("(10) it is still refused", why.includes("is finished"), why);
  check("(10) and nobody is told again", notices.length === 0, notices);
  file("session_recovered");
  w.svc.findTaskClaimRefusal(A.id);
  check("(10) CONTROL after a recovery the next refusal is told", notices.length === 1, notices);
}

await finishAndExit(exitCode());
