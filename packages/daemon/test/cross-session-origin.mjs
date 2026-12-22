import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 4b43a21c fix round (B1) — the cross-session lock-down keys on HOW a role-less session was spawned.
// Only a human REST start (`startNew(..., { humanInteractive: true })`) is exempt; the column
// `sessions.human_interactive` pins that so resume/fork keep it. Fail closed: false/NULL are locked down.
//
// Proves, against a REAL Db + SessionService driven through a fake pty (createSeamHost — no claude, no daemon):
//   (1) startNew with humanInteractive:true persists true and hands createPty `humanInteractive:true`;
//       startNew WITHOUT it (the trigger / webhook / agent-minted shape) persists false, hands false.
//   (2) resume() re-passes the ROW's value (true stays true, false stays false).
//   (3) forkSession() copies the source's value (a locked source never yields an exempt fork).
//   (4) a legacy row (human_interactive NULL) reads back null and resume() hands createPty false (locked).
//   (5) CONTROL: a true-origin plain row is NOT flipped to false by resume (the check can fail both ways).
//
// Run: 1) build, 2) node test/cross-session-origin.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-xso-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const repo = path.join(os.tmpdir(), `loom-xso-repo-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
const now = new Date().toISOString();

const db = new Db();
db.insertProject({ id: "p1", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "ag1", projectId: "p1", name: "Plain Agent", startupPrompt: "P", position: 0, profileId: null });

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) { this.capture.push(opts); return super.createPty(opts); }
  createCodexPty() { throw new Error("cross-session-origin.mjs: a real codex spawn must never be reached"); }
  isAlive() { return false; }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new SeamHost(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const lastOptsFor = (sid) => [...host.capture].reverse().find((o) => o.sessionId === sid);

function seedTranscript(sessionId) {
  const engId = `${sessionId}-eng-0000-0000-000000000000`;
  db.setEngineSessionId(sessionId, engId);
  const tpath = engineTranscriptPath(repo, engId);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  db.setProcessState(sessionId, "exited");
}

try {
  // (1) startNew
  const human = svc.startNew("ag1", { forcePlain: true, humanInteractive: true });
  check("(1) human start: row.humanInteractive === true", db.getSession(human.id).humanInteractive === true);
  check("(1) human start: createPty opts.humanInteractive === true", lastOptsFor(human.id)?.humanInteractive === true);
  check("(1) human start: role-less", human.role == null);
  const trig = svc.startNew("ag1", { forcePlain: true });
  check("(1) non-human start (no flag): row.humanInteractive === false (definite, not null)", db.getSession(trig.id).humanInteractive === false);
  check("(1) non-human start: createPty opts.humanInteractive === false", lastOptsFor(trig.id)?.humanInteractive === false);

  // (2) resume
  seedTranscript(human.id); seedTranscript(trig.id);
  host.capture.length = 0;
  svc.resume(human.id);
  check("(2)/(5) resume of a human plain session keeps humanInteractive:true", lastOptsFor(human.id)?.humanInteractive === true);
  db.setProcessState(human.id, "exited");
  host.capture.length = 0;
  svc.resume(trig.id);
  check("(2) resume of a non-human plain session stays humanInteractive:false", lastOptsFor(trig.id)?.humanInteractive === false);
  db.setProcessState(trig.id, "exited");

  // (3) fork
  host.capture.length = 0;
  const forkH = svc.forkSession(human.id);
  check("(3) fork of a human session: row + createPty humanInteractive true",
    db.getSession(forkH.id).humanInteractive === true && lastOptsFor(forkH.id)?.humanInteractive === true);
  host.capture.length = 0;
  const forkT = svc.forkSession(trig.id);
  check("(3) fork of a non-human session: row + createPty humanInteractive false (never escalates)",
    db.getSession(forkT.id).humanInteractive === false && lastOptsFor(forkT.id)?.humanInteractive === false);

  // (4) legacy NULL row
  const legacyId = "legacyPlainRow";
  db.insertSession({
    id: legacyId, projectId: "p1", agentId: "ag1", engineSessionId: null, title: null, cwd: repo,
    processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: null, browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false,
    noCommit: false, skills: null, connections: [], vaultWrite: false, harness: null, forcedPlain: true,
  });
  check("(4) a literal that omits the field reads back null (legacy shape)", db.getSession(legacyId).humanInteractive === null);
  seedTranscript(legacyId);
  host.capture.length = 0;
  svc.resume(legacyId);
  check("(4) resume of a legacy NULL role-less row hands createPty humanInteractive:false (locked down, fail closed)",
    lastOptsFor(legacyId)?.humanInteractive === false);
} finally {
  try { db.close?.(); } catch { /* best effort */ }
}

// (6) MIGRATION on an UPGRADED db (never a fresh one alone): strip the new column from the db file this run just
// populated (SQLite DROP COLUMN ⇒ the exact shape of a pre-migration database holding existing rows), reopen it
// through the real Db constructor, and prove the column is re-added, every existing row reads back, legacy
// rows are NULL (not 0/true), and no index references the column. Stand-in for a real pre-migration backup
// (agent sessions must never open the owner's real DB/backups).
{
  const Database = (await import("better-sqlite3")).default;
  const file = path.join(tmpHome, "loom.db");
  const raw = new Database(file);
  const before = raw.prepare("SELECT COUNT(*) AS n FROM sessions").get().n;
  raw.exec("ALTER TABLE sessions DROP COLUMN human_interactive");
  const hasColBefore = raw.prepare("PRAGMA table_info(sessions)").all().some((c) => c.name === "human_interactive");
  raw.close();
  check("(6) pre-migration shape: column absent from the stripped db file", hasColBefore === false && before >= 3);
  const db2 = new Db();
  const raw2 = new Database(file, { readonly: true });
  const col = raw2.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "human_interactive");
  check("(6) migration re-added sessions.human_interactive (nullable INTEGER, no default)", !!col && col.type === "INTEGER" && col.notnull === 0 && col.dflt_value === null);
  const n = raw2.prepare("SELECT COUNT(*) AS n FROM sessions").get().n;
  check("(6) row count unchanged by the migration", n === before);
  check("(6) pre-existing rows read back humanInteractive === null (legacy ⇒ locked down on resume)",
    ["legacyPlainRow"].every((id) => db2.getSession(id)?.humanInteractive === null));
  const idx = raw2.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND sql LIKE '%human_interactive%'").all();
  check("(6) no index references human_interactive", idx.length === 0);
  raw2.close();
  try { db2.close?.(); } catch { /* best effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
