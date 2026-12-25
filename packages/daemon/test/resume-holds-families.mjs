// Card 717ac173, the second set of rows: fork families, a newer worker that took a card over, folder spellings and
// links, the texts, and where a refusal goes when there is no manager. Real git, fake pty, throwaway homes only.
// Run: 1) build daemon, 2) node test/resume-holds-families.mjs
import fs from "node:fs";
import path from "node:path";
import { makeWorld, check, exitCode, finishAndExit, refusal, arrives, randomUUID } from "./_pause-restart-fixture.mjs";
import { later, exited, transcript, watcher, wakes, dropped, pendingWakes, told, byOwner, byManager, die, second, park, pair, deny, restartUnreadable, projects } from "./_resume-holds-fixture.mjs";

const { buildServer } = await import("../dist/gateway/server.js");
const { handRefusedPayload } = await import("../dist/orchestration/refused-payload.js");
const { adoptCarriedFirstPrompt, judgeFirstPrompt } = await import("../dist/sessions/first-prompt.js");

const alive = (w, ...rows) => rows.map((s) => w.host.isAlive(s.id));
const all = (w, ...rows) => alive(w, ...rows).every(Boolean);
/** A fork of `src`, idle, with its own transcript. */
function fork(w, src) {
  w.db.setBusy(src.id, false);
  const f = w.svc.forkSession(src.id);
  w.db.incrementTurnSeq(f.id);
  transcript(src.worktreePath ?? src.cwd, w.db.getSession(f.id).engineSessionId);
  return w.db.getSession(f.id);
}
const ownerSide = (w, id) => w.db.listEventsForSession(id).filter((e) => e.kind === "fleet_resume_entry_failed");
const sentTo = (w, id, needle) => w.host.sent.filter(([to, t]) => to === id && t.includes(needle)).length;

// ── (F1) one fork family never holds a folder against itself ──
for (const chain of [false, true]) {
  const tag = `(F1 ${chain ? "fork of a fork" : "two forks"})`;
  const w = await makeWorld();
  const src = await w.worker("a", "a");
  const f1 = fork(w, src);
  const f2 = fork(w, chain ? f1 : src);
  w.restart({ path: "intent", pending: { [f1.id]: ["OWED-F1"], [f2.id]: ["OWED-F2"] } });
  check(`${tag} all three are back after a plain restart`, all(w, src, f1, f2), alive(w, src, f1, f2));
  await arrives(`${tag} the input`, () => sentTo(w, f2.id, "OWED-F2") >= 1);
  await die(w, src.id);
  watcher(w).tick();
  check(`${tag} the crashed source comes back beside its live forks`, w.host.isAlive(src.id));
}
{
  const w = await makeWorld();
  const src = await w.worker("a", "a");
  const f1 = fork(w, src);
  const f2 = fork(w, src);
  restartUnreadable(w, { path: "intent", pending: { [f1.id]: ["OWED-F1"] } });
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await w.svc.retryDeferredResumesOnce();
  await w.svc.retryDeferredResumesOnce();
  check("(F1 waiting) every waiting member of the family comes back", all(w, src, f1, f2), { alive: alive(w, src, f1, f2), waits: [src, f1, f2].map((s) => w.svc.isWaitingResume(s.id)) });
}

// ── (F2) a fork whose folder another family holds: the refusal and its input go to the owner's side ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  const f = fork(w, A);
  await w.stopProcess(f.id);
  await die(w, A.id);
  const B = await second(w, A.taskId);
  await park(w, B.id);
  w.db.db.prepare("UPDATE sessions SET process_state = 'live' WHERE id = ?").run(f.id);
  w.restart({ path: "intent", pending: { [f.id]: ["OWED-FORK"] } });
  check("(F2) the fork stays down beside the parked worker of another family", !w.host.isAlive(f.id));
  const events = ownerSide(w, f.id);
  check("(F2) the owner's side is told", events.some((e) => e.detail.reason.includes(B.id)), events.map((e) => e.detail));
  check("(F2) and keeps its input", events.some((e) => (e.detail.undeliveredInput ?? []).includes("OWED-FORK")), events.map((e) => e.detail.undeliveredInput));
}

