// Every way a first prompt is carried, delivered or ended (card 96c8bd32): restart snapshot, held worker,
// quick second restart, stop, watchdog, wake, usage-limit park, direction, redirect, inbox_pull, companion
// recycle, and a daemon that dies between two writes. Fake pty; codex is in first-prompt-codex.mjs.
import { finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import {
  makeWorld, check, exitCode, arrives, waitUntil, randomUUID, reach, reboot, settle, transcript,
  spawnWorker, queuedKickoff, takeTurn, got, fresh, count, row, resolved, transcriptFile, typedOn,
  SENTINEL, LOST, UNCHECKED, TAG, CONTINUE,
} from "./_first-prompt-fixture.mjs";

const { CrashRecoveryWatcher } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { WakeService } = await import("../dist/orchestration/wake.js");

// ── a kickoff queued at shutdown: replayed once on the intent path, lost on a crash ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await queuedKickoff(w, "queued");
  await reboot(w, { path: bootPath });
  const kickoffs = w.host.sent.filter(([to, t]) => to === s.id && t.includes(SENTINEL)).length;
  if (bootPath === "intent") {
    check("queued, intent: replayed once and no loss claimed", kickoffs === 1 && !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), got(w, s.id));
    await takeTurn(w, s.id, SENTINEL);
    check("queued, intent: the replay is the first prompt itself, taken and closed", !row(w, s.id), row(w, s.id));
  } else {
    check("queued, crash: lost, and said", kickoffs === 0 && count(got(w, s.id), LOST) === 1 && got(w, "mgr-a").includes(s.id), got(w, s.id));
  }
  w.db.close();
}

// ── a kickoff written after the snapshot and in the transcript is not typed a second time ──
{
  const w = await makeWorld();
  const s = await queuedKickoff(w, "written late");
  await reboot(w, {
    path: "intent",
    beforeAdopt: () => {
      w.db.db.prepare("UPDATE first_prompts SET written_at = ? WHERE session_id = ?").run(new Date(Date.now() - 1).toISOString(), s.id);
      transcript(s.worktreePath, w.db.getSession(s.id).engineSessionId, "userturn");
    },
  });
  check("late write: not replayed, and no loss claimed", !got(w, s.id).includes(SENTINEL) && !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), got(w, s.id));
  w.db.close();
}

// ── other queued direction never hides a lost kickoff ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "beside");
  await reach(w, s, { write: true });
  w.host.enqueueStdin(s.id, "also check the docs", "human", undefined, undefined, "agent", undefined, "also check the docs", undefined, "human-composer");
  await reboot(w, { path: "intent" });
  check("beside: the queued composer text is replayed", got(w, s.id).includes("also check the docs"));
  check("beside: the loss is still said, naming that the queued message is not the instructions",
    count(got(w, s.id), LOST) === 1 && got(w, s.id).includes("not your first instructions") && got(w, "mgr-a").includes(s.id), got(w, s.id));
  await takeTurn(w, s.id, LOST);
  await takeTurn(w, s.id, "also check the docs");
  check("beside: text queued before the restart does not end the loss", row(w, s.id)?.state === "lost", row(w, s.id));
  w.db.close();
}

// ── a held worker's queued kickoff is a durable row: no loss is claimed while it can still be delivered ──
{
  const w = await makeWorld();
  const s = await queuedKickoff(w, "held carrier");
  w.control.pause("global");
  await reboot(w, { path: "intent" });
  w.control.resume("global");
  w.svc.notifyPauseLifted();
  await settle(w);
  check("held carrier: the lift claims no loss", !TAG.test(got(w, "mgr-a")) && !/may be lost/.test(got(w, "mgr-a")), got(w, "mgr-a"));
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  check("held carrier: worker_resume claims none either, and says nothing about an intact context", !TAG.test(got(w, s.id)) && !CONTINUE.test(got(w, s.id)), got(w, s.id));
  await takeTurn(w, s.id, SENTINEL);
  check("held carrier: the kickoff is typed once", typedOn(w.host, s.id, SENTINEL).length === 1, typedOn(w.host, s.id, SENTINEL).length);
  check("held carrier: taking it closes the record", !row(w, s.id), row(w, s.id));
  w.db.close();
}

