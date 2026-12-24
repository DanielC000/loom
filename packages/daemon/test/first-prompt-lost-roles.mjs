// Who is told of a lost first prompt, by role, and who is told nothing (card 96c8bd32): healthy fleets, forks,
// sessions from before the record, and every session nobody manages (the owner alert). Fake pty.
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, arrives, randomUUID, reach, reboot, settle, 
  spawnWorker, takeTurn, got, fresh, count, row, alerts, resolved, logged, typedOn,
  SENTINEL, LOST, TAG, CONTINUE,
} from "./_first-prompt-fixture.mjs";

// A Platform Lead is started by role below: pin the flag, which an owner's shell has and CI does not.
process.env.LOOM_DEV = "1";

const { PtyHost } = await import("../dist/pty/host.js");
const quiet = (w, ids) => ids.every((id) => !TAG.test(got(w, id)) && alerts(w, id).length === 0);
const dropRows = (w) => { try { w.db.db.prepare("DELETE FROM first_prompts").run(); } catch { /* before the table */ } };

// ── ten healthy workers: nothing new is said, on a normal restart and after a crash ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const workers = [];
  // Healthy the real way: the kickoff typed, confirmed by the prompt hook and its turn completed.
  for (let i = 0; i < 10; i++) {
    const s = await spawnWorker(w, `healthy ${i}`);
    await reach(w, s, { t: "userturn", write: true, confirm: true, complete: true });
    workers.push(w.db.getSession(s.id));
  }
  const ids = workers.map((s) => s.id);
  await reboot(w, { path: bootPath });
  check(`ten healthy, ${bootPath}: every worker is back and told to carry on`, ids.every((id) => w.host.isAlive(id)) && /continue your assigned task/i.test(got(w, ids[0])), got(w, ids[0]));
  check(`ten healthy, ${bootPath}: nothing is said`, quiet(w, [...ids, "mgr-a"]) && !/not yet record/.test(got(w, "mgr-a")), got(w, "mgr-a"));
  w.db.close();
}

// ── sessions from before the record are never called lost; those with no turn are listed once ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const healthy = await w.worker("a", "old healthy");
  const silent = await w.worker("a", "old silent", { turns: 0 });
  dropRows(w);
  const before = logged.length;
  await reboot(w, { path: bootPath });
  const said = bootPath === "intent" ? got(w, "mgr-a") : logged.slice(before).join("\n");
  check(`before the record, ${bootPath}: the silent one is listed once, to the requester or the boot log`, said.includes("did not yet record first prompts") && said.includes(silent.id), said);
  check(`before the record, ${bootPath}: the healthy one is not`, !said.split("\n").filter((l) => l.includes("did not yet record")).join().includes(healthy.id));
  check(`before the record, ${bootPath}: nobody is told of a loss and the sessions hear nothing of it`,
    quiet(w, [healthy.id, silent.id, "mgr-a"]) && !got(w, silent.id).includes("did not yet record"), got(w, silent.id));
  const again = logged.length;
  await reboot(w, { path: bootPath });
  check(`before the record, ${bootPath}: not listed a second time`,
    !fresh(w, "mgr-a").includes("did not yet record") && !logged.slice(again).some((l) => l.includes("did not yet record")));
  w.db.close();
}

// ── never given a first prompt: a plain terminal and a fork stay quiet ──
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = '' WHERE id = 'ad-a'").run();
  const plain = w.svc.startNew("ad-a", { forcePlain: true, humanInteractive: true });
  const fork = w.svc.forkSession("mgr-a");
  await reach(w, fork);
  await reboot(w, { path: "crash" });
  check("never given one: a plain terminal and a fork hear nothing", quiet(w, [plain.id, fork.id]) && !row(w, plain.id) && !row(w, fork.id), got(w, fork.id));
  w.db.close();
}

// ── sessions nobody manages: the owner is told, whatever the role; nothing is un-archived ──
const ROLES = {
  manager: (w) => { w.db.setProcessState("mgr-a", "exited"); return w.svc.startManager("am-a"); },
  platform: (w) => w.svc.startPlatformLead("am-a"),
  auditor: (w) => w.svc.startAuditor("am-a"),
  "workspace-auditor": (w) => w.svc.startWorkspaceAuditor("am-a"),
  setup: (w) => w.svc.startSetup("am-a"),
  plain: (w) => w.svc.startNew("ad-a", { kickoffPrompt: `${SENTINEL} from a trigger` }),
};
for (const [role, start] of Object.entries(ROLES)) {
  for (const bootPath of ["intent", "crash"]) {
    for (const conversation of [true, false]) {
      const w = await makeWorld();
      w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
      const s = await start(w);
      await reach(w, s, conversation ? { write: true } : { hook: false });
      await reboot(w, { path: bootPath });
      const filed = alerts(w, s.id);
      const label = `${role}, ${bootPath}, ${conversation ? "with" : "without"} a conversation`;
      const d = filed[0]?.detail;
      check(`${label}: one owner alert with the true cause`,
        filed.length === 1 && d.cause === "restart" && d.state === "lost" && d.role === role && d.parentNudged === false && d.hasConversation === conversation, filed.map((e) => e.detail));
      check(`${label}: it is not told to carry on`, !CONTINUE.test(got(w, s.id)), got(w, s.id));
      if (w.host.isAlive(s.id)) check(`${label}: a live one is told to wait, once`, count(got(w, s.id), LOST) === 1 && got(w, s.id).includes("then wait"), got(w, s.id));
      else check(`${label}: a down one stays where the reconcile left it`, !!w.db.getSession(s.id).archivedAt, w.db.getSession(s.id).archivedAt);
      await reboot(w, { path: bootPath });
      check(`${label}: a second restart files no second alert`, alerts(w, s.id).length === 1);
      w.db.close();
    }
  }
}

