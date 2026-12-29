// Shared by the first-prompt-lost-*.mjs tests (card 96c8bd32): the two-boot world of _pause-restart-fixture.mjs,
// a fake pty that records what was typed, and hand-written transcripts. No daemon, no real engine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeWorld, check, exitCode, arrives, waitUntil, randomUUID } from "./_pause-restart-fixture.mjs";
import { finishAndExit } from "./_tmp-fixture.mjs";

export { makeWorld, check, exitCode, arrives, waitUntil, randomUUID, finishAndExit };

const { PtyHost } = await import("../dist/pty/host.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");

export const SENTINEL = "KICKSENTINEL";
export const writes = []; // every submit() on any boot's host: what was really typed into a pty
const submit = PtyHost.prototype.submit;
PtyHost.prototype.submit = function (id, text, ...rest) { writes.push([this, id, String(text)]); return submit.call(this, id, text, ...rest); };
export const logged = [];
for (const level of ["log", "warn", "error"]) {
  const real = console[level].bind(console);
  console[level] = (...args) => { logged.push(args.map(String).join(" ")); if (level === "log" && !/^(PASS|FAIL) /.test(String(args[0]))) return; real(...args); };
}

export const LOST = "[loom:first-prompt-lost]";
export const UNCHECKED = "[loom:first-prompt-unchecked]";
export const TAG = /\[loom:first-prompt-(lost|unchecked)\]/;
export const CONTINUE = /Continue your assigned task|continue your assigned task|your context is intact|Continue where you left off|continue orchestrating|Resume orchestrating|continue your platform work/;

/**
 * Returns once the clock reads later than at the call. A turn counts as from before a loss, and a prompt as given
 * before a restart, only when its stamp is strictly earlier: a quick host puts both into one millisecond.
 */
export const clockMoves = () => { const at = Date.now(); while (Date.now() === at); };

export const transcriptFile = (cwd, eng) => path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)), `${eng}.jsonl`);
/** `kind`: "absent", "header" (no user turn), "userturn", "command" (a slash command) or "unreadable". */
export const transcript = (cwd, eng, kind) => {
  if (kind === "absent") return;
  const file = transcriptFile(cwd, eng);
  if (kind === "unreadable") { fs.rmSync(file, { force: true }); fs.mkdirSync(file, { recursive: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [{ type: "mode", mode: "normal" }];
  const turn = (content) => ({ type: "user", message: { role: "user", content }, timestamp: new Date().toISOString() });
  if (kind === "userturn") lines.push(turn(SENTINEL));
  if (kind === "command") lines.push(turn("<command-name>/clear</command-name>"));
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  if (lines.length > 1) clockMoves();
};

export const typedOn = (host, id, needle) => writes.filter(([h, to, t]) => h === host && to === id && t.includes(needle)).map((x) => x[2]);

/** Put a spawned session where a restart would find it. */
export async function reach(w, session, { hook = true, t = "header", write = false, confirm = false, complete = false } = {}) {
  const host = w.host;
  const eng = randomUUID();
  if (!hook) return eng;
  // The engine records the turn AFTER Loom has typed it, so a transcript with a turn starts without it.
  const later = write && (t === "userturn" || t === "command");
  transcript(session.worktreePath ?? session.cwd, eng, later ? "header" : t);
  host.deliverHook(session.id, { hook_event_name: "SessionStart", session_id: eng });
  if (write) await waitUntil(() => typedOn(host, session.id, SENTINEL).length > 0, { label: `${session.id} kickoff typed`, timeoutMs: 20000 });
  if (later) { await new Promise((r) => setTimeout(r, 5)); transcript(session.worktreePath ?? session.cwd, eng, t); }
  if (confirm) host.deliverHook(session.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: typedOn(host, session.id, SENTINEL)[0] });
  if (complete) host.deliverHook(session.id, { hook_event_name: "Stop", session_id: eng });
  return eng;
}

export async function settle(w) {
  // Registered after the nudges' own waiters, so it resolves after their callbacks ran.
  await Promise.all(w.db.listAllSessions().map((s) => w.host.waitForMcpSeen(s.id)));
  await new Promise((r) => setImmediate(r));
}
/** Boot again, as a dead process leaves it, and wait until every deferred nudge has been handed over. */
export async function reboot(w, opts) {
  const old = w.host;
  clockMoves(); // what the boot before wrote or stamped is earlier than the new daemon
  const result = w.restart({ snapshot: true, ...opts, beforeResume: () => { old.live.clear(); opts.beforeResume?.(); } });
  await settle(w);
  return result;
}
/** Everything this boot handed to `id`, queued or typed, each distinct text once. */
export const got = (w, id) => [...new Set([
  ...w.host.sent.filter(([to]) => to === id).map((x) => x[1]),
  ...writes.filter(([h, to]) => h === w.host && to === id).map((x) => x[2]),
])].join("\n");
/** What this boot composed itself: without the redelivery of what an earlier boot queued and nobody took. */
export const fresh = (w, id) => w.host.sent.filter(([to, t]) => to === id && !String(t).startsWith("[loom:possible-duplicate")).map((x) => x[1]).join("\n");
export const count = (text, needle) => text.split(needle).length - 1;
export const alerts = (w, id) => w.db.listEventsForWorkerKinds(id, ["manager_kickoff_dropped"]);
export const resolved = (w, id) => w.db.listEventsForWorkerKinds(id, ["manager_kickoff_dropped_resolved"]);
/** The stored first-prompt row, or undefined (also before the table existed). */
export const row = (w, id) => {
  try { return w.db.db.prepare("SELECT * FROM first_prompts WHERE session_id = ?").get(id); } catch { return undefined; }
};

export async function spawnWorker(w, tag) {
  return w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: w.newTask("a", tag), kickoffPrompt: `${SENTINEL} do the task` });
}

/** A worker whose kickoff is still queued (never written) when the daemon goes down. */
export async function queuedKickoff(w, tag) {
  const s = await spawnWorker(w, tag);
  w.host.live.get(s.id).drainHeld = true;
  await reach(w, s);
  const host = w.host;
  await waitUntil(() => host.getPersistablePendingSnapshot(s.id).texts.some((t) => t.includes(SENTINEL)), { label: "kickoff queued", timeoutMs: 20000 });
  return s;
}

/** Boot the session's TUI and let it take and finish the turn holding the first text containing `needle`. */
export async function takeTurn(w, id, needle, { complete = true } = {}) {
  const eng = w.db.getSession(id).engineSessionId;
  w.host.deliverHook(id, { hook_event_name: "SessionStart", session_id: eng });
  await waitUntil(() => { w.host.reconcile(); return typedOn(w.host, id, needle).length > 0; }, { label: `${id} is typed ${needle}`, timeoutMs: 20000 });
  w.host.deliverHook(id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: typedOn(w.host, id, needle).at(-1) });
  if (complete) w.host.deliverHook(id, { hook_event_name: "Stop", session_id: eng });
}
