// Engine-reported context window (hook `context_window.context_window_size`, claude >= 2.1.345).
// The model-name table (`contextWindowForModel`) drifts, so the daemon persists the window the ENGINE
// reports on a hook and every pct/ratio site prefers it, keeping the table as the fallback.
//
// HERMETIC + CLAUDE-FREE: real PtyHost (fake pty via the createSeamHost() seam) + real Db; hooks are
// delivered through the REAL PtyHost.deliverHook. The host's `onContextWindowReported` event is wired
// exactly as index.ts wires it (db.setContextWindowTokens) — index.ts itself is not booted here.
//
// Covers: (a) hook value persisted AND preferred over the table, (b) fallback to the table when no hook
// value has arrived, (c) a bogus value ignored (never written, never overwrites a good one).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-ctxwin-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_TEST = "1";

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const shared = await import("../../shared/dist/index.js");
const { contextPercentFor, resolveContextWindow, sanitizeHookContextWindow, contextWindowForModel } = shared;

const db = new Db(path.join(tmpHome, "test.db"));
const projId = "proj-ctxwin";
const agentId = "agent-ctxwin";
const SID = "sess-ctxwin";
const SID_NONE = "sess-ctxwin-none";
const now = new Date().toISOString();
db.insertProject({ id: projId, name: "CtxWin", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "worker", startupPrompt: "work", position: 0 });
// Haiku → the table says 200k; the measured occupancy below is 300k, so table-pct = 150 and
// hook-pct (1M window) = 30 — the two sources are distinguishable.
const MODEL = "claude-haiku-4-5-20251001";
for (const id of [SID, SID_NONE]) {
  db.insertSession({
    id, projectId: projId, agentId, engineSessionId: null, title: null, cwd: tmpHome,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: now, lastActivity: now, lastError: null, role: "worker",
    ctxInputTokens: 300_000, ctxTurns: 1, model: MODEL,
  });
}

const events = {
  onEngineSessionId(id, engineId) { db.setEngineSessionId(id, engineId); },
  onBusy() {}, onRateLimited() {}, onExit() {}, onContextStats() {},
  onContextWindowReported: (id, raw) => { db.setContextWindowTokens(id, raw); },
};
class TestPtyHost extends createSeamHost(PtyHost) {}
const host = new TestPtyHost(events);
const spawnOpts = (sessionId) => ({ sessionId, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
const winOf = (id) => db.getSession(id)?.ctxWindowTokens;
const pctOf = (id) => { const s = db.getSession(id); return contextPercentFor(s.ctxInputTokens, s.model, s.ctxWindowTokens); };

try {
  host.spawn(spawnOpts(SID));
  host.spawn(spawnOpts(SID_NONE));

  // --- pure helpers (shared) ---
  check("sanitize: 1_000_000 accepted", sanitizeHookContextWindow(1_000_000) === 1_000_000);
  check("sanitize: 200_000 accepted", sanitizeHookContextWindow(200_000) === 200_000);
  for (const bad of [0, -5, 1.5, 999, 10_000_001, 1e12, NaN, Infinity, "1000000", null, undefined, {}, [], true]) {
    check(`sanitize: ${JSON.stringify(bad) ?? String(bad)} rejected → null`, sanitizeHookContextWindow(bad) === null);
  }

  // --- (b) fallback: nothing reported yet → column NULL → table decides ---
  check("(b) fresh session: ctxWindowTokens is null (migration column present, nullable)", winOf(SID) === null);
  check("(b) no hook value: resolveContextWindow falls back to the table (haiku 200k)", resolveContextWindow(MODEL, null) === 200_000 && contextWindowForModel(MODEL) === 200_000);
  check("(b) no hook value: pct = table pct (300k/200k = 150)", pctOf(SID) === 150);
  // A hook WITHOUT the field (older engine) changes nothing.
  host.deliverHook(SID, { hook_event_name: "PreToolUse", tool_name: "Read" });
  host.deliverHook(SID, { hook_event_name: "PostToolUse", context_window: {} });
  check("(b) hooks lacking context_window leave the column null", winOf(SID) === null && pctOf(SID) === 150);

  // --- (a) persisted and preferred ---
  host.deliverHook(SID, { hook_event_name: "Stop", model: MODEL, context_window: { context_window_size: 1_000_000 } });
  check("(a) hook window persisted on the session row", winOf(SID) === 1_000_000);
  check("(a) hook window PREFERRED over the table (300k/1M = 30, not the table's 150)", pctOf(SID) === 30);
  check("(a) resolveContextWindow prefers the hook value over a model that maps to 200k", resolveContextWindow(MODEL, 1_000_000) === 1_000_000);
  check("(a) a different session that never reported is unaffected (still table: 150)", winOf(SID_NONE) === null && pctOf(SID_NONE) === 150);
  host.deliverHook(SID, { hook_event_name: "PostToolUse", tool_name: "Read", context_window: { context_window_size: 500_000 } });
  check("(a) a later report updates the persisted value (engine is the source of truth)", winOf(SID) === 500_000 && pctOf(SID) === 60);

  // --- (c) bogus values ignored; a good value is never clobbered ---
  const bogus = [0, -1, 1.5, 999, 10_000_001, 1e300, "1000000", null, {}, [], true];
  for (const b of bogus) host.deliverHook(SID, { hook_event_name: "PostToolUse", tool_name: "Read", context_window: { context_window_size: b } });
  host.deliverHook(SID, { hook_event_name: "PostToolUse", tool_name: "Read", context_window: "not-an-object" });
  host.deliverHook(SID, { hook_event_name: "PostToolUse", tool_name: "Read", context_window: null });
  check("(c) bogus hook values ignored — previously persisted good value intact", winOf(SID) === 500_000);
  host.deliverHook(SID_NONE, { hook_event_name: "Stop", context_window: { context_window_size: -42 } });
  host.deliverHook(SID_NONE, { hook_event_name: "Stop", context_window: { context_window_size: "huge" } });
  check("(c) bogus value on a session with no prior value: nothing written, table fallback holds", winOf(SID_NONE) === null && pctOf(SID_NONE) === 150);
  check("(c) db.setContextWindowTokens itself refuses a bogus value (defence in depth)", db.setContextWindowTokens(SID_NONE, 1e12) === false && winOf(SID_NONE) === null);
  // A sub-agent's hook (agent_id set) may be a different model/window — not this session's.
  host.deliverHook(SID_NONE, { hook_event_name: "PostToolUse", tool_name: "Read", agent_id: "sub-1", agent_type: "Explore", context_window: { context_window_size: 123_456 } });
  check("(c) a sub-agent's hook window is not attributed to the session", winOf(SID_NONE) === null);
  // Idempotent: re-reporting the same value is a no-op write.
  check("(a) re-reporting the same value does not rewrite", db.setContextWindowTokens(SID, 500_000) === false);
} finally {
  try { host.stop(SID, "hard"); } catch { /* ignore */ }
  try { host.stop(SID_NONE, "hard"); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the engine-reported context window is persisted, preferred over the model table, " +
    "falls back to the table when absent, and bogus values are ignored."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