// ── (N1) a newer worker that took the card over refuses every automatic route, also once it has exited ──
{
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  watcher(w).tick();
  check("(N1) the watcher does not start the older one", !w.host.isAlive(A.id) && !w.db.listEventsForWorker(A.id).some((e) => e.kind === "session_resume_attempt"));
  const viaWake = await refusal(() => w.svc.resolveWakeDeliveryTarget(A.id));
  check("(N1) nor a webhook, trigger or poll job", viaWake.includes(B.id) && !w.host.isAlive(A.id), viaWake);
  const companion = await refusal(() => w.svc.resumeSessionAsCompanion(A.id));
  check("(N1) nor a companion", companion.includes(B.id), companion);
  const r = await w.svc.resumeWorkerForManager("mgr-a", A.id, { source: "resume_tool" });
  check("(N1) the manager may by hand, and is told why it mattered", r.resumed === true && String(r.warning).includes(B.id), r);
}
{
  const { w, A, B } = await pair();
  await die(w, B.id);
  const got = w.svc.resume(A.id, { allowSuperseded: true, by: "owner", origin: "rest", caller: { kind: "human" } });
  check("(N1) the owner may by hand, with the reason", w.host.isAlive(A.id) && String(got.resumeWarning).includes(B.id), got.resumeWarning);
}
// Brought back by hand, the older one holds the card again: its own park wake must still work.
{
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  await byManager(w, A.id);
  w.host.deliverHook(A.id, { hook_event_name: "Stop", session_id: w.db.getSession(A.id).engineSessionId });
  await park(w, A.id);
  await wakes(w).tick(later());
  check("(N2) a hand-resumed older worker's park wake brings it back", w.host.isAlive(A.id) && dropped(w, A.id).length === 0, dropped(w, A.id));
}
// A newer worker that never did a turn took nothing over.
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  const B = await w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: A.taskId, kickoffPrompt: "take over" });
  await w.stopProcess(B.id);
  await wakes(w).tick(later());
  check("(N3) a newer worker with no turn and no confirmed prompt holds nothing back", w.host.isAlive(A.id), dropped(w, A.id));
}
// Running at the shutdown: a restart changes nothing, whatever else took the card meanwhile.
for (const bootPath of ["crash", "intent"]) {
  const { w, A, B } = await pair();
  await w.stopProcess(B.id);
  // Running at the shutdown, and B the newer of the two: a resume by hand here would make A the newer one.
  w.db.db.prepare("UPDATE sessions SET process_state = 'live' WHERE id = ?").run(A.id);
  w.restart({ path: bootPath });
  check(`(N4 ${bootPath}) a worker that was running comes back`, w.host.isAlive(A.id));
}
// ...and so it does through an in-place resume, which stops and starts a worker that is working.
{
  const { w, A, B } = await pair();
  await w.stopProcess(B.id);
  w.svc.resume(A.id, { allowSuperseded: true, atBoot: true });
  w.host.deliverHook(A.id, { hook_event_name: "Stop", session_id: A.engineSessionId });
  w.svc.mcpResumeStopTiming = { pollMs: 20, gracefulPolls: 50, hardPolls: 100, busyWaitMs: 100 };
  let got;
  const thrown = await refusal(async () => { got = await w.svc.resumeWorkerInPlace(A.id, A.taskId, "NUDGE"); });
  check("(N4 in place) a running older worker is restarted in place", got === "resumed" && w.host.isAlive(A.id), thrown || got);
}

// ── (N5) a fork has no card, but a newer worker that took its folder over refuses it too ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  const f = fork(w, A);
  wakes(w).schedule(f.id, { delaySeconds: 60, note: "F-NOTE" });
  await die(w, f.id);
  await die(w, A.id);
  const B = await second(w, A.taskId);
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  await wakes(w).tick(later());
  check("(N5) a fork is not started into a folder a newer worker took over", !w.host.isAlive(f.id) && dropped(w, f.id).some((r) => r.includes(B.id)), dropped(w, f.id));
}

// ── (N6) a refusal that is final is told once, also over restarts, and again after a later take-over ──
{
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  let notices = 0;
  const count = () => { // counted at the send itself, which the tick makes before it returns
    const send = w.svc.enqueueDurableNudge.bind(w.svc);
    w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
      if (text.includes("[loom:resume-held]") && text.includes(A.id)) notices++;
      return send(to, role, text, ...rest);
    };
  };
  count();
  watcher(w).tick();
  check("(N6) the first daemon run tells it", notices === 1, notices);
  await arrives("(N6) the notice", () => told(w, "[loom:resume-held]") >= 1); // stored, so its mark is too
  for (let run = 0; run < 2; run++) {
    w.restart({ path: "intent" });
    count();
    watcher(w).tick();
  }
  check("(N6) two more daemon runs tell nothing further", notices === 1, notices);
  await byManager(w, A.id);
  await die(w, A.id);
  await byManager(w, B.id);
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  watcher(w).tick();
  check("(N6) a later take-over is told again", notices === 2, notices);
}
// The mark is written only with the stored notice: a stop in between must give a second notice, never none.
{
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  watcher(w).tick();
  w.restart({ path: "intent" }); // at once: the notice waits for the manager's tools and is not stored yet
  watcher(w).tick();
  await arrives("(N6 stop) the notice after a stop that came before it was stored", () => told(w, "[loom:resume-held]") >= 1);
}
// A folder that is gone is answered first, so the row can be closed; not while a spawn may be cutting it again.
for (const cutting of [false, true]) {
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  fs.rmSync(A.worktreePath, { recursive: true, force: true });
  if (cutting) w.svc.inFlightSpawnTaskIds.add(A.taskId);
  watcher(w).tick();
  const state = w.db.getSession(A.id).resumability;
  if (cutting) check("(N6 gone) a folder being cut again marks nothing", state !== "dead", state);
  else check("(N6 gone) a folder that is gone closes the row", state === "dead" && !w.host.isAlive(A.id), state);
}