// ── a second restart before the manager's notice was written tells the manager again ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "quick");
  await reach(w, s);
  const old = w.host;
  w.restart({ path: bootPath, snapshot: true, beforeResume: () => old.live.clear() }); // no settle: the daemon dies at once
  await reboot(w, { path: bootPath });
  const sent = got(w, "mgr-a").includes(s.id);
  await takeTurn(w, "mgr-a", s.id);
  check(`quick restarts, ${bootPath}: the manager is told`, sent && !!row(w, s.id)?.told_at, got(w, "mgr-a"));
  await reboot(w, { path: bootPath });
  check(`quick restarts, ${bootPath}: and not again once it was written`, !fresh(w, "mgr-a").includes(s.id), fresh(w, "mgr-a"));
  check(`quick restarts, ${bootPath}: the session is told again at every resume until direction arrives`, count(fresh(w, s.id), LOST) === 1 && !CONTINUE.test(fresh(w, s.id)), fresh(w, s.id));
  check(`quick restarts, ${bootPath}: an earlier notice is not redelivered beside it`, w.host.sent.filter(([to, t]) => to === s.id && t.includes(LOST)).length === 1, got(w, s.id));
  w.db.close();
}

// ── direction: only new direction from above ends a loss ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "old message");
  await reach(w, s, { write: true });
  w.svc.messageWorker("mgr-a", s.id, "an earlier steer");
  await reboot(w, { path: bootPath });
  await takeTurn(w, s.id, LOST);
  await takeTurn(w, s.id, "an earlier steer");
  check(`old message, ${bootPath}: redelivered, it does not end the loss`, row(w, s.id)?.state === "lost", row(w, s.id));
  w.host.enqueueStdin(s.id, "a heartbeat", "system", undefined, undefined, "agent");
  await takeTurn(w, s.id, "a heartbeat");
  w.host.enqueueStdin(s.id, "from a peer", "system", undefined, undefined, "agent", undefined, undefined, undefined, "some-other-session");
  await takeTurn(w, s.id, "from a peer");
  check(`old message, ${bootPath}: neither an unattributed nor a peer's message ends it`, row(w, s.id)?.state === "lost", row(w, s.id));
  await new Promise((r) => setTimeout(r, 5));
  w.svc.messageWorker("mgr-a", s.id, `${SENTINEL} sent again`);
  await takeTurn(w, s.id, "sent again");
  check(`old message, ${bootPath}: the manager's new message ends it`, row(w, s.id)?.state === "ended", row(w, s.id));
  await reboot(w, { path: bootPath });
  check(`old message, ${bootPath}: and the worker carries on`, /continue your assigned task/i.test(fresh(w, s.id)) && !TAG.test(fresh(w, s.id)) && !TAG.test(fresh(w, "mgr-a")), fresh(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  await reach(w, manager, { write: true });
  await reboot(w, { path: "crash" });
  await takeTurn(w, manager.id, LOST);
  w.host.enqueueStdin(manager.id, "[loom:from-worker] done", "system", undefined, undefined, "agent", undefined, undefined, undefined, "a-worker-session");
  await takeTurn(w, manager.id, "[loom:from-worker] done");
  check("lost manager: a worker's report does not end the loss", row(w, manager.id)?.state === "lost" && resolved(w, manager.id).length === 0, row(w, manager.id));
  w.host.enqueueStdin(manager.id, "carry on with the board", "human", undefined, undefined, "agent", undefined, "carry on with the board", undefined, "human-composer");
  await takeTurn(w, manager.id, "carry on with the board");
  check("lost manager: the owner's composer ends it and clears the alert", row(w, manager.id)?.state === "ended" && resolved(w, manager.id).length === 1, row(w, manager.id));
  w.db.close();
}

// ── a redirect ends the record ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "redirected");
  await reach(w, s);
  await reboot(w, { path: "crash" });
  w.svc.redirectWorker("mgr-a", s.id, "do this instead");
  check("redirect: ends the record", row(w, s.id)?.state === "ended", row(w, s.id));
  w.db.close();
}

