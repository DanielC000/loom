// Card 717ac173: resume() never brings a worker into a folder (or a card) that another worker holds, keeps the wake it
// refuses, and never reads an unreadable worktree as a missing one. Real git, fake pty, throwaway homes only.
// Run: 1) build daemon, 2) node test/resume-holds.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { makeWorld, check, exitCode, finishAndExit, refusal, arrives, randomUUID, waitUntil } from "./_pause-restart-fixture.mjs";
import { later, exited, transcript, watcher, wakes, dropped, pendingWakes, told, byOwner, byManager, die, second, park, pair, deny, restartUnreadable, EventTriggerService, fireWebhookTarget } from "./_resume-holds-fixture.mjs";

// ── (1) a PARKED holder: no path starts A beside it, and B stays usable ──
{
  const { w, A, B } = await pair();
  await park(w, B.id);
  let notices = 0; // counted at the send itself, which a tick makes before it returns
  const send = w.svc.enqueueDurableNudge.bind(w.svc);
  w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
    if (text.includes("[loom:resume-held]")) notices++;
    return send(to, role, text, ...rest);
  };
  const wd = watcher(w);
  wd.tick();
  check("(1) the watcher does not start A while B is parked", !w.host.isAlive(A.id));
  check("(1) the watcher spends no attempt on it", !w.db.listEventsForWorker(A.id).some((e) => e.kind === "session_resume_attempt"));
  wd.tick();
  check("(1) B is the newer of the two, so the manager is told nothing", notices === 0, notices);
  const hand = await refusal(() => byOwner(w, A.id));
  check("(1) the owner's resume of A is refused, naming B", hand.includes(B.id) && !w.host.isAlive(A.id), hand);
  const mine = await byManager(w, A.id);
  check("(1) the manager's worker_resume of A is refused, naming B", mine.startsWith("task-claimed") && mine.includes(B.id), mine);
  const viaWake = await refusal(() => w.svc.resolveWakeDeliveryTarget(A.id));
  check("(1) a webhook/trigger/poll wake of A is refused", viaWake.includes(B.id) && !w.host.isAlive(A.id), viaWake);
  const companion = await refusal(() => w.svc.resumeSessionAsCompanion(A.id));
  check("(1) a companion resume of A is refused", companion.includes(B.id), companion);
  await wakes(w).tick(later());
  check("(1) B's own park wake brings B back", w.host.isAlive(B.id) && dropped(w, B.id).length === 0, dropped(w, B.id));
}

// ── (2) a LIVE holder: A's own wake is kept, and fires once B is gone ──
{
  const { w, A, B } = await pair({ aWake: true });
  const ws = wakes(w);
  await ws.tick(later());
  check("(2) A's wake does not start A while B is live", !w.host.isAlive(A.id));
  check("(2) the wake is kept, not dropped", pendingWakes(w, A.id) === 1 && dropped(w, A.id).length === 0, dropped(w, A.id));
  // The manager stops B with its work unmerged: B still took the card over, so nothing automatic brings A back.
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  await ws.tick(later());
  check("(2) with B stopped the wake still does not start A", !w.host.isAlive(A.id));
  await arrives("(2) A's note", () => told(w, "A-NOTE") >= 1);
  check("(2) the wake is gone and its note went to the manager once", pendingWakes(w, A.id) === 0 && told(w, "A-NOTE") === 1, told(w, "A-NOTE"));
}

// ── (3) a refusal that passes keeps a wake on the plain path too ──
for (const [name, apply, undo] of [
  ["a spawn in flight", (w, A) => w.svc.inFlightSpawnTaskIds.add(A.taskId)],
  ["a merge in flight", (w, A) => { w.svc.mergeInFlightOpIdForTask = (t) => (t === A.taskId ? "op-1" : undefined); }],
  ["a removal of its worktree in flight", (w) => { w.svc.worktreeRemovalInFlight = () => true; }],
]) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  apply(w, A);
  await wakes(w).tick(later());
  check(`(3) ${name}: A's wake is kept`, !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 1 && dropped(w, A.id).length === 0, dropped(w, A.id));
}

// ── (4) a refusal that is final hands the wake's note to the manager ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  fs.rmSync(A.worktreePath, { recursive: true, force: true });
  await wakes(w).tick(later());
  check("(4) a removed worktree drops the wake", pendingWakes(w, A.id) === 0 && dropped(w, A.id).length === 1);
  await arrives("(4) the dropped note", () => told(w, "[loom:wake-dropped]") >= 1);
  check("(4) and its note reaches the manager in words", told(w, "[loom:wake-dropped]") === 1 && w.queued("mgr-a").includes("A-NOTE"), w.queued("mgr-a").slice(-400));
}

