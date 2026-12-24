// Rules for how a first prompt is carried, launched and cleared (card 96c8bd32): kept write time, early
// resume, replaced sessions, failed launches, deletion, command turns. Fake pty, no daemon.
import { finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import {
  makeWorld, check, exitCode, waitUntil, randomUUID, reach, reboot, settle, transcript, transcriptFile,
  spawnWorker, queuedKickoff, takeTurn, got, row, alerts, resolved, typedOn, SENTINEL, TAG, CONTINUE,
} from "./_first-prompt-fixture.mjs";

const { PtyHost } = await import("../dist/pty/host.js");
const set = (w, id, sql, ...args) => w.db.db.prepare(`UPDATE first_prompts SET ${sql} WHERE session_id = ?`).run(...args, id);
const spawnArgs = (s) => ({ sessionId: s.id, cwd: s.worktreePath ?? s.cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, role: s.role, startupPrompt: `${SENTINEL} again` });

// ── the first write time is kept ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "twice written");
  const id = row(w, s.id).logical_id;
  w.svc.handleFirstPrompt(s.id, { type: "written", logicalIds: [id] });
  const first = row(w, s.id).written_at;
  await new Promise((r) => setTimeout(r, 10));
  w.svc.handleFirstPrompt(s.id, { type: "written", logicalIds: [id] });
  check("write time: a retry keeps the first one", !!first && row(w, s.id).written_at === first, { first, then: row(w, s.id).written_at });
  w.db.close();
}

// ── a kickoff written before the restart: the transcript is asked before it is replayed ──
for (const arrived of [true, false]) {
  const w = await makeWorld();
  const s = await queuedKickoff(w, "written before");
  // Written before the intent is stamped, as a write between two retries is.
  set(w, s.id, "written_at = ?", new Date(Date.now() - 5).toISOString()); // before the turn written below
  transcript(s.worktreePath, w.db.getSession(s.id).engineSessionId, arrived ? "userturn" : "header");
  await reboot(w, { path: "intent" });
  const replayed = w.host.sent.filter(([to, t]) => to === s.id && t.includes(SENTINEL)).length;
  if (arrived) check("written before, arrived: not typed twice, and the record is closed", replayed === 0 && !row(w, s.id) && !TAG.test(got(w, s.id)), { replayed, row: row(w, s.id) });
  else check("written before, not arrived: replayed once, the write time emptied", replayed === 1 && row(w, s.id)?.written_at === null && !TAG.test(got(w, s.id)), { replayed, row: row(w, s.id) });
  w.db.close();
}
// The transcript cannot answer: replayed, and the write time kept, so it is never called lost later.
{
  const w = await makeWorld();
  const s = await queuedKickoff(w, "written before, unreadable");
  const at = new Date().toISOString();
  set(w, s.id, "written_at = ?", at);
  transcript(s.worktreePath, w.db.getSession(s.id).engineSessionId, "command");
  await reboot(w, { path: "intent" });
  check("written before, unanswerable: replayed, write time kept", w.host.sent.some(([to, t]) => to === s.id && t.includes(SENTINEL)) && row(w, s.id)?.written_at === at, row(w, s.id));
  w.db.close();
}

// ── a marked entry whose record is gone or taken is not replayed ──
for (const how of ["gone", "taken"]) {
  const w = await makeWorld();
  const s = await queuedKickoff(w, how);
  await reboot(w, {
    path: "intent",
    beforeAdopt: () => {
      if (how === "gone") w.db.db.prepare("DELETE FROM first_prompts WHERE session_id = ?").run(s.id);
      else set(w, s.id, "state = 'taken'");
    },
  });
  check(`marked entry, record ${how}: not replayed`, !w.host.sent.some(([to, t]) => to === s.id && t.includes(SENTINEL)), got(w, s.id));
  w.db.close();
}

// ── a resume that comes before the fleet resume knows the kickoff is in the intent ──
{
  const w = await makeWorld();
  const s = await queuedKickoff(w, "revived early");
  await reboot(w, { path: "intent", beforeResume: () => w.svc.resume(s.id) });
  check("early resume: no loss is claimed", !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), got(w, s.id));
  check("early resume: the kickoff is replayed once", w.host.sent.filter(([to, t]) => to === s.id && t.includes(SENTINEL)).length === 1, got(w, s.id));
  // A consumed entry does not come back: the fleet resume adopted the same intent a second time.
  await w.stopProcess(s.id);
  w.svc.resume(s.id);
  await settle(w);
  check("early resume: once the replay is used up, a later loss is said", row(w, s.id)?.state === "lost", row(w, s.id));
  w.db.close();
}

// ── a session's own notice never moves to another session; the manager's does, and is followed ──
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  const child = await w.svc.spawnWorker(manager.id, { agentId: "ad-a", taskId: w.newTask("a", "under it"), kickoffPrompt: `${SENTINEL} work` });
  await reach(w, child, { hook: false });
  await reach(w, manager, { write: true });
  await reboot(w, { path: "crash" });
  w.host.deliverHook(manager.id, { hook_event_name: "SessionStart", session_id: w.db.getSession(manager.id).engineSessionId });
  w.host.live.get(manager.id).drainHeld = true; // nothing further is typed: both notices stay queued
  await settle(w);
  const queued = w.host.getPersistablePendingSnapshot(manager.id);
  const undelivered = w.db.listUndeliveredQueuedMessages().filter((e) => e.workerSessionId === manager.id);
  check("carry: control, a notice about itself and one about its worker are waiting",
    undelivered.some((e) => e.detail.text.includes("Your first instructions")) && undelivered.some((e) => e.detail.text.includes(child.id)), { undelivered: undelivered.map((e) => e.detail.text), queued });
  const next = await w.svc.recycleManager(manager.id, `${SENTINEL} handoff`);
  await settle(w);
  const to = w.host.sent.filter(([id]) => id === next.id).map((x) => x[1]).join("\n");
  check("carry: the notice about the predecessor itself does not move", !to.includes("Your first instructions"), to);
  check("carry: the notice about its worker does", to.includes(child.id), to);
  check("carry: and the record follows it to the successor", row(w, child.id)?.told_to === next.id, row(w, child.id));
  check("carry: the old notice row is closed", !w.db.listUndeliveredQueuedMessages().some((e) => e.workerSessionId === manager.id && e.detail.text.includes("Your first instructions")));
  w.db.close();
}

