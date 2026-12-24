import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card b3412074 — PermissionDenied / Notification / PreCompact / PostCompact / Interrupt hooks.
//
// Layers: (A) the real settings writer registers all five and the written file validates; (B) fixture
// payloads go through the REAL PtyHost.deliverHook (seam host, fake pty) into a REAL SessionService + Db
// (durable events, manager nudge, bounding, idle_prompt suppression, busy FSM untouched, throwing-DB
// containment, rotation↔compaction correlation); (C) hook-relay.mjs exits 0 and relays nothing on a dead port.
//
// RUN: pnpm build (repo root) then `node test/engine-hook-events.mjs` from packages/daemon.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-ehe-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
fs.mkdirSync(path.join(tmpHome, "tmp", "settings"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { writeSessionSettings, sessionSettingsPath } = await import("../dist/pty/claude-settings.js");

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

try {
  // ---- (A) settings writer
  {
    const sid = `ehe-set-${sfx}`;
    const file = writeSessionSettings(sid, { mode: "acceptEdits", allow: [], deny: [] }, "tok");
    const hooks = JSON.parse(fs.readFileSync(file, "utf8")).hooks;
    for (const ev of ["PermissionDenied", "Notification", "PreCompact", "PostCompact", "Interrupt"]) {
      const g = hooks[ev];
      check(`A: settings register ${ev} through the generic relay, no matcher`,
        Array.isArray(g) && g.length === 1 && g[0].matcher === undefined && /hook-relay\.mjs/.test(g[0].hooks[0].command) && g[0].hooks[0].command.endsWith(" tok"));
    }
    check("A: negative control — a hook name we did not register is absent", hooks.NotARealHook === undefined);
    check("A: the pre-existing hooks are untouched (Stop/StopFailure/SessionStart/UserPromptSubmit)",
      ["Stop", "StopFailure", "SessionStart", "UserPromptSubmit"].every((e) => Array.isArray(hooks[e])));
    check("A: sessionSettingsPath names the file just written", path.resolve(sessionSettingsPath(sid)) === path.resolve(file));
  }

  // ---- (B) deliverHook → SessionService → Db
  const db = new Db();
  const proj = `ehe-proj-${sfx}`, agent = `ehe-ag-${sfx}`;
  const now = new Date().toISOString();
  db.insertProject({ id: proj, name: proj, repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agent, projectId: proj, name: "t", startupPrompt: "", position: 0 });
  const mkSession = (o) => db.insertSession({
    id: o.id, projectId: proj, agentId: agent, engineSessionId: `eng-${o.id}`, title: null, cwd: os.tmpdir(),
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: o.role ?? null, parentSessionId: o.parentSessionId ?? null, taskId: o.taskId ?? null,
    worktreePath: null, branch: null,
  });
  const nudges = [];
  class TestSessions extends SessionService {
    enqueueSystemNudge(id, text, ctx) { nudges.push({ id, text, ctx }); return { delivered: true }; }
  }
  const sessions = new TestSessions(db, {}, new OrchestrationControl());
  const busyEdges = [];
  const events = {
    onEngineSessionId() {}, onBusy(id, b) { busyEdges.push([id, b]); }, onContextStats() {}, onRateLimited() {}, onExit() {},
    onEngineHookEvent(id, info) { sessions.handleEngineHookEvent(id, info); },
  };
  class TestHost extends createSeamHost(PtyHost) {}
  const host = new TestHost(events);
  const spawn = (id) => host.spawn({
    sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker",
  });
  const mgr = `ehe-mgr-${sfx}`, wkr = `ehe-wkr-${sfx}`, task = `ehe-task-${sfx}`;
  mkSession({ id: mgr, role: "manager" });
  mkSession({ id: wkr, role: "worker", parentSessionId: mgr, taskId: task });
  spawn(wkr);
  const evs = (kind) => db.listEventsForWorker(wkr).filter((e) => e.kind === kind);

  // PermissionDenied
  host.deliverHook(wkr, { hook_event_name: "PermissionDenied", session_id: "eng-w", tool_name: "Bash", tool_input: { command: "rm -rf /" }, tool_use_id: "tu1", reason: "[Destructive or Unwanted Actions] wipes disk\u001b[31m", permission_mode: "auto" });
  const pd = evs("permission_denied");
  check("PermissionDenied: one durable event filed under the worker, managerSessionId = parent, taskId = task",
    pd.length === 1 && pd[0].workerSessionId === wkr && pd[0].managerSessionId === mgr && pd[0].taskId === task);
  check("PermissionDenied: detail carries tool + the `reason` field (control chars stripped), never tool_input",
    pd[0]?.detail?.toolName === "Bash" && /^\[Destructive or Unwanted Actions\] wipes disk/.test(pd[0].detail.reason) && !/\u001b/.test(pd[0].detail.reason)
      && pd[0].detail.permissionMode === "auto" && JSON.stringify(pd[0].detail).indexOf("rm -rf") === -1);
  check("PermissionDenied: the manager gets ONE warning nudge with the reason quoted as data",
    nudges.length === 1 && nudges[0].id === mgr && nudges[0].ctx.kind === "warning" && /^\[loom:permission-denied\]/.test(nudges[0].text)
      && nudges[0].text.includes(JSON.stringify("Bash")) && /untrusted engine text/.test(nudges[0].text));
  // bounding
  host.deliverHook(wkr, { hook_event_name: "PermissionDenied", tool_name: "x".repeat(5000), reason: "y".repeat(5000) });
  const pd2 = evs("permission_denied")[1];
  check("PermissionDenied: an oversized reason/tool name is bounded (<= 500 / 120 chars + marker)",
    pd2.detail.reason.length < 560 && pd2.detail.toolName.length < 180);
  // a parentless session: durable event, no nudge
  const solo = `ehe-solo-${sfx}`; mkSession({ id: solo, role: "manager" }); spawn(solo);
  const before = nudges.length;
  host.deliverHook(solo, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: "r" });
  check("PermissionDenied: a session with no parent files the event (self-filed) and nudges nobody",
    db.listEventsForWorker(solo).filter((e) => e.kind === "permission_denied").length === 1 && nudges.length === before);

  check("PermissionDenied: nudge text states only what Loom knows — no unverified retry claim",
    /denied by auto mode/.test(nudges[0].text) && !/retry/i.test(nudges[0].text));
  check("PermissionDenied: the bounding denial above was still RECORDED but NOT nudged (throttled: 2 events, 1 nudge)",
    evs("permission_denied").length === 2 && nudges.length === 1);

  // nudge throttle: a burst of 5 → 1 nudge + 5 events; after the window → 2nd nudge carrying the suppressed count
  {
    const { PERMISSION_DENIED_NUDGE_WINDOW_MS } = await import("../dist/sessions/service.js");
    const bw = `ehe-burst-${sfx}`; mkSession({ id: bw, role: "worker", parentSessionId: mgr, taskId: task }); spawn(bw);
    const realNow = Date.now; let t = realNow.call(Date);
    Date.now = () => t;
    try {
      const n0 = nudges.length;
      for (let i = 0; i < 5; i++) { t += 1000; host.deliverHook(bw, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: `denied ${i}` }); }
      const burst = nudges.slice(n0);
      check("Throttle: a burst of 5 denials files 5 events but pushes exactly 1 nudge",
        db.listEventsForWorker(bw).filter((e) => e.kind === "permission_denied").length === 5 && burst.length === 1 && !/more denial/.test(burst[0].text));
      t += PERMISSION_DENIED_NUDGE_WINDOW_MS - 10_000;
      host.deliverHook(bw, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: "inside window" });
      check("Throttle: a denial still inside the window is suppressed (negative control: no early 2nd nudge)", nudges.length - n0 === 1);
      t += 20_000;
      host.deliverHook(bw, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: "after window" });
      const after = nudges.slice(n0);
      check("Throttle: the first denial after the window pushes a 2nd nudge that reports 5 suppressed (4 burst + 1 in-window)",
        after.length === 2 && /\+5 more denials since the last notice/.test(after[1].text) && /after window/.test(after[1].text));
      t += 1000;
      host.deliverHook(bw, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: "again" });
      check("Throttle: the suppressed counter resets after it is reported (next in-window denial is silent)", nudges.length - n0 === 2);
      // per-session scope: another worker is not throttled by this one
      const bw2 = `ehe-burst2-${sfx}`; mkSession({ id: bw2, role: "worker", parentSessionId: mgr }); spawn(bw2);
      host.deliverHook(bw2, { hook_event_name: "PermissionDenied", tool_name: "Bash", reason: "other worker" });
      check("Throttle: the window is per worker session, not global", nudges.length - n0 === 3);
    } finally { Date.now = realNow; }
  }

  // Notification
  host.deliverHook(wkr, { hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash", title: "Permission" });
  const nt = evs("engine_notification");
  check("Notification: a permission_prompt notification is recorded with type + bounded message",
    nt.length === 1 && nt[0].detail.notificationType === "permission_prompt" && /needs your permission/.test(nt[0].detail.message));
  const busyBefore = busyEdges.length;
  host.deliverHook(wkr, { hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting for your input" });
  check("Notification: idle_prompt is NOT recorded (negative control for the type filter)", evs("engine_notification").length === 1);
  check("Notification: idle_prompt changes no busy state (not a turn boundary)", busyEdges.length === busyBefore);
  host.deliverHook(wkr, { hook_event_name: "Notification", notification_type: "bad type with spaces\n", message: 42 });
  const nt2 = evs("engine_notification")[1];
  check("Notification: a malformed type is dropped and a non-string message ignored",
    nt2?.detail?.notificationType === undefined && nt2?.detail?.message === undefined);

  // PreCompact / PostCompact
  host.deliverHook(wkr, { hook_event_name: "PreCompact", trigger: "manual", custom_instructions: "keep the todo list" });
  host.deliverHook(wkr, { hook_event_name: "PostCompact", trigger: "manual", compact_summary: "S".repeat(1234) });
  const cs = evs("compaction_started"), cc = evs("compaction_completed");
  check("PreCompact: recorded with trigger; custom_instructions text NOT stored, only its presence",
    cs.length === 1 && cs[0].detail.trigger === "manual" && cs[0].detail.hasCustomInstructions === true && JSON.stringify(cs[0].detail).indexOf("todo") === -1);
  check("PostCompact: recorded with trigger and summary LENGTH only (summary text never stored)",
    cc.length === 1 && cc[0].detail.trigger === "manual" && cc[0].detail.summaryChars === 1234 && JSON.stringify(cc[0].detail).indexOf("SSSS") === -1);
  host.deliverHook(wkr, { hook_event_name: "PreCompact", trigger: "auto" });
  check("PreCompact: auto trigger, no custom instructions → hasCustomInstructions false", evs("compaction_started")[1].detail.hasCustomInstructions === false);

  // rotation ↔ compaction correlation (hook evidence vs heuristic fallback)
  sessions.handleEngineSessionRotated(wkr, "eng-old", "eng-new");
  const rot = evs("engine_session_rotated")[0];
  check("Rotation after a compaction hook: labelled viaCompaction:true from the hook evidence", rot?.detail?.viaCompaction === true);
  const wk2 = `ehe-wkr2-${sfx}`; mkSession({ id: wk2, role: "worker", parentSessionId: mgr });
  sessions.handleEngineSessionRotated(wk2, "a", "b");
  const rot2 = db.listEventsForWorker(wk2).find((e) => e.kind === "engine_session_rotated");
  check("Rotation with NO compaction hook (engine that sends none): detail byte-identical to before — no viaCompaction guess",
    rot2 && !("viaCompaction" in rot2.detail) && rot2.detail.previousEngineSessionId === "a" && rot2.detail.newEngineSessionId === "b");

  // Interrupt
  host.deliverHook(wkr, { hook_event_name: "Interrupt", source: "user", reason: "stop", via: "terminal" });
  host.deliverHook(wkr, { hook_event_name: "Interrupt", source: "x".repeat(200), reason: "stop" });
  const it = evs("turn_interrupted");
  check("Interrupt: recorded with source/reason/via", it.length === 2 && it[0].detail.source === "user" && it[0].detail.reason === "stop" && it[0].detail.via === "terminal");
  check("Interrupt: an over-long / non-identifier source is dropped", it[1].detail.source === undefined && it[1].detail.reason === "stop");

  // FSM untouched
  check("FSM: none of the five hooks raised or lowered busy", busyEdges.length === busyBefore);

  // negative control: other hooks never file these kinds
  const nWk = `ehe-neg-${sfx}`; mkSession({ id: nWk, role: "worker", parentSessionId: mgr }); spawn(nWk);
  host.deliverHook(nWk, { hook_event_name: "SessionStart", session_id: "eng-n" });
  host.deliverHook(nWk, { hook_event_name: "UserPromptSubmit", session_id: "eng-n", prompt: "hi" });
  const kinds = new Set(["permission_denied", "engine_notification", "compaction_started", "compaction_completed", "turn_interrupted"]);
  check("Negative control: SessionStart/UserPromptSubmit file none of the new kinds", db.listEventsForWorker(nWk).every((e) => !kinds.has(e.kind)));

  // throwing DB contained
  {
    class ThrowingDb {
      // Read by SessionService's constructor: the answer of a database that holds no stored pause.
      pauseStore() { return { read: () => undefined, write() {}, keepUnreadable() {}, inTransaction: () => false }; }
      getSession() { return undefined; }
      appendEvent() { throw new Error("db down"); }
    }
    let sT;
    const hostT = new (createSeamHost(PtyHost))({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, onEngineHookEvent(i, x) { sT.handleEngineHookEvent(i, x); } });
    sT = new SessionService(new ThrowingDb(), {}, new OrchestrationControl());
    const T = `ehe-thr-${sfx}`;
    hostT.spawn({ sessionId: T, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker" });
    let threw = false;
    try { for (const h of ["PermissionDenied", "Notification", "PreCompact", "PostCompact", "Interrupt"]) hostT.deliverHook(T, { hook_event_name: h, notification_type: "auth_success" }); } catch { threw = true; }
    check("Containment: a throwing DB never propagates out of deliverHook for any of the five hooks", !threw);
    hostT.deliverHook(T, { hook_event_name: "SessionStart", session_id: "eng-t" });
    check("Containment: a later SessionStart is still processed", hostT.live.get(T).sessionStartObserved === true);
  }

  // ---- (C) relay: dead port → exit 0, prints nothing (so PreCompact adds no summary instructions)
  {
    const relay = fileURLToPath(new URL("../assets/hook-relay.mjs", import.meta.url));
    const r = spawnSync(process.execPath, [relay, "sid", "1", "tok"], { input: JSON.stringify({ hook_event_name: "PermissionDenied", reason: "r" }), encoding: "utf8", timeout: 20000 });
    check("C: relay exits 0 with no stdout when the daemon is unreachable", r.status === 0 && r.stdout === "");
    const r2 = spawnSync(process.execPath, [relay, "sid", "1", "tok"], { input: "not json", encoding: "utf8", timeout: 20000 });
    check("C: relay exits 0 on malformed hook JSON", r2.status === 0 && r2.stdout === "");
  }
} catch (e) {
  console.error("FAIL  unexpected throw:", e);
  failures++;
}

try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