// ── (5) an unreadable worktree is not a missing one: nothing is marked ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  const undo = deny(A.worktreePath);
  let owner, mine;
  try {
    owner = await refusal(() => byOwner(w, A.id));
    mine = await byManager(w, A.id);
    watcher(w).tick();
    await wakes(w).tick(later());
  } finally { undo(); }
  check("(5) the owner's resume says it could not be read", /could not be read/.test(owner), owner);
  check("(5) the manager's resume says so too", /^worktree-unreadable/.test(mine), mine);
  check("(5) the row is not marked dead", w.db.getSession(A.id).resumability !== "dead", w.db.getSession(A.id).resumability);
  check("(5) the watcher spends no attempt", !w.db.listEventsForWorker(A.id).some((e) => e.kind === "session_resume_attempt"));
  check("(5) the wake is kept", pendingWakes(w, A.id) === 1 && dropped(w, A.id).length === 0, dropped(w, A.id));
  byOwner(w, A.id);
  check("(5) CONTROL readable again, the same resume works", w.host.isAlive(A.id));
}

// ── (6) a read that fails refuses ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  const real = w.db.isWorkerParked.bind(w.db);
  const B = await second(w, A.taskId);
  await w.stopProcess(B.id);
  w.db.isWorkerParked = (id) => { if (id === B.id) throw new Error("SQLITE_BUSY"); return real(id); };
  const why = await refusal(() => byOwner(w, A.id));
  check("(6) a holder check that cannot read refuses, even the owner", /could not check/.test(why) && !w.host.isAlive(A.id), why);
  w.db.isWorkerParked = real;
  byOwner(w, A.id);
  check("(6) CONTROL with the read back and B only exited, the owner may resume A", w.host.isAlive(A.id));
}

/** Two waiting workers on one card: the only way there is two rows both live when the daemon went down. */
async function twoWaiting() {
  const w = await makeWorld();
  const older = await w.worker("a", "a");
  await w.stopProcess(older.id);
  const newer = await second(w, older.taskId);
  w.svc.resume(newer.id); // no-op: already live
  // The older one comes back beside it, as the holes above allowed.
  w.db.setProcessState(newer.id, "exited");
  const alive = w.host.isAlive.bind(w.host);
  w.host.isAlive = (id) => (id === newer.id ? false : alive(id));
  w.svc.resume(older.id, { allowSuperseded: true, atBoot: true }); // not by hand: the newer one still has the card
  w.host.isAlive = alive;
  w.db.setProcessState(newer.id, "live");
  check("setup: both are live on one card", w.host.isAlive(older.id) && w.host.isAlive(newer.id));
  return { w, older, newer };
}

// ── (7) of two that wait, the NEWEST comes back and the older one's input goes to the manager ──
for (const olderFirst of [true, false]) {
  const tag = `(7 ${olderFirst ? "older listed first" : "newer listed first"})`;
  const { w, older, newer } = await twoWaiting();
  w.host.enqueueStdin(older.id, "busy", "system"); // older is mid-turn, so the next one is held for it
  w.host.enqueueStdin(older.id, "OLDER-OWED", "system", undefined, undefined, "agent");
  restartUnreadable(w, { path: "intent", snapshot: true });
  const list = JSON.parse(w.db.getMeta("deferred_resumes"));
  check(`${tag} setup: both wait`, list.some((e) => e.sessionId === older.id) && list.some((e) => e.sessionId === newer.id), list.map((e) => e.sessionId));
  list.sort((x) => (x.sessionId === (olderFirst ? older.id : newer.id) ? -1 : 1));
  w.db.setMeta("deferred_resumes", JSON.stringify(list));
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await w.svc.retryDeferredResumesOnce();
  await w.svc.retryDeferredResumesOnce();
  check(`${tag} the newer one is back, the older is not`, w.host.isAlive(newer.id) && !w.host.isAlive(older.id), { newer: w.host.isAlive(newer.id), older: w.host.isAlive(older.id) });
  check(`${tag} the older one no longer waits`, !w.svc.isWaitingResume(older.id));
  await arrives(`${tag} the input`, () => told(w, "OLDER-OWED") >= 1);
  check(`${tag} its input reached the manager in words`, told(w, "OLDER-OWED") === 1, told(w, "OLDER-OWED"));
}

// ── (8) two that wait and cannot be ordered: nobody starts, the manager is told once ──
{
  const { w, older, newer } = await twoWaiting();
  w.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id IN (?, ?)").run(new Date().toISOString(), older.id, newer.id);
  restartUnreadable(w, { path: "intent" });
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await w.svc.retryDeferredResumesOnce();
  await w.svc.retryDeferredResumesOnce();
  await arrives("(8) both notices", () => told(w, "[loom:resume-held]") >= 2);
  check("(8) neither is started", !w.host.isAlive(older.id) && !w.host.isAlive(newer.id));
  check("(8) both stay listed", w.svc.isWaitingResume(older.id) && w.svc.isWaitingResume(newer.id));
  check("(8) the manager is told once per refused worker", told(w, "[loom:resume-held]") === 2, told(w, "[loom:resume-held]"));
}