// ── (N7) a resume by hand that does not start takes no card ──
{
  const { w, A, B } = await pair();
  wakes(w).schedule(B.id, { delaySeconds: 60, note: "B-NOTE" });
  await die(w, B.id);
  const real = w.host.spawn.bind(w.host);
  w.host.spawn = (o) => { if (o.sessionId === A.id) throw new Error("spawn failed"); return real(o); };
  const why = await refusal(() => byOwner(w, A.id));
  await wakes(w).tick(later());
  check("(N7) after a failed resume by hand the newer worker's own wake still works", /spawn failed/.test(why) && w.host.isAlive(B.id), { why, dropped: dropped(w, B.id) });
}

// ── (M2) a worker without a manager keeps a dropped wake's note on the owner's side ──
{
  const { w, A, B } = await pair({ aWake: true });
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  w.db.db.prepare("UPDATE sessions SET parent_session_id = NULL WHERE id = ?").run(A.id);
  await wakes(w).tick(later());
  check("(M2) the dropped note is kept", ownerSide(w, A.id).some((e) => (e.detail.undeliveredInput ?? []).includes("A-NOTE")), ownerSide(w, A.id).map((e) => e.detail));
}

// ── (F3) a fork and the recycle successor of its source are one family ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  const f = fork(w, A);
  await die(w, A.id);
  const B = await second(w, A.taskId);
  w.db.db.prepare("UPDATE sessions SET recycled_from = ? WHERE id = ?").run(A.id, B.id);
  w.restart({ path: "intent" });
  check("(F3) both are back after a plain restart", all(w, B, f), alive(w, B, f));
}

// ── (O) what proves that a newer worker did NOT take the card over ──
/** A has ended its turns, has a wake and died. `newer` is B's spawn on the same card. */
async function left() {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  w.db.setReachedReady(A.id);
  wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  return { w, A };
}
async function newer(w, A) {
  const B = await w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: A.taskId, kickoffPrompt: "take over" });
  const eng = randomUUID();
  w.db.setEngineSessionId(B.id, eng);
  transcript(B.worktreePath, eng);
  return B;
}
async function failedLaunch(w, A) {
  const real = w.host.spawn.bind(w.host);
  w.host.spawn = () => { throw new Error("launch failed"); };
  await refusal(() => newer(w, A));
  w.host.spawn = real;
  return w.db.listOtherWorkerFolders(A.id).map((r) => w.db.getSession(r.id)).find((r) => r.taskId === A.taskId);
}
const typed = (w, id, logicalId) => w.svc.handleFirstPrompt(id, { type: "written", logicalIds: [logicalId] });
const lose = (w, id) => judgeFirstPrompt(w.db, w.db.getSession(id), false);
const queueFor = (w, id) => w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: id, taskId: null, kind: "session_message_queued", detail: { msgId: randomUUID(), rootMsgId: randomUUID(), text: "AGAIN", kind: "agent" } });
async function ended(w, B) {
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
}
async function woken(w, A) {
  await wakes(w).tick(later());
  return w.host.isAlive(A.id);
}
{
  const { w, A } = await left();
  await failedLaunch(w, A);
  check("(O1) a newer worker whose launch failed leaves the older one's wake alive", await woken(w, A), dropped(w, A.id));
}
{
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  typed(w, B.id, w.db.getFirstPrompt(B.id).logicalId);
  await ended(w, B);
  check("(O2) typed and never confirmed counts as taken over", !(await woken(w, A)), w.db.getFirstPrompt(B.id));
}
for (const [name, again, takes] of [
  ["lost and typed again", (w, B) => typed(w, B.id, "typed-again"), true],
  ["lost with a repeat still queued", (w, B) => queueFor(w, B.id), true],
  ["lost and only told of the loss", (w, B) => typed(w, B.id, `first-prompt-notice:${w.db.getFirstPrompt(B.id).logicalId}:x`), false],
]) {
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  typed(w, B.id, w.db.getFirstPrompt(B.id).logicalId);
  lose(w, B.id);
  again(w, B);
  await ended(w, B);
  check(`(O3) ${name}: ${takes ? "taken over" : "nothing taken over"}`, (await woken(w, A)) === !takes, w.db.getFirstPrompt(B.id));
}
{
  const { w, A } = await left();
  const B = await newer(w, A);
  typed(w, B.id, "something-else"); // typed before the first prompt ever was
  w.db.setReachedReady(B.id);
  await ended(w, B);
  check("(O3 given) something else typed while the first prompt never was: taken over", !(await woken(w, A)), w.db.getFirstPrompt(B.id));
}
{
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  w.restart({ path: "crash" });
  await ended(w, B);
  check("(O4) a daemon stop between ready and the first typing took nothing over", await woken(w, A), { row: w.db.getFirstPrompt(B.id), dropped: dropped(w, A.id) });
}
{
  const { w, A } = await left();
  const B = await failedLaunch(w, A);
  w.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", A.id);
  w.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2000-01-02T00:00:00.000Z", B.id);
  check("(O5) a row from before readiness was recorded counts as taken over", !(await woken(w, A)), dropped(w, A.id));
}
{
  const { w, A } = await left();
  const B = await failedLaunch(w, A);
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: B.id, taskId: A.taskId, kind: "worker_report", detail: {} });
  check("(O6) a worker that reported took over", !(await woken(w, A)), dropped(w, A.id));
}

