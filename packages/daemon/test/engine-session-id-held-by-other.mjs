// Card 081a51d2 — a session holding its own hook token must not be able to make Loom persist (and later
// `--resume`) ANOTHER session row's engine session id. HERMETIC: fake pty seam, real PtyHost state machine
// + real Db + real SessionService (the same onEngineSessionId/refusal wiring index.ts uses), no daemon,
// no real claude/codex.
//
// Asserts: a SessionStart (first capture AND rotation, case variants included) reporting an id another row
// holds — in ANY state, archived included — persists nothing, broadcasts nothing, logs no raw id, files ONE
// durable `engine_session_id_refused` event per (spawn, id) on the REFUSING row (len+hash only, never the id
// or the holder's row id), and leaves the session ready. A codex-rollout capture is EXEMPT (ADR 184fd82e): it
// adopts the held id and files an `engine_session_id_collision` event. Controls: a fresh id, a rotation of the
// row's OWN id to a fresh id, a same-id (or same-id-other-case) re-report, and a fork row are all accepted.
//
// RUN: pnpm --filter @loom/daemon build, then node test/engine-session-id-held-by-other.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RUN_SUFFIX = `${Date.now()}-${process.pid}`;
const tmpHome = path.join(os.tmpdir(), `loom-eidh-${RUN_SUFFIX}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(os.tmpdir(), `loom-eidh-home-${RUN_SUFFIX}`);
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const logs = [];
const realLog = console.log, realWarn = console.warn;
console.log = (...a) => { logs.push(a.map(String).join(" ")); realLog(...a); };
console.warn = (...a) => { logs.push(a.map(String).join(" ")); realWarn(...a); };

const db = new Db(path.join(tmpHome, "test.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "mgr", startupPrompt: "x", position: 0 });
let sessions;
const idEvents = [], readyIds = [];
// Mirrors index.ts's PtyHost wiring for these callbacks (db write + rotation row + the refusal pair).
const events = {
  onEngineSessionId(id, engineId, prev) { idEvents.push({ id, engineId, prev }); db.setEngineSessionId(id, engineId); if (prev) sessions.handleEngineSessionRotated(id, prev, engineId); },
  isEngineIdHeldByOtherSession: (engineId, sessionId) => db.isEngineSessionIdHeldByOther(engineId, sessionId),
  onEngineSessionIdRefused: (sessionId, info) => sessions.handleEngineSessionIdRefused(sessionId, info),
  onEngineSessionIdCollision: (sessionId, info) => sessions.handleEngineSessionIdCollision(sessionId, info),
  onReady(id) { readyIds.push(id); },
  onBusy() {}, onRateLimited() {}, onExit() {}, onContextStats() {},
};
const host = new (createSeamHost(PtyHost))(events);
sessions = new SessionService(db, host, new OrchestrationControl());

let n = 0;
function insertRow(engineSessionId) {
  const id = `s-${++n}`;
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId, title: null, cwd: tmpHome, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", ctxInputTokens: null, ctxTurns: null, model: null });
  return id;
}
const spawnOpts = (sid, extra = {}) => ({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...extra });
function freshSession() { const id = insertRow(null); host.spawn(spawnOpts(id)); return id; }
async function waitReady(id) {
  const deadline = Date.now() + 8000;
  while (!readyIds.includes(id) && Date.now() < deadline) await sleep(25);
  return readyIds.includes(id);
}
const refusedRows = (id) => db.listEventsForWorker(id).filter((e) => e.kind === "engine_session_id_refused");
const rotatedRows = (id) => db.listEventsForWorker(id).filter((e) => e.kind === "engine_session_rotated").length;
const subscribe = (sid) => { const seen = []; host.live.get(sid).subscribers.add({ onControl: (e) => seen.push(e), onData() {}, onExit() {} }); return seen; };

const VICTIM = "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90";
const FRESH = "1c4a7b63-0d2f-4e8b-9a21-3b6f7d8e9ca1";
const FRESH2 = "2d5b8c74-1e30-4f9c-8b32-4c7a8e9fadb2";
try {
  // (1) FIRST capture of an id another (live) row holds.
  {
    const victim = insertRow(VICTIM);
    logs.length = 0;
    const sid = freshSession();
    const seen = subscribe(sid);
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: VICTIM });
    const snap = logs.slice();
    check("first capture of a held id: nothing persisted", db.getSession(sid)?.engineSessionId == null);
    check("first capture of a held id: onEngineSessionId never fired", !idEvents.some((e) => e.id === sid));
    check("first capture of a held id: live id not set", host.live.get(sid).engineSessionId == null);
    check("first capture of a held id: no sessionId broadcast", !seen.some((e) => e.type === "sessionId"));
    check("first capture of a held id: the victim row is untouched", db.getSession(victim)?.engineSessionId === VICTIM);
    // (the pre-existing per-hook `[hook] … session_id=` line logs a SHAPE-VALID id by design; this card's
    // own refusal/rotation lines are what must stay id-free)
    check("first capture of a held id: no refusal/rotation log line carries the raw id", !snap.some((l) => !l.startsWith("[hook]") && l.includes(VICTIM)));
    check("first capture of a held id: refusal logged", snap.some((l) => l.includes("REFUSED") && l.includes("held by another session")));
    const rows = refusedRows(sid);
    check("first capture of a held id: exactly ONE durable refusal event on the refusing row", rows.length === 1);
    // `projectId` is stamped by appendEvent itself for every DURABLE_AUDIT kind (decision 9f7f2b50).
    check("refusal event detail is {reason, source, len, hash} (+ appendEvent's own projectId) only",
      JSON.stringify(Object.keys(rows[0]?.detail ?? {}).filter((k) => k !== "projectId").sort()) === JSON.stringify(["hash", "len", "reason", "source"]) &&
      rows[0].detail.reason === "held-by-another-session" && rows[0].detail.source === "claude-hook" && rows[0].detail.len === VICTIM.length && /^[0-9a-f]{8}$/.test(rows[0].detail.hash));
    check("refusal event carries neither the id nor the holder's row id", !JSON.stringify(rows[0]).includes(VICTIM) && !JSON.stringify(rows[0]).includes(victim));
    check("the victim row gets no refusal event", refusedRows(victim).length === 0);
    check("a refused id never gates readiness", await waitReady(sid));
  }

  // (2) held by an ARCHIVED / exited row is still held.
  {
    const dead = insertRow(FRESH2);
    db.setProcessState(dead, "exited");
    db.archiveSession(dead, now);
    const sid = freshSession();
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: FRESH2 });
    check("an id held by an archived+exited row is refused", db.getSession(sid)?.engineSessionId == null && refusedRows(sid).length === 1);
  }

  // (2b) CASE-INSENSITIVE: NTFS resolves an UPPER-cased id to the victim's lowercase transcript file, so a
  // case-variant of a held id is the same id. Upper and mixed case are both refused, nothing written.
  {
    const LOWER = "8db1e3da-7e96-4f52-8a98-a2d0e0e5f3b8";
    const holder = insertRow(LOWER);
    for (const [label, variant] of [["UPPER", LOWER.toUpperCase()], ["mixed", "8Db1E3dA-7E96-4f52-8A98-a2D0e0E5f3B8"]]) {
      const sid = freshSession();
      host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: variant });
      check(`case-variant (${label}) of a held id: nothing persisted`, db.getSession(sid)?.engineSessionId == null && host.live.get(sid).engineSessionId == null);
      check(`case-variant (${label}) of a held id: one refusal event`, refusedRows(sid).length === 1);
      check(`case-variant (${label}) of a held id: the holder is untouched`, db.getSession(holder)?.engineSessionId === LOWER);
    }
    check("control: the holder's lowercase id is itself held (predicate sanity)", db.isEngineSessionIdHeldByOther(LOWER, "someone-else") === true && db.isEngineSessionIdHeldByOther(LOWER, holder) === false);
  }

  // (3) ROTATION to an id another row holds is refused; the row keeps its own id; no rotation row.
  {
    const sid = freshSession();
    const OWN = "3e6c9d85-2f41-4a0d-9c43-5d8b9fa0bec3";
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: OWN });
    check("control: a fresh id persists on first capture", db.getSession(sid)?.engineSessionId === OWN);
    logs.length = 0;
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: VICTIM });
    const rotSnap = logs.slice();
    check("rotation to a held id: NO 'ROTATED … ->' / 'updating tracked id' line is logged for a refused id", !rotSnap.some((l) => l.includes("ROTATED") || l.includes("updating tracked id")));
    check("rotation to a held id: no non-[hook] log line carries the raw refused id", !rotSnap.some((l) => !l.startsWith("[hook]") && l.includes(VICTIM)));
    check("rotation to a held id: the row keeps its own id", db.getSession(sid)?.engineSessionId === OWN && host.live.get(sid).engineSessionId === OWN);
    check("rotation to a held id: no engine_session_rotated row", rotatedRows(sid) === 0);
    const rows = refusedRows(sid);
    check("rotation to a held id: one refusal event, source=rotation", rows.length === 1 && rows[0].detail.source === "rotation");

    // Dedupe: the same refused id repeated (any case) stays ONE event per (spawn, id); a second, DISTINCT
    // held id in the same spawn files its OWN event.
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: VICTIM });
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: VICTIM.toUpperCase() });
    check("repeats of one refused id (any case) file ONE refusal event per spawn", refusedRows(sid).length === 1);
    const SECOND_HELD = "9e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
    insertRow(SECOND_HELD);
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: SECOND_HELD });
    check("a second, DISTINCT held id in the same spawn files its OWN refusal event", refusedRows(sid).length === 2 && db.getSession(sid)?.engineSessionId === OWN);
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: SECOND_HELD });
    check("...and that second id is itself deduped on repeat", refusedRows(sid).length === 2);

    // (4) Controls: the row's OWN rotation to a fresh id, and a same-id re-report, are still accepted.
    logs.length = 0;
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: FRESH });
    check("control: an ACCEPTED rotation still logs the ROTATED line", logs.some((l) => l.includes("ROTATED mid-session")));
    check("control: rotation of the row's own id to a FRESH id is still accepted + audited", db.getSession(sid)?.engineSessionId === FRESH && rotatedRows(sid) === 1);
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: FRESH });
    check("control: a same-id re-report is a no-op (no refusal, no extra rotation row)", refusedRows(sid).length === 2 && rotatedRows(sid) === 1);

    // A row re-reporting its OWN id in a DIFFERENT case is a no-op that keeps the stored case: no write, no
    // ROTATED line, no rotation row, no refusal — through the hook and through the sink.
    const before = idEvents.length;
    logs.length = 0;
    host.deliverHook(sid, { hook_event_name: "SessionStart", session_id: FRESH.toUpperCase() });
    check("own id re-reported in UPPER case: stored case kept, nothing written", db.getSession(sid)?.engineSessionId === FRESH && host.live.get(sid).engineSessionId === FRESH && idEvents.length === before);
    check("own id re-reported in UPPER case: no ROTATED line, no rotation row, no refusal", !logs.some((l) => l.includes("ROTATED")) && rotatedRows(sid) === 1 && refusedRows(sid).length === 2);
    check("own id in a different case through the sink: accepted as a no-op (no write)", host.commitEngineSessionId(sid, host.live.get(sid), FRESH.toUpperCase(), null, "SessionStart") === true && idEvents.length === before && db.getSession(sid)?.engineSessionId === FRESH);
  }

  // (5) fork shape: the fork row is seeded with its OWN pre-assigned id (buildSpawnArgs: --resume <src>
  // --fork-session --session-id <new>) while the SOURCE row holds the source id.
  {
    const SRC = "4f7dae96-3a52-4b1e-8d54-6e9caba1cfd4", FORK = "5a8eb0a7-4b63-4c2f-9e65-7fadbcb2d0e5";
    const src = insertRow(SRC);
    const fork = insertRow(FORK);
    host.spawn(spawnOpts(fork, { resumeId: SRC, fork: true, forkSessionId: FORK }));
    host.deliverHook(fork, { hook_event_name: "SessionStart", session_id: FORK });
    check("fork: the fork's own id reported at SessionStart is accepted (no refusal)", refusedRows(fork).length === 0 && db.getSession(fork)?.engineSessionId === FORK);
    host.deliverHook(fork, { hook_event_name: "SessionStart", session_id: SRC });
    check("fork: a SessionStart reporting the SOURCE's id is refused (the fork row keeps its own id)", db.getSession(fork)?.engineSessionId === FORK && refusedRows(fork).length === 1);
    check("fork: the source row is untouched", db.getSession(src)?.engineSessionId === SRC);
  }

  // (5b) LEGACY SHARING: two rows already store the same id (the live DB has one such pair, both archived).
  // A row that resumes with that id and re-reports it is a no-op: accepted, nothing written, no refusal.
  {
    const LEGACY = "7ca0d2c9-6d85-4e41-9f87-91cfdfd4f2a7";
    const a = insertRow(LEGACY), b = insertRow(LEGACY);
    host.spawn(spawnOpts(a, { resumeId: LEGACY }));
    const before = idEvents.length;
    host.deliverHook(a, { hook_event_name: "SessionStart", session_id: LEGACY });
    check("legacy shared id: the row re-reporting its OWN stored id is accepted (no refusal event)", refusedRows(a).length === 0);
    check("legacy shared id: nothing written (onEngineSessionId never fired)", idEvents.length === before);
    check("legacy shared id: both rows keep the id", db.getSession(a)?.engineSessionId === LEGACY && db.getSession(b)?.engineSessionId === LEGACY);
    check("legacy shared id: the sink itself also accepts the row's own stored id", host.commitEngineSessionId(a, host.live.get(a), LEGACY, null, "SessionStart") === true && refusedRows(a).length === 0);
  }

  // (6) codex capture goes through the same sink but is EXEMPT from the refusal (ADR 184fd82e; the REAL
  // capture-ladder path is covered in codex-capture-held-engine-id.mjs): a held id is ADOPTED and one
  // engine_session_id_collision event is recorded on the adopting row.
  {
    const sid = freshSession();
    const ok = host.commitEngineSessionId(sid, host.live.get(sid), VICTIM, null, "codex rollout");
    check("codex capture of a held id: commit returns true, id adopted", ok === true && db.getSession(sid)?.engineSessionId === VICTIM);
    check("codex capture of a held id: NO refusal event", refusedRows(sid).length === 0);
    const coll = db.listEventsForWorker(sid).filter((e) => e.kind === "engine_session_id_collision");
    check("codex capture of a held id: one collision event, source=codex-capture, no id/holder", coll.length === 1 && coll[0].detail.source === "codex-capture" && !JSON.stringify(coll[0]).includes(VICTIM));
    const ok2 = host.commitEngineSessionId(sid, host.live.get(sid), "6b9fc1b8-5c74-4d30-8f76-80becec3e1f6", null, "codex rollout");
    check("control: codex capture of a fresh id is accepted", ok2 === true);
  }
} finally {
  console.log = realLog; console.warn = realWarn;
  try { for (let i = 1; i <= n; i++) host.stop?.(`s-${i}`); } catch {}
  try { db.close?.(); } catch {}
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); fs.rmSync(sandboxHome, { recursive: true, force: true }); } catch {}
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
