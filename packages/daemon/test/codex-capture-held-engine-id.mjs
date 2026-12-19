import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 081a51d2 / ADR 184fd82e — the REAL codex capture path (`PtyHost#captureCodexEngineSessionId` -> the
// shared `commitEngineSessionId` sink -> the index.ts-shaped db/service wiring), not a direct sink call.
//
// CONTRACT: a codex rollout id comes from `session_meta` ON DISK, not from an agent-supplied hook body, and an
// in-scan "already claimed" rejection recreates the regression ADR 184fd82e rules out (the rightful owner left
// unresumable, or an undetectable two-way swap). So a codex-capture id ANOTHER row already holds is ADOPTED,
// exactly as before this card, and ONE durable `engine_session_id_collision` event is recorded on the adopting
// row (len+hash only: never the id, never the holder). Nothing is refused on this path. An unheld rollout is
// captured with no event at all (control).
//
// TECHNIQUE: mirrors codex-engine-session-id-capture.mjs (fake `createCodexPty`, shrunken retry knobs, real
// onData handler), plus a real Db + SessionService for the collision event.
//
// Run: pnpm --filter @loom/daemon build, then node test/codex-capture-held-engine-id.mjs
process.env.LOOM_CODEX_ENGINE_ID_RETRY_MS = "30"; // read once at module load — set BEFORE the dynamic import
process.env.LOOM_CODEX_ENGINE_ID_MAX_ATTEMPTS = "4";
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpCodexHome = mkdtempManaged("loom-codex-held-codexhome-");
const tmpLoomHome = mkdtempManaged("loom-codex-held-loomhome-");
process.env.CODEX_HOME = tmpCodexHome;
process.env.LOOM_HOME = tmpLoomHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const READY = "> Ask Codex to do anything";
function makeFakePty() {
  let onDataCb = null, onExitCb = null;
  return {
    pid: 5151, write() {},
    onData(cb) { onDataCb = cb; return { dispose() { onDataCb = null; } }; },
    onExit(cb) { onExitCb = cb; return { dispose() { onExitCb = null; } }; },
    kill() { const cb = onExitCb; onExitCb = null; cb?.({ exitCode: 0 }); },
    resize() {}, push(text) { onDataCb?.(text); },
  };
}
class FakeCodexHost extends PtyHost {
  sweepOrphanedDescendants() {}
  reapExitedDescendants() {} async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
  constructor(events) { super(events); this.fakeCodexPtys = new Map(); }
  createCodexPty(opts) { const f = makeFakePty(); this.fakeCodexPtys.set(opts.sessionId, f); return f; }
}

const db = new Db(path.join(tmpLoomHome, "test.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "w", startupPrompt: "x", position: 0 });
let sessions;
const idEvents = [];
// Mirrors index.ts's PtyHost wiring for these callbacks.
const events = {
  onEngineSessionId(id, engineId, prev) { idEvents.push({ id, engineId }); db.setEngineSessionId(id, engineId); if (prev) sessions.handleEngineSessionRotated(id, prev, engineId); },
  isEngineIdHeldByOtherSession: (engineId, sessionId) => db.isEngineSessionIdHeldByOther(engineId, sessionId),
  onEngineSessionIdRefused: (sessionId, info) => sessions.handleEngineSessionIdRefused(sessionId, info),
  onEngineSessionIdCollision: (sessionId, info) => sessions.handleEngineSessionIdCollision(sessionId, info),
  onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {},
};
const host = new FakeCodexHost(events);
sessions = new SessionService(db, host, new OrchestrationControl());

function insertRow(id, engineSessionId) {
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId, title: null, cwd: tmpLoomHome, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", ctxInputTokens: null, ctxTurns: null, model: null });
}
function writeRollout(conversationId, cwd) {
  const dayDir = path.join(tmpCodexHome, "sessions", "2026", "09", "07");
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(dayDir, `rollout-2026-09-07T00-00-00-${conversationId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { session_id: conversationId, cwd, originator: "codex-tui" } }) + "\n");
}
const kindRows = (id, kind) => db.listEventsForWorker(id).filter((e) => e.kind === kind);

const UUID_V = "9d2e4f6a-8b1c-4d3e-8f5a-7b9c1d3e5f70";
const UUID_Y = "ae3f5a7b-9c2d-4e4f-9a6b-8cad2e4f6a81";
try {
  // The holder row holds UUID_V; a DIFFERENT codex session X (same cwd) finds only that id's rollout.
  insertRow("holder", UUID_V);
  insertRow("x", null);
  const cwdX = "/fake/codex/held-x";
  host.spawn({ sessionId: "x", cwd: cwdX, permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex" });
  writeRollout(UUID_V, cwdX); // lands AFTER spawn (mtime >= startedAt), names an id another row holds
  host.fakeCodexPtys.get("x").push(`codex TUI booted\n${READY}\n`);
  await waitUntil(() => db.getSession("x")?.engineSessionId === UUID_V, { label: "the codex capture adopts the held id (ADR 184fd82e), as before this card" });
  check("real capture path: a held codex rollout id is ADOPTED (persisted + live), never refused", db.getSession("x")?.engineSessionId === UUID_V && host.liveCodex.get("x").engineSessionId === UUID_V);
  check("real capture path: both rows now hold the id (the symmetric, detectable collision)", db.getSession("holder")?.engineSessionId === UUID_V);
  check("real capture path: NO engine_session_id_refused event on either row", kindRows("x", "engine_session_id_refused").length === 0 && kindRows("holder", "engine_session_id_refused").length === 0);
  const coll = kindRows("x", "engine_session_id_collision");
  check("real capture path: exactly ONE engine_session_id_collision event, on the ADOPTING row", coll.length === 1 && kindRows("holder", "engine_session_id_collision").length === 0);
  check("collision event detail is {source, len, hash} (+ appendEvent's own projectId) only, with no id and no holder",
    JSON.stringify(Object.keys(coll[0]?.detail ?? {}).filter((k) => k !== "projectId").sort()) === JSON.stringify(["hash", "len", "source"]) &&
    coll[0].detail.source === "codex-capture" && coll[0].detail.len === UUID_V.length && /^[0-9a-f]{8}$/.test(coll[0].detail.hash) &&
    !JSON.stringify(coll[0]).includes(UUID_V) && !JSON.stringify(coll[0]).includes("holder"));

  // Control: an unheld rollout is captured through the same path with no event of either kind.
  insertRow("y", null);
  const cwdY = "/fake/codex/held-y";
  host.spawn({ sessionId: "y", cwd: cwdY, permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex" });
  writeRollout(UUID_Y, cwdY);
  host.fakeCodexPtys.get("y").push(`codex TUI booted\n${READY}\n`);
  await waitUntil(() => db.getSession("y")?.engineSessionId === UUID_Y, { label: "an unheld rollout is captured" });
  check("control: an unheld rollout id is captured with no refusal and no collision event", kindRows("y", "engine_session_id_refused").length === 0 && kindRows("y", "engine_session_id_collision").length === 0);
} finally {
  try { for (const id of ["x", "y"]) host.stop?.(id); } catch {}
  try { db.close?.(); } catch {}
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