// ── (O7) more ways in which a newer worker may have worked ──
{
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  w.svc.handleFirstPrompt(B.id, { type: "confirmed", logicalIds: [], entries: [], typedByPerson: true });
  await die(w, B.id);
  check("(O7 person) a confirmed turn before the first prompt was typed: taken over", !(await woken(w, A)), w.db.getFirstPrompt(B.id));
}
for (const how of ["a crash boot", "a restart that carried it"]) {
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  typed(w, B.id, w.db.getFirstPrompt(B.id).logicalId);
  w.db.db.prepare("UPDATE sessions SET engine_session_id = NULL WHERE id = ?").run(B.id); // no hook ever came
  if (how === "a crash boot") w.restart({ path: "crash" });
  else {
    adoptCarriedFirstPrompt(w.db, w.db.getSession(B.id));
    judgeFirstPrompt(w.db, w.db.getSession(B.id), false);
    await w.stopProcess(B.id);
  }
  await arrives("(O7) B is down", () => !w.host.isAlive(B.id));
  check(`(O7 no hook) typed, and called lost by ${how} with nothing to read: taken over`, !(await woken(w, A)), w.db.getFirstPrompt(B.id));
}
{ // a message still on its way to a worker that never ran passes: the older one's wake waits for it
  const { w, A } = await left();
  const B = await newer(w, A);
  w.db.setReachedReady(B.id);
  typed(w, B.id, w.db.getFirstPrompt(B.id).logicalId);
  lose(w, B.id);
  await ended(w, B);
  queueFor(w, B.id);
  const msgId = w.db.listUndeliveredQueuedMessages().find((e) => e.workerSessionId === B.id).detail.msgId;
  await woken(w, A);
  check("(O8) a queued message refuses for now: the wake is kept", !w.host.isAlive(A.id) && pendingWakes(w, A.id) === 1, dropped(w, A.id));
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: B.id, taskId: null, kind: "session_message_delivered", detail: { msgId, reason: "retired" } });
  check("(O8) and once it is closed the older one wakes", await woken(w, A), dropped(w, A.id));
}
{ // readiness could not be stored: the typed prompt still shows that the worker was up
  const { w, A } = await left();
  const B = await newer(w, A);
  typed(w, B.id, w.db.getFirstPrompt(B.id).logicalId);
  await die(w, B.id);
  check("(O9) a typed prompt outranks a readiness that was never recorded", !(await woken(w, A)), w.db.getFirstPrompt(B.id));
}

// ── (N8) who is told of a held worker, and how often ──
/** Counts the held notices about `id` at the send itself, which the tick makes before it returns. */
function counting(w, id, sent = { n: 0, to: [] }) {
  const send = w.svc.enqueueDurableNudge.bind(w.svc);
  w.svc.enqueueDurableNudge = (to, role, text, ...rest) => {
    if (text.includes("[loom:resume-held]") && text.includes(id)) { sent.n++; sent.to.push(to); }
    return send(to, role, text, ...rest);
  };
  return sent;
}
{
  const { w, A, B } = await pair();
  const sent = counting(w, A.id);
  watcher(w).tick();
  check("(N8 live) a live newer worker that took over: the watcher says nothing", sent.n === 0 && !w.host.isAlive(A.id), sent);
  const why = await byManager(w, A.id);
  check("(N8 live) and whoever asks by hand gets the whole answer", why.includes(B.id) && /live worker/.test(why), why);
}
/** Make `s` the earlier of two workers: a newer holder is never told of. */
const older = (w, s) => w.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", s.id);
{
  const { w, A, B } = await pair();
  await park(w, B.id);
  older(w, B);
  const sent = counting(w, A.id);
  watcher(w).tick();
  await arrives("(N8 parked) the notice", () => told(w, "[loom:resume-held]") >= 1);
  w.restart({ path: "intent" });
  counting(w, A.id, sent);
  watcher(w).tick();
  check("(N8 parked) another holder is told once, over a restart too", sent.n === 1, sent);
  // A has run again, and the same worker is parked again: a new refusal.
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await byManager(w, A.id);
  await die(w, A.id);
  // Parked again by its record alone: a resume by hand would make B the newer of the two.
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: B.id, taskId: A.taskId, kind: "worker_parked", detail: {} });
  watcher(w).tick();
  check("(N8 parked) after the worker has run again it is told again", sent.n === 2, sent);
}
// Stored and not delivered: a queued copy still arrives, so no second one is piled on it; a closed one never will.
for (const closed of [false, true]) {
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard"); // a final refusal
  await exited(w, B.id);
  const real = w.host.enqueueStdin.bind(w.host);
  w.host.enqueueStdin = (id, text, ...rest) => (text.includes("[loom:resume-held]") ? { delivered: false, deliveryState: "queued" } : real(id, text, ...rest));
  watcher(w).tick();
  const stored = () => w.db.listUndeliveredQueuedMessages().find((e) => String(e.detail.text).includes("[loom:resume-held]"));
  await arrives("(N8 undelivered) stored", () => !!stored());
  if (closed) w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "system", workerSessionId: "mgr-a", taskId: null, kind: "session_message_delivered", detail: { msgId: stored().detail.msgId, reason: "recipient-gone-or-superseded" } });
  w.restart({ path: "intent" });
  const sent = counting(w, A.id);
  watcher(w).tick();
  if (closed) check("(N8 undelivered) a notice closed without arriving is sent again", sent.n === 1, sent);
  else check("(N8 undelivered) while a copy is still queued for the manager none is added", sent.n === 0, sent);
}
{ // the manager is recycled while the notice waits for its tools
  const { w, A, B } = await pair();
  await park(w, B.id);
  older(w, B);
  const sent = counting(w, A.id);
  watcher(w).tick();
  const m = w.db.getSession("mgr-a");
  w.db.insertSession({ ...m, id: "mgr-new", engineSessionId: "eng-new", processState: "live", createdAt: new Date().toISOString(), recycledFrom: "mgr-a", gen: 1 });
  w.db.setOrchestration("mgr-new", { recycledFrom: "mgr-a" });
  w.db.setProcessState("mgr-a", "exited");
  await arrives("(N8 recycled) the successor is told", () => sent.to.includes("mgr-new"));
}