// ── (9) the retry does not start a waiting worker beside a parked one ──
{
  const { w, A, B } = await pair();
  await park(w, B.id);
  const real = w.db.isWorkerParked.bind(w.db);
  w.db.isWorkerParked = (id) => (id === B.id ? false : real(id));
  byOwner(w, A.id); // the state the hole left behind
  w.db.isWorkerParked = real;
  restartUnreadable(w);
  check("(9) setup: A waits", w.svc.isWaitingResume(A.id));
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await w.svc.retryDeferredResumesOnce();
  check("(9) A is not started beside parked B", !w.host.isAlive(A.id) && w.db.isWorkerParked(B.id));
  check("(9) and A stays listed", w.svc.isWaitingResume(A.id));
}

// ── (10) a plain restart with ten healthy workers refuses nobody ──
for (const bootPath of ["crash", "intent"]) {
  const w = await makeWorld();
  const live = [];
  for (let i = 0; i < 8; i++) live.push(await w.worker("a", `plain-${i}`));
  const dead = await w.worker("a", "respawned");
  await die(w, dead.id);
  live.push(await second(w, dead.taskId));
  live.push(await w.worker("a", "tenth"));
  check(`(10 ${bootPath}) setup: ten live`, live.filter((s) => w.host.isAlive(s.id)).length === 10);
  w.restart({ path: bootPath });
  const back = live.filter((s) => w.host.isAlive(s.id)).length;
  check(`(10 ${bootPath}) all ten are back`, back === 10, { back });
  check(`(10 ${bootPath}) nobody was refused`, told(w, "[loom:resume-held]") === 0 && !w.host.isAlive(dead.id));
}

// ── (11) a fork and its source share a folder: both come back from a restart, neither joins the other later ──
{
  const w = await makeWorld();
  const src = await w.worker("a", "a");
  w.db.setBusy(src.id, false);
  const fork = w.svc.forkSession(src.id);
  w.db.incrementTurnSeq(fork.id);
  transcript(src.worktreePath, w.db.getSession(fork.id).engineSessionId);
  w.restart({ path: "intent" });
  check("(11) a restart brings back the source and its fork", w.host.isAlive(src.id) && w.host.isAlive(fork.id), { src: w.host.isAlive(src.id), fork: w.host.isAlive(fork.id) });
  await w.stopProcess(src.id);
  const why = await refusal(() => byOwner(w, src.id));
  check("(11) nor does the live fork hold the folder against its source later", why === "" && w.host.isAlive(src.id), why);
}

// ── (12) rows that name the main checkout share no folder by naming it ──
{
  const w = await makeWorld();
  const one = await w.worker("a", "one");
  const two = await w.worker("a", "two");
  await die(w, one.id);
  for (const id of [one.id, two.id]) w.db.db.prepare("UPDATE sessions SET cwd = ?, worktree_path = NULL WHERE id = ?").run(w.repo, id);
  transcript(w.repo, one.engineSessionId ?? w.db.getSession(one.id).engineSessionId);
  const why = await refusal(() => byOwner(w, one.id));
  check("(12) a live worker on another card in the main checkout holds nothing", why === "" && w.host.isAlive(one.id) && w.host.isAlive(two.id), why);
}

// ── (13) a worker held back at boot: the manager is told, and gets what the restart carried for it ──
{
  const { w, A, B } = await pair();
  await park(w, B.id);
  const real = w.db.isWorkerParked.bind(w.db);
  w.db.isWorkerParked = (id) => (id === B.id ? false : real(id));
  byOwner(w, A.id); // A and parked B on one card: a state from before this rule
  w.db.isWorkerParked = real;
  // The first send finds the manager not yet resumed and is redriven: count what a session ACCEPTED, not what was tried.
  const taken = [];
  const beforeResume = () => {
    const send = w.host.enqueueStdin.bind(w.host);
    w.host.enqueueStdin = (id, text, ...rest) => { const r = send(id, text, ...rest); if (id === "mgr-a" && r.deliveryState !== "dropped") taken.push(text); return r; };
  };
  w.restart({ path: "intent", pending: { [A.id]: ["OWED-TO-A"] }, beforeResume });
  const owed = () => taken.filter((t) => t.includes("OWED-TO-A")).length;
  await arrives("(13) the input", () => owed() >= 1);
  await arrives("(13) the notice", () => taken.some((t) => t.includes("[loom:resume-held]")));
  check("(13) A stays down and its input went to the manager once", !w.host.isAlive(A.id) && owed() === 1, owed());
}

// ── (14) a webhook or event trigger that may not resume hands its payload to the manager ──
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
  const { w, A, B } = await pair();
  await park(w, B.id);
  const sent = [];
  const why = await refusal(() => fire(w, A, (id, role, text) => sent.push([id, text])));
  check(`(14 ${source}) the fire is refused`, why.includes(B.id) && !w.host.isAlive(A.id), why);
  const got = sent.filter(([id, text]) => id === "mgr-a" && text.startsWith("[loom:wake-refused]"));
  check(`(14 ${source}) and its payload is handed to the manager once`, got.length === 1 && got[0][1].includes(source === "webhook" ? "WEBHOOK-PAYLOAD" : "merge_done"), sent);
}

await finishAndExit(exitCode());