// ── the alert is ended by the daemon: a person's typing, deletion, replacement ──
{
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  const s = w.svc.startAuditor("am-a");
  await reach(w, s, { write: true });
  await reboot(w, { path: "intent" }); // an auditor is not resumed after a crash
  const eng = w.db.getSession(s.id).engineSessionId;
  w.host.deliverHook(s.id, { hook_event_name: "SessionStart", session_id: eng });
  await arrives("terminal: the notice", () => { w.host.reconcile(); return typedOn(w.host, s.id, LOST).length > 0; });
  w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: typedOn(w.host, s.id, LOST)[0] });
  check("alert: Loom's own notice does not end it", resolved(w, s.id).length === 0);
  w.host.deliverHook(s.id, { hook_event_name: "Stop", session_id: eng });
  w.host.writeStdin(s.id, "here is what to do\r");
  w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: "here is what to do" });
  check("alert: a person typing in the terminal ends it", resolved(w, s.id).length === 1 && row(w, s.id)?.state === "ended", row(w, s.id));
  await reboot(w, { path: "crash" });
  check("alert: and the next restart says nothing", !TAG.test(fresh(w, s.id)) && alerts(w, s.id).length === 1, fresh(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = w.svc.startAuditor("am-a");
  await reach(w, s, { hook: false });
  await reboot(w, { path: "crash" });
  w.svc.deleteArchivedSession(s.id);
  check("alert: deleting the session ends it and drops the row", resolved(w, s.id).length === 1 && !row(w, s.id));
  w.db.close();
}

// ── a successor that lost its handoff names the retired predecessor ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const first = await w.worker("a", "recycled");
  const next = await w.svc.recycleWorker("mgr-a", first.id, `${SENTINEL} handoff`);
  await reach(w, next, { write: true });
  await reboot(w, { path: bootPath });
  check(`worker successor, ${bootPath}: the manager is given the predecessor`, got(w, "mgr-a").includes(`It replaced session ${first.id}`), got(w, "mgr-a"));
  w.db.close();
}
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  w.svc.resume("mgr-a");
  w.host.deliverHook("mgr-a", { hook_event_name: "SessionStart", session_id: "eng-mgr-a" });
  const next = await w.svc.recycleManager("mgr-a", `${SENTINEL} handoff`);
  await reach(w, next, { write: true });
  await reboot(w, { path: bootPath });
  const filed = alerts(w, next.id);
  check(`manager successor, ${bootPath}: the alert names the predecessor`, filed.length === 1 && filed[0].detail.predecessorId === "mgr-a", filed.map((e) => e.detail));
  check(`manager successor, ${bootPath}: the lost manager is not told to orchestrate on`, !CONTINUE.test(got(w, next.id)) && count(got(w, next.id), LOST) === 1, got(w, next.id));
  w.db.close();
}

// ── a lost manager still hears which of its workers are affected, and nothing that says carry on ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  w.db.db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = 'am-a'").run(`${SENTINEL} warmup`);
  w.db.setProcessState("mgr-a", "exited");
  const manager = w.svc.startManager("am-a");
  const task = w.newTask("a", "under it");
  const child = await w.svc.spawnWorker(manager.id, { agentId: "ad-a", taskId: task, kickoffPrompt: `${SENTINEL} work` });
  await reach(w, child, { hook: false }); // never written: a written, unconfirmed kickoff is queued again later, and then carried
  await reach(w, manager, { write: true });
  await reboot(w, { path: bootPath });
  const text = got(w, manager.id);
  check(`lost manager, ${bootPath}: told of itself and of its worker`, count(text, LOST) >= 1 && text.includes(child.id) && !CONTINUE.test(text), text);
  w.db.close();
}

// ── a manager that cannot come back: the owner is told of its worker ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "orphan");
  await reach(w, s, { write: true });
  w.db.db.prepare("UPDATE sessions SET engine_session_id = NULL WHERE id = 'mgr-a'").run(); // the manager can no longer be resumed
  await reboot(w, { path: bootPath });
  const filed = alerts(w, s.id);
  check(`manager gone, ${bootPath}: the owner is told of the worker`, !w.host.isAlive("mgr-a") && filed.length === 1 && filed[0].detail.role === "worker" && !!row(w, s.id)?.told_at, { alive: w.host.isAlive("mgr-a"), filed: filed.map((e) => e.detail) });
  w.db.close();
}

// ── nothing Loom filed, served or logged holds the prompt's text ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "private");
  await reach(w, s);
  const auditor = w.svc.startAuditor("am-a");
  await reach(w, auditor);
  await reboot(w, { path: "crash" });
  const rows = w.db.db.prepare("SELECT detail_json FROM orchestration_events").all().map((r) => String(r.detail_json)).join("\n");
  check("privacy: control, the losses were filed", row(w, s.id)?.state === "lost" && alerts(w, auditor.id).length === 1);
  check("privacy: no event and no row holds the text", !rows.includes(SENTINEL) && !JSON.stringify(row(w, s.id)).includes(SENTINEL));
  check("privacy: the session object carries nothing of it", !/first_?prompt/i.test(JSON.stringify(w.db.listAllSessions())));
  check("privacy: no log line holds the text", logged.length > 0 && !logged.some((l) => l.includes(SENTINEL)), logged.filter((l) => l.includes(SENTINEL)).map((l) => l.slice(0, 200)));
  w.db.close();
}

await finishAndExit(exitCode());