// ── stop, then resume: a lost first prompt is said without claiming a restart ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "stopped");
  await reach(w, s);
  await w.stopProcess(s.id);
  w.svc.resume("mgr-a"); // the manager is up: it is the one to tell
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  check("stop, resume: the worker is told, never 'context is intact'", count(got(w, s.id), LOST) === 1 && !CONTINUE.test(got(w, s.id)) && !/after the restart|before the restart/i.test(got(w, s.id)), got(w, s.id));
  check("stop, resume: the manager too, with no restart claimed", got(w, "mgr-a").includes(s.id) && !/after the restart/i.test(got(w, "mgr-a")), got(w, "mgr-a"));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "nudged");
  await reach(w, s);
  w.control.pause("global");
  await reboot(w, { path: "crash" });
  w.control.resume("global");
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool", nudge: "here is your task again" });
  await settle(w);
  check("own nudge: the manager's words, under the manager tag, and no notice", got(w, s.id).includes("[loom:from-manager] here is your task again") && !TAG.test(got(w, s.id)), got(w, s.id));
  await takeTurn(w, s.id, "here is your task again");
  check("own nudge: and it ends the loss", row(w, s.id)?.state !== "lost", row(w, s.id));
  w.db.close();
}

// ── the crash watchdog and a wake: the notice first, a wake's own text still delivered ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "watchdog");
  await reach(w, s);
  await w.stopProcess(s.id);
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: s.id, taskId: s.taskId, kind: "session_died", detail: { role: "worker" } });
  const watcher = new CrashRecoveryWatcher({
    db: w.db, control: w.control, pty: w.host, stabilityMs: 60_000,
    resume: (id) => { w.svc.resume(id); return true; },
    enqueueDurableNudge: (id, role, text, taskId) => w.svc.enqueueDurableNudge(id, role, text, taskId),
    isFirstPromptLost: (id) => w.svc.isFirstPromptLost(id),
  });
  watcher.tick(new Date(Date.now() + 1000));
  await settle(w);
  check("watchdog: the worker is back and told once", w.host.isAlive(s.id) && count(got(w, s.id), LOST) === 1, got(w, s.id));
  check("watchdog: with no continuation text", !CONTINUE.test(got(w, s.id)) && !/pick up where/i.test(got(w, s.id)), got(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "woken");
  await reach(w, s);
  await w.stopProcess(s.id);
  w.db.insertWake({ id: randomUUID(), sessionId: s.id, projectId: "p-a", wakeAt: new Date(Date.now() - 1000).toISOString(), note: "check the build", createdAt: new Date().toISOString() });
  const wakes = new WakeService({
    db: w.db, pty: w.host, resume: (id) => w.svc.resume(id), isUsageLimited: () => false,
    enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx),
    enqueueDurableNudge: (id, role, text, taskId, opts) => w.svc.enqueueDurableNudge(id, role, text, taskId, opts),
  });
  await wakes.tick(new Date());
  await settle(w);
  const order = w.host.sent.filter(([to]) => to === s.id).map((x) => x[1]);
  const notice = order.findIndex((t) => t.includes(LOST)), note = order.findIndex((t) => t.includes("check the build"));
  check("wake: the notice comes first and the wake's own text follows", notice >= 0 && note > notice, order);
  w.db.close();
}

// ── a usage-limit park: nothing typed during it; decided at the release ──
for (const bootPath of ["intent", "crash"]) {
  for (const state of ["lost", "unchecked", "healthy"]) {
    const w = await makeWorld();
    const s = await spawnWorker(w, `parked ${state}`);
    await reach(w, s, state === "lost" ? {} : { t: state === "unchecked" ? "command" : "userturn", write: true });
    w.db.setRateLimitedUntil(s.id, new Date(Date.now() + 3600_000).toISOString(), "usage limit");
    await reboot(w, { path: bootPath });
    const label = `parked ${state}, ${bootPath}`;
    check(`${label}: nothing is typed into the parked session`, !w.host.sent.some(([to]) => to === s.id), got(w, s.id));
    w.host.deliverHook(s.id, { hook_event_name: "SessionStart", session_id: w.db.getSession(s.id).engineSessionId });
    w.db.setRateLimitedUntil(s.id, null, null);
    w.host.holdForRateLimit(s.id); // index.ts seeds the hold from the row; this fixture has no such event
    w.host.resumeAfterRateLimit(s.id);
    await settle(w);
    const said = got(w, s.id);
    if (state === "lost") check(`${label}: the notice replaces the ordinary note`, count(said, LOST) === 1 && !said.includes("usage limit"), said);
    else if (state === "unchecked") check(`${label}: the ordinary note plus one sentence`, count(said, UNCHECKED) === 1 && said.includes("usage limit"), said);
    else check(`${label}: just the ordinary note`, !TAG.test(said) && said.includes("usage limit"), said);
    w.db.close();
  }
}

