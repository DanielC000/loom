// Card 165c2ee4 — a SessionStart hook's session_id is attacker-influenced (anything holding the session's
// hook token). It is persisted, later placed after `--resume` on the claude argv, names `<id>.jsonl`, and
// was logged raw. HERMETIC: fake pty seam, real PtyHost state machine + real Db + real SessionService
// (the same onEngineSessionId wiring index.ts uses), no daemon, no real claude.
//
// Asserts: a refused id (`--x`, `--add-dir=/`, 1 MiB, newline, slash / `..` shaped, empty, non-string)
// persists nothing, files no engine_session_rotated event, broadcasts nothing, logs no raw value, and the
// session STILL becomes ready. A real UUID persists exactly as before (incl. the rotation row).
//
// RUN: pnpm --filter @loom/daemon build, then node test/engine-session-id-validation.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RUN_SUFFIX = `${Date.now()}-${process.pid}`;
const tmpHome = path.join(os.tmpdir(), `loom-eidv-${RUN_SUFFIX}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(os.tmpdir(), `loom-eidv-home-${RUN_SUFFIX}`);
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { PtyHost, isValidEngineSessionId } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const logs = [];
const capture = (...a) => { logs.push(a.map(String).join(" ")); };
const realLog = console.log, realWarn = console.warn;
console.log = (...a) => { capture(...a); realLog(...a); };
console.warn = (...a) => { capture(...a); realWarn(...a); };

const db = new Db(path.join(tmpHome, "test.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "mgr", startupPrompt: "x", position: 0 });
let sessions;
const idEvents = [], readyIds = [];
const events = {
  onEngineSessionId(id, engineId, prev) { idEvents.push({ id, engineId, prev }); db.setEngineSessionId(id, engineId); if (prev) sessions.handleEngineSessionRotated(id, prev, engineId); },
  onReady(id) { readyIds.push(id); },
  onBusy() {}, onRateLimited() {}, onExit() {}, onContextStats() {},
};
const host = new (createSeamHost(PtyHost))(events);
sessions = new SessionService(db, host, new OrchestrationControl());

let n = 0;
async function freshSession() {
  const id = `s-${++n}`;
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", ctxInputTokens: null, ctxTurns: null, model: null });
  host.spawn({ sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  return id;
}
async function waitReady(id) {
  const deadline = Date.now() + 8000;
  while (!readyIds.includes(id) && Date.now() < deadline) await sleep(25);
  return readyIds.includes(id);
}
const rotatedRows = (id) => db.listEventsForWorker(id).filter((e) => e.kind === "engine_session_rotated").length;

const BAD = {
  "--x": "--x",
  "--add-dir=/": "--add-dir=/",
  "1 MiB": "a".repeat(1024 * 1024),
  "129 chars": "a".repeat(129),
  "newline": "abc\nFAKE-LOG-LINE",
  "CRLF": "abc\r\ninjected",
  "slash": "../../etc/passwd",
  "backslash": "..\\..\\x",
  "dotdot": "..",
  "leading dot": ".hidden",
  "space": "abc def",
  "empty": "",
};
try {
  const REAL = "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90";
  check("validator accepts a canonical UUID", isValidEngineSessionId(REAL));
  check("validator accepts a legacy fixture-shaped id", isValidEngineSessionId("eng-m1-b"));
  for (const [label, v] of Object.entries(BAD)) check(`validator refuses ${label}`, !isValidEngineSessionId(v));
  check("validator refuses a non-string", !isValidEngineSessionId(42) && !isValidEngineSessionId(null) && !isValidEngineSessionId(undefined));

  for (const [label, v] of Object.entries(BAD)) {
    logs.length = 0;
    const sid = await freshSession();
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: v });
    const snap = logs.slice(); // before check() prints its own labelled lines through the captured console
    check(`${label}: nothing persisted`, db.getSession(sid)?.engineSessionId == null);
    check(`${label}: onEngineSessionId never fired`, !idEvents.some((e) => e.id === sid));
    check(`${label}: no engine_session_rotated row`, rotatedRows(sid) === 0);
    check(`${label}: no raw value in any log line`, !snap.some((l) => (v.length > 0 && l.includes(v.slice(0, 40))) || l.includes("FAKE-LOG-LINE") || l.includes("injected")));
    check(`${label}: refusal logged by length`, snap.some((l) => l.includes("REFUSED") && l.includes(`len=${v.length}`)));
    check(`${label}: session still becomes ready`, await waitReady(sid));
  }

  // Non-string ids (a JSON body can carry any type): refused, nothing persisted, session still ready.
  for (const [label, v] of [["number 42", 42], ["object {}", {}], ["array", ["--x"]], ["boolean", true]]) {
    logs.length = 0;
    const sid = await freshSession();
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: v });
    const snap = logs.slice();
    check(`non-string ${label}: nothing persisted`, db.getSession(sid)?.engineSessionId == null && !idEvents.some((e) => e.id === sid));
    check(`non-string ${label}: refusal logged without the value`, snap.some((l) => l.includes("REFUSED") && l.includes("<non-string")));
    check(`non-string ${label}: session still becomes ready`, await waitReady(sid));
  }

  // Refused AFTER a good capture: the previous id survives, no rotation row.
  {
    const sid = await freshSession();
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: REAL });
    check("good UUID persists", db.getSession(sid)?.engineSessionId === REAL);
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: "--resume=evil" });
    check("forged id after a good one leaves the good id", db.getSession(sid)?.engineSessionId === REAL);
    check("forged id after a good one files no rotation row", rotatedRows(sid) === 0);
    const REAL2 = "1c4a7b63-0d2f-4e8b-9a21-3b6f7d8e9ca1";
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: REAL2 });
    check("a genuine UUID rotation still persists + files the row", db.getSession(sid)?.engineSessionId === REAL2 && rotatedRows(sid) === 1);
    check("good session becomes ready", await waitReady(sid));
  }
  // Hostile hook_event_name must not reach the log raw either.
  {
    logs.length = 0;
    const sid = await freshSession();
    host.deliverHook(sid, { hook_event_name: "Stop\nFORGED-LINE", session_id: REAL });
    check("hostile hook_event_name not logged raw", !logs.some((l) => l.includes("FORGED-LINE")));
  }
} finally {
  console.log = realLog; console.warn = realWarn;
  try { for (let i = 1; i <= n; i++) host.stop?.(`s-${i}`); } catch {}
  try { db.close?.(); } catch {}
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); fs.rmSync(sandboxHome, { recursive: true, force: true }); } catch {}
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