// ── a launch that fails puts the record back ──
for (const how of ["throws", "exits without a pid"]) {
  for (const earlier of ["a lost one", "none"]) {
    const w = await makeWorld();
    const s = await spawnWorker(w, `${how} ${earlier}`);
    await reach(w, s);
    await w.stopProcess(s.id);
    if (earlier === "none") w.db.db.prepare("DELETE FROM first_prompts").run();
    else set(w, s.id, "state = 'lost', lost_at = ?", new Date().toISOString());
    const before = JSON.stringify(row(w, s.id));
    let exit;
    const real = w.host.createPty;
    w.host.createPty = () => {
      if (how === "throws") throw new Error("spawn EPERM");
      return { pid: 0, write() {}, onData() { return { dispose() {} }; }, onExit(cb) { exit = cb; return { dispose() {} }; }, kill() {}, resize() {} };
    };
    try { w.host.spawn(spawnArgs(w.db.getSession(s.id))); } catch { /* the synchronous case */ }
    exit?.({ exitCode: 1 });
    w.host.createPty = real;
    check(`launch ${how}, ${earlier} before: the record is as it was`, JSON.stringify(row(w, s.id)) === before, { before, after: row(w, s.id) });
    w.db.close();
  }
}

// ── deleting the agent or the project ends the record and the alert ──
for (const what of ["agent", "project"]) {
  const w = await makeWorld();
  const s = w.svc.startAuditor("am-a");
  await reach(w, s, { hook: false });
  await reboot(w, { path: "crash" });
  check(`delete ${what}: control, the owner was alerted`, alerts(w, s.id).length === 1 && !!row(w, s.id), alerts(w, s.id));
  for (const other of w.db.listAllSessions()) if (w.host.isAlive(other.id)) await w.stopProcess(other.id);
  if (what === "agent") w.db.deleteAgent("am-a");
  else w.db.deleteProject("p-a");
  const open = alerts(w, s.id).length - resolved(w, s.id).length;
  check(`delete ${what}: the row is gone and no alert stays open`, !row(w, s.id) && open <= 0, { row: row(w, s.id), open });
  w.db.close();
}

// ── a first turn that is a command in array content cannot be called lost ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "array command");
  await reach(w, s, { write: true });
  const eng = w.db.getSession(s.id).engineSessionId;
  fs.appendFileSync(transcriptFile(s.worktreePath, eng), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<command-name>/clear</command-name>" }] }, timestamp: new Date().toISOString() }) + "\n");
  await reboot(w, { path: "crash" });
  check("command in array content: unchecked", row(w, s.id)?.state === "unchecked", row(w, s.id));
  w.db.close();
}

// ── a sub-agent's turn is not the first prompt ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "sidechain only");
  await reach(w, s, { write: true });
  const eng = w.db.getSession(s.id).engineSessionId;
  fs.appendFileSync(transcriptFile(s.worktreePath, eng), JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "for the sub-agent" }, timestamp: new Date().toISOString() }) + "\n");
  await reboot(w, { path: "crash" });
  check("only a sidechain turn: lost", row(w, s.id)?.state === "lost", row(w, s.id));
  w.db.close();
}

// ── a run has no record, and one is never judged ──
{
  const w = await makeWorld();
  const now = new Date().toISOString();
  w.db.insertSession({ id: "run-1", projectId: "p-a", agentId: "ad-a", engineSessionId: null, title: null, cwd: w.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "run", gen: 0 });
  w.svc.handleFirstPrompt("run-1", { type: "given", logicalId: "run-kickoff" });
  check("run: no record is made", !row(w, "run-1"), row(w, "run-1"));
  w.db.putFirstPrompt("run-1", "run-kickoff", now);
  check("run: a record is never judged", w.svc.releaseFirstPromptNotice("run-1") === null && row(w, "run-1")?.state === "given", row(w, "run-1"));
  w.db.close();
}

// ── with no record and no completed turn, worker_resume does not claim an intact context ──
for (const turns of [0, 1]) {
  const w = await makeWorld();
  const s = await w.worker("a", `no record ${turns}`, { turns });
  w.db.db.prepare("DELETE FROM first_prompts WHERE session_id = ?").run(s.id);
  if (turns === 0) transcript(s.worktreePath, w.db.getSession(s.id).engineSessionId, "header");
  w.svc.resume("mgr-a");
  await w.stopProcess(s.id);
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  const said = got(w, s.id);
  check(`no record, ${turns} turns: told to continue`, /Continue where you left off/.test(said), said);
  check(`no record, ${turns} turns: ${turns ? "with" : "without"} "your context is intact"`, said.includes("your context is intact") === (turns > 0), said);
  w.db.close();
}

await finishAndExit(exitCode());