// ── a manager's inbox_pull that hands out its queued kickoff counts as taken ──
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  w.host.live.get(manager.id).drainHeld = true;
  await reach(w, manager);
  const host = w.host;
  await waitUntil(() => host.getPersistablePendingSnapshot(manager.id).texts.length > 0, { label: "manager kickoff queued", timeoutMs: 20000 });
  w.svc.pullManagerInbox(manager.id);
  check("inbox_pull: the queued kickoff is marked taken", row(w, manager.id)?.state === "taken", row(w, manager.id));
  w.db.close();
}

// ── a new first prompt on the same row replaces the record ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "again");
  const before = row(w, s.id);
  await reach(w, s);
  await w.stopProcess(s.id);
  w.host.spawn({ sessionId: s.id, cwd: s.worktreePath, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, role: "worker", startupPrompt: `${SENTINEL} second` });
  const after = row(w, s.id);
  check("second first prompt: the row is replaced", !!before && !!after && after.logical_id !== before.logical_id && after.state === "given" && !after.written_at, { before, after });
  w.db.close();
}

// ── the daemon dies between two writes ──
const DIES = {
  "after given, before the write": { set: "written_at = NULL, state = 'given'", t: "userturn", expect: "lost" },
  "after the write, before Enter": { set: "written_at = given_at, state = 'given'", t: "header", expect: "lost" },
  "the engine took it, before it was recorded": { set: "written_at = given_at, state = 'given'", t: "userturn", expect: null },
  "recorded taken, before the turn completed": { set: "written_at = given_at, state = 'taken'", t: "userturn", expect: null },
  // Card c4734171: the hook is not a saved prompt, and the session is down when it is judged.
  "recorded taken, but the transcript shows no turn": { set: "written_at = given_at, state = 'taken'", t: "header", expect: "lost" },
};
for (const [name, cell] of Object.entries(DIES)) {
  const w = await makeWorld();
  const s = await spawnWorker(w, name);
  await reach(w, s);
  const eng = w.db.getSession(s.id).engineSessionId;
  w.db.db.prepare(`UPDATE first_prompts SET ${cell.set} WHERE session_id = ?`).run(s.id);
  transcript(s.worktreePath, eng, cell.t);
  await reboot(w, { path: "crash" });
  const said = got(w, s.id);
  if (cell.expect === null) check(`${name}: healthy`, !TAG.test(said) && !TAG.test(got(w, "mgr-a")), said);
  else check(`${name}: ${cell.expect}`, row(w, s.id)?.state === cell.expect && count(said, cell.expect === "lost" ? LOST : UNCHECKED) === 1, { said, row: row(w, s.id) });
  w.db.close();
}

// ── unchecked is judged again, against turns from before the filing: a loss seen later is still told ──
for (const later of ["none", "userturn", "turn after the filing"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "rejudged");
  await reach(w, s, { t: "unreadable", write: true });
  await reboot(w, { path: "crash" });
  check(`rejudged ${later}: first unchecked`, row(w, s.id)?.state === "unchecked", row(w, s.id));
  const eng = w.db.getSession(s.id).engineSessionId;
  fs.rmSync(transcriptFile(s.worktreePath, eng), { recursive: true, force: true });
  transcript(s.worktreePath, eng, "header");
  const turnAt = { userturn: () => row(w, s.id).written_at, "turn after the filing": () => new Date().toISOString() }[later];
  if (turnAt) fs.appendFileSync(transcriptFile(s.worktreePath, eng), JSON.stringify({ type: "user", message: { role: "user", content: "x" }, timestamp: turnAt() }) + "\n");
  await reboot(w, { path: "crash" });
  if (later !== "userturn") check(`rejudged ${later}: now seen as lost, and the manager is told`, row(w, s.id)?.state === "lost" && got(w, "mgr-a").includes("send the kickoff again"), { row: row(w, s.id), m: got(w, "mgr-a") });
  else check("rejudged: the turn is there after all, so it is closed", !row(w, s.id) && !TAG.test(fresh(w, s.id)), row(w, s.id));
  if (later === "turn after the filing") {
    // The first filing time stays the bound, so that turn never reads as one from before the loss.
    await reboot(w, { path: "crash" });
    check(`rejudged ${later}: and it stays lost at the next look`, row(w, s.id)?.state === "lost", row(w, s.id));
  }
  w.db.close();
}

await finishAndExit(exitCode());