// ── (N9) a claim that cannot be written never fails a resume that started ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: A.id, taskId: A.taskId, kind: "worker_held_by_pause", detail: {} });
  const real = w.db.appendEvent.bind(w.db);
  let fail = true;
  w.db.appendEvent = (e) => { if (fail && e.kind === "session_claimed_by_hand") throw new Error("SQLITE_BUSY"); return real(e); };
  const before = Date.now();
  const why = await refusal(() => byOwner(w, A.id));
  check("(N9) the resume answers no error, and the pause hold is ended", why === "" && w.host.isAlive(A.id) && !w.db.isWorkerPauseHeld(A.id), why);
  const after = Date.now();
  fail = false;
  await new Promise((r) => setTimeout(r, 30));
  w.svc.handleFirstPrompt(A.id, { type: "completed" });
  const claim = w.db.listEventsForWorker(A.id).filter((e) => e.kind === "session_claimed_by_hand");
  check("(N9) the claim is written at the end of the first turn, with the time of the resume", claim.length === 1 && Date.parse(claim[0].ts) >= before && Date.parse(claim[0].ts) <= after, claim);
}
{ // A was retired and parked, B is newer: the lift and the end of the park still happen, and the claim counts unwritten
  const { w, A, B } = await pair();
  wakes(w).schedule(B.id, { delaySeconds: 60, note: "B-NOTE" });
  await die(w, B.id);
  for (const kind of ["worker_retired", "worker_parked", "worker_held_by_pause"]) {
    w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: A.id, taskId: A.taskId, kind, detail: {} });
  }
  const real = w.db.appendEvent.bind(w.db);
  let fail = true;
  w.db.appendEvent = (e) => { if (fail && e.kind === "session_claimed_by_hand") throw new Error("SQLITE_BUSY"); return real(e); };
  const why = await refusal(() => byOwner(w, A.id));
  check("(N9 state) it runs and is neither held, retired nor parked", why === "" && w.host.isAlive(A.id) && !w.db.isWorkerPauseHeld(A.id) && !w.db.isWorkerRetirementActive(A.id) && !w.db.isWorkerParked(A.id), { why, held: w.db.isWorkerPauseHeld(A.id), retired: w.db.isWorkerRetirementActive(A.id), parked: w.db.isWorkerParked(A.id) });
  await die(w, A.id);
  fail = false;
  const claims = () => w.db.listEventsForWorker(A.id).filter((e) => e.kind === "session_claimed_by_hand").length;
  const whyB = w.svc.findTaskClaimRefusal(B.id) ?? "";
  check("(N9 memory) the unwritten claim counts: the older B is refused", claims() === 0 && whyB.includes(A.id), { claims: claims(), whyB });
  w.svc.onPtyExit(A.id); // as index.ts calls it for every exit
  check("(N9 exit) it is written when the worker exits", claims() === 1, claims());
  await wakes(w).tick(later());
  check("(N9 wake) and B's wake stays refused", !w.host.isAlive(B.id) && dropped(w, B.id).some((r) => r.includes(A.id)), dropped(w, B.id));
}

// ── (N10) a holder newer than the refused worker is never told of, whatever its kind; an older one is ──
for (const [kind, hold] of [
  ["parked", (w, A, B) => park(w, B.id)],
  ["held since a pause", async (w, A, B) => {
    await w.stopProcess(B.id);
    w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: B.id, taskId: A.taskId, kind: "worker_held_by_pause", detail: {} });
  }],
  ["waiting for its transcript", (w) => restartUnreadable(w, { path: "intent" })],
]) {
  const { w, A, B } = await pair();
  await hold(w, A, B);
  if (kind.startsWith("waiting")) check("(N10) setup: B waits", w.svc.isWaitingResume(B.id) && !w.host.isAlive(B.id));
  const sent = counting(w, A.id);
  watcher(w).tick();
  const marks = w.db.listEventsForWorker(A.id).filter((e) => e.kind === "resume_held_told").length;
  check(`(N10 ${kind}) a newer holder: refused, nothing told, no mark`, !w.host.isAlive(A.id) && sent.n === 0 && marks === 0, { sent, marks });
  const why = await refusal(() => byOwner(w, A.id));
  check(`(N10 ${kind}) and by hand the whole answer is given`, why.includes(B.id), why);
}
{ // B's boot window: not ready, nothing typed
  const { w, A } = await left();
  const B = await newer(w, A);
  const sent = counting(w, A.id);
  watcher(w).tick();
  const marks = w.db.listEventsForWorker(A.id).filter((e) => e.kind === "resume_held_told").length;
  check("(N10 boot) a respawn still starting: refused, nothing told, no mark", w.host.isAlive(B.id) && !w.host.isAlive(A.id) && sent.n === 0 && marks === 0, { sent, marks });
}
{
  const { w, A, B } = await pair();
  w.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", B.id);
  const sent = counting(w, A.id);
  watcher(w).tick();
  await arrives("(N10 older) the notice", () => told(w, "[loom:resume-held]") >= 1);
  w.restart({ path: "intent" });
  counting(w, A.id, sent);
  watcher(w).tick();
  check("(N10 older) a live holder older than the refused worker is told once", sent.n === 1 && !w.host.isAlive(A.id), sent);
}

// ── (Q) links, and what a check costs ──
for (const ownIsLink of [false, true]) {
  const { w, A, B } = await pair();
  await park(w, B.id);
  const link = (dir, name) => {
    const at = path.join(process.env.LOOM_HOME, dir, name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(A.worktreePath, at, "junction");
    return at;
  };
  const put = (id, at) => w.db.db.prepare("UPDATE sessions SET worktree_path = ?, cwd = ? WHERE id = ?").run(at, at, id);
  put(B.id, link(`q-b-${ownIsLink}`, path.basename(A.worktreePath)));
  w.db.db.prepare("UPDATE sessions SET task_id = NULL WHERE id = ?").run(B.id);
  if (ownIsLink) put(A.id, link("q-a", "another-name"));
  const why = w.svc.findTaskClaimRefusal(A.id) ?? "";
  check(`(Q) a holder reached through a link is found${ownIsLink ? " when the own folder is one with another last part" : ""}`, why.includes(B.id), why);
}
{
  const { w, A, B } = await pair();
  await w.svc.stopWorker("mgr-a", B.id, "hard");
  await exited(w, B.id);
  const real = w.db.listOtherWorkerFolders.bind(w.db);
  let reads = 0;
  w.db.listOtherWorkerFolders = (id) => { reads++; return real(id); };
  w.svc.findTaskClaimRefusal(A.id);
  check("(Q) one check reads the other workers once", reads === 1, reads);
}

// ── (P) the same folder, spelled differently, is still held ──
for (const [name, respell] of [
  ["upper case", (p) => p.toUpperCase()],
  ["a trailing separator", (p) => p + path.sep],
  ["the long-path prefix", (p) => "\\\\?\\" + p],
]) {
  if (name !== "a trailing separator" && process.platform !== "win32") continue;
  const { w, A, B } = await pair();
  await park(w, B.id);
  w.db.db.prepare("UPDATE sessions SET task_id = NULL, worktree_path = ?, cwd = ? WHERE id = ?").run(respell(B.worktreePath), respell(B.worktreePath), B.id);
  const why = await refusal(() => byOwner(w, A.id));
  check(`(P) a holder whose folder is written with ${name} is found`, why.includes(B.id) && !w.host.isAlive(A.id), why);
}
{
  const w = await makeWorld();
  const one = await w.worker("a", "one");
  const two = await w.worker("a", "two");
  await die(w, one.id);
  const dir = path.join(process.env.LOOM_HOME, "Özil", "wt");
  fs.mkdirSync(dir, { recursive: true });
  for (const id of [one.id, two.id]) w.db.db.prepare("UPDATE sessions SET cwd = ?, worktree_path = ? WHERE id = ?").run(dir, dir, id);
  transcript(dir, w.db.getSession(one.id).engineSessionId);
  const why = await refusal(() => byOwner(w, one.id));
  check("(P) a folder with letters outside ASCII is compared as the rest compares it", why.includes(two.id), why);
}

// ── (L) a link whose target is away is not "there" ──
{
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  const target = `${A.worktreePath}-t`;
  fs.renameSync(A.worktreePath, target);
  fs.symlinkSync(target, A.worktreePath, "junction");
  fs.renameSync(target, `${target}2`);
  const why = await refusal(() => byOwner(w, A.id));
  check("(L) a dangling link is refused as unreadable and marks nothing", /could not be read/.test(why) && !w.host.isAlive(A.id) && w.db.getSession(A.id).resumability !== "dead", why);
}

// ── (T) the way out named is one the reader can take ──
{
  const { w, A, B } = await pair();
  await park(w, B.id);
  const real = w.db.isWorkerParked.bind(w.db);
  w.db.isWorkerParked = (id) => (id === B.id ? false : real(id));
  byOwner(w, A.id);
  await park(w, A.id);
  w.db.isWorkerParked = real;
  const r = await w.svc.resumeWorkerForManager("mgr-a", A.id, { source: "unpark" });
  check("(T) two parked: stop one of them, then unpark the other", /worker_stop one of them, then worker_unpark the other/.test(r.message), r.message);
  w.db.db.prepare("UPDATE sessions SET parent_session_id = 'someone-else' WHERE id = ?").run(B.id);
  const other = await w.svc.resumeWorkerForManager("mgr-a", A.id, { source: "unpark" });
  check("(T) a holder that is not the reader's: ask the owner", /ask the owner/.test(other.message), other.message);
  w.db.db.prepare("UPDATE sessions SET parent_session_id = 'mgr-a' WHERE id = ?").run(B.id);
  await w.svc.stopWorker("mgr-a", A.id, "hard");
  await wakes(w).tick(later()); // B's timed wake may be refused here; its park stays
  const un = await w.svc.resumeWorkerForManager("mgr-a", B.id, { source: "unpark" });
  check("(T) and doing so works", un.resumed === true && w.host.isAlive(B.id), un);
  const gone = w.queued("mgr-a").split("\n").filter((l) => l.includes("[loom:park-wake-dropped]") && l.includes(B.id));
  check("(T) a timed wake of B dropped in between says B is still parked and can be unparked", gone.length === 1 && /still parked.*worker_unpark/.test(gone[0]), gone);
}

/** Two waiting workers on one card, the older one first in the list. */
async function twoWaiting() {
  const { w, A, B } = await pair();
  w.db.db.prepare("UPDATE sessions SET process_state = 'live' WHERE id = ?").run(A.id);
  restartUnreadable(w, { path: "intent" });
  const list = JSON.parse(w.db.getMeta("deferred_resumes"));
  list.sort((x) => (x.sessionId === A.id ? -1 : 1));
  w.db.setMeta("deferred_resumes", JSON.stringify(list));
  w.svc.resume("mgr-a", { allowSuperseded: true });
  return { w, A, B };
}
// ── (W) the older one has ended and the newer then fails for good: the manager hears that neither is back ──
{
  const { w, A, B } = await twoWaiting();
  const eng = w.db.getSession(B.id).engineSessionId;
  for (const d of fs.readdirSync(projects)) fs.rmSync(path.join(projects, d, `${eng}.jsonl`), { force: true });
  await w.svc.retryDeferredResumesOnce();
  await arrives("(W) the notice", () => told(w, "[loom:resume-neither]") >= 1);
  const text = w.host.sent.map(([, t]) => t).find((t) => t.includes("[loom:resume-neither]")) ?? "";
  check("(W) neither is back, and the older one can be resumed by hand", text.includes(A.id) && text.includes(B.id) && /by hand/.test(text), text);
  check("(W) and the older one can indeed", (await byManager(w, A.id)) === "" && w.host.isAlive(A.id));
}
{
  const { w, A, B } = await twoWaiting();
  await w.svc.retryDeferredResumesOnce();
  await arrives("(W) the handed-on notice", () => told(w, "took over its card") >= 1);
  const text = w.host.sent.map(([, t]) => t).find((t) => t.includes("[loom:resume-waiting]") && t.includes(A.id)) ?? "";
  check("(W) a card that was taken over is not called free", text !== "" && !/free/.test(text), text);
  check("(W) the newer one is back", w.host.isAlive(B.id) && !w.host.isAlive(A.id));
}

// ── (M) a refused payload for a stopped manager is kept on the owner's side ──
{
  const w = await makeWorld();
  handRefusedPayload(w.db, () => { throw new Error("no manager to send to"); }, "mgr-a", "webhook", "PAYLOAD-M", "why");
  check("(M) the payload is in the manager's record", ownerSide(w, "mgr-a").some((e) => (e.detail.undeliveredInput ?? []).includes("PAYLOAD-M")));
}

// ── (R) what nothing above would notice if it broke ──
{ // a waiting worker whose wait has ended holds nothing
  const { w, A, B } = await twoWaiting();
  w.svc.retireWorkerSessionIfWorker(B.id, "test");
  w.db.setMeta("deferred_resumes", JSON.stringify([{ sessionId: B.id, role: "worker", parentSessionId: "mgr-a", origin: "restart", pending: [], since: new Date().toISOString() }]));
  const why = await refusal(() => byOwner(w, A.id));
  check("(R) a retired waiting row holds no folder", why === "" && w.host.isAlive(A.id), why);
}
{ // the owner reads the error; the manager is not nudged for it
  const { w, A, B } = await pair();
  await park(w, B.id);
  older(w, B);
  await refusal(() => byOwner(w, A.id));
  const before = told(w, "[loom:resume-held]");
  watcher(w).tick();
  await arrives("(R) the watcher's notice", () => told(w, "[loom:resume-held]") >= 1);
  check("(R) an owner's refused resume tells the manager nothing by itself", before === 0, before);
}
{ // input the restart already dropped is not handed on with the rest
  const { w, A, B } = await pair();
  await w.stopProcess(B.id);
  byOwner(w, A.id);
  w.db.db.prepare("UPDATE sessions SET process_state = 'live' WHERE id = ?").run(B.id);
  const taken = [];
  const beforeResume = () => {
    w.svc.intentDrops.set(B.id, 0);
    const send = w.host.enqueueStdin.bind(w.host);
    w.host.enqueueStdin = (id, text, ...rest) => { taken.push(text); return send(id, text, ...rest); };
  };
  w.restart({ path: "intent", pending: { [B.id]: ["DROPPED-ONE", "KEPT-ONE"] }, beforeResume });
  await arrives("(R) the owed input", () => taken.some((t) => t.includes("KEPT-ONE")));
  check("(R) without the dropped one", !taken.some((t) => t.includes("[loom:resume-input-undelivered]") && t.includes("DROPPED-ONE")));
}
// A refusal that only resume() itself sees (the state changed after worker_resume looked) is still answered in words.
for (const [name, rig, reason] of [
  ["a claim", (w) => { const real = w.svc.resume.bind(w.svc); w.svc.resume = (id, o) => { w.svc.inFlightSpawnTaskIds.add(w.db.getSession(id).taskId); return real(id, o); }; }, "task-claimed"],
  ["a removal", (w) => { let n = 0; w.svc.worktreeRemovalInFlight = () => ++n > 1; }, "not-now"],
]) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  rig(w);
  let r;
  const thrown = await refusal(async () => { r = await w.svc.resumeWorkerForManager("mgr-a", A.id, { source: "resume_tool" }); });
  check(`(R) worker_resume answers ${name} seen only at the start`, thrown === "" && r?.reason === reason, thrown || r);
}
for (const [name, tick] of [["the watcher", (w) => watcher(w).tick()], ["a wake", (w, A) => refusal(() => w.svc.resolveWakeDeliveryTarget(A.id))]]) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  w.db.listOtherWorkerFolders = () => { throw new Error("SQLITE_BUSY"); };
  await tick(w, A);
  await arrives(`(R) the unchecked notice via ${name}`, () => told(w, "could not check") >= 1);
  check(`(R) a check that cannot read is told once via ${name}`, told(w, "could not check") === 1);
}
{ // held since a pause holds the folder like a park
  const { w, A, B } = await pair();
  await w.stopProcess(B.id);
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: B.id, taskId: A.taskId, kind: "worker_held_by_pause", detail: {} });
  const why = await refusal(() => byOwner(w, A.id));
  check("(R) a pause-held worker holds the folder", why.includes(B.id) && /pause/.test(why), why);
}
{ // the REST routes answer a "not now" with 409
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  await die(w, A.id);
  w.svc.worktreeRemovalInFlight = () => true;
  const stub = {};
  const app = await buildServer({ db: w.db, pty: w.host, sessions: w.svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
  const resume = await app.inject({ method: "POST", url: `/api/sessions/${A.id}/resume` });
  check("(R) resume answers 409 while the folder is being reclaimed", resume.statusCode === 409, { code: resume.statusCode, body: resume.body });
  await app.close();
}

// A newer worker that neither waits nor ran at the shutdown only holds the folder: the older one's wait goes on.
{
  const { w, A, B } = await pair();
  w.db.setMeta("deferred_resumes", JSON.stringify([{ sessionId: A.id, role: "worker", parentSessionId: "mgr-a", origin: "restart", pending: [], since: new Date().toISOString() }]));
  w.svc.resume("mgr-a", { allowSuperseded: true });
  await w.svc.retryDeferredResumesOnce();
  check("(W) a newer live worker outside the shutdown does not end the older one's wait", w.svc.isWaitingResume(A.id) && !w.host.isAlive(A.id) && w.host.isAlive(B.id));
}

// ── (H) a restart with ten healthy workers, two forks and two parked ones refuses nobody ──
for (const bootPath of ["crash", "intent"]) {
  const w = await makeWorld();
  const live = [];
  for (let i = 0; i < 8; i++) live.push(await w.worker("a", `plain-${i}`));
  const parked = [];
  for (const name of ["parked-1", "parked-2"]) {
    const p = await w.worker("a", name);
    w.host.deliverHook(p.id, { hook_event_name: "Stop", session_id: p.engineSessionId });
    await park(w, p.id);
    parked.push(p);
  }
  w.db.db.prepare("UPDATE projects SET config_json = ? WHERE id = 'p-a'").run(JSON.stringify({ orchestration: { maxConcurrentWorkers: 30 } }));
  const dead = await w.worker("a", "respawned");
  await die(w, dead.id);
  live.push(await second(w, dead.taskId));
  live.push(await w.worker("a", "tenth"));
  const forks = bootPath === "intent" ? [fork(w, live[0]), fork(w, live[1])] : [];
  w.restart({ path: bootPath });
  check(`(H ${bootPath}) every one that was running is back`, all(w, ...live, ...forks), alive(w, ...live, ...forks));
  check(`(H ${bootPath}) nobody was refused and the parked stay parked`, told(w, "[loom:resume-held]") === 0 && parked.every((p) => w.db.isWorkerParked(p.id) && !w.host.isAlive(p.id)));
}

await finishAndExit(exitCode());
