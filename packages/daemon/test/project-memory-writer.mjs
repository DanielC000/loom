import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 06fe6061 — project-memory WRITER provenance.
//
// (A) Two sessions (a manager and a worker, different roles/agents) write the SAME key: memory_history
//     attributes each version to the right session/role/agent, memory_read shows the LAST writer, and the
//     writer is resolved server-side from the session row (resolveMemoryWriter), never from an argument.
// (B) Events: a write files `memory_written` (under the worker's manager for a worker writer), a forget of
//     an existing key files `memory_forgotten`, an idempotent forget of a missing key files nothing, and no
//     event carries note text.
// (C) A write with NO resolvable writer reads back an explicit `null` (never a guess), and does not inherit
//     the previous writer's identity.
// (D) MIGRATION against a synthesized pre-card DB (project_memory + project_memory_history WITHOUT the
//     writer columns, one legacy note + one legacy history row): Db opens, columns are added, the legacy
//     rows read `null`, and a post-migration write attributes correctly.
//
// Run: 1) build (pnpm --filter @loom/daemon build), 2) node packages/daemon/test/project-memory-writer.mjs
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-pm-writer-home-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { writeProjectMemory, forgetProjectMemory, readProjectMemory, readProjectMemoryHistory, resolveMemoryWriter } = await import("../dist/mcp/memory.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const dir = mkdtempManaged("loom-pm-writer-db-");
const now = new Date().toISOString();

// ======================= (A)/(B)/(C) fresh DB =======================
{
  const db = new Db(path.join(dir, "fresh.db"));
  const projId = "pW";
  db.insertProject({ id: projId, name: "Writer Project", repoPath: dir, vaultPath: dir, config: {}, createdAt: now, archivedAt: null, reserved: false });
  db.insertAgent({ id: "agMgr", projectId: projId, name: "Orchestrator", startupPrompt: "m", position: 0, profileId: null });
  db.insertAgent({ id: "agDev", projectId: projId, name: "Dev", startupPrompt: "d", position: 1, profileId: null });
  const mk = (id, agentId, role, parent) => db.insertSession({
    id, projectId: projId, agentId, engineSessionId: null, title: null, cwd: dir, processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: parent,
  });
  mk("sMgr", "agMgr", "manager", null);
  mk("sDev", "agDev", "worker", "sMgr");

  const wMgr = resolveMemoryWriter(db, "sMgr");
  const wDev = resolveMemoryWriter(db, "sDev");
  check("(A) resolveMemoryWriter reads role + agent name from the session row",
    wMgr.sessionId === "sMgr" && wMgr.role === "manager" && wMgr.agentName === "Orchestrator"
    && wDev.sessionId === "sDev" && wDev.role === "worker" && wDev.agentName === "Dev");
  const wGone = resolveMemoryWriter(db, "no-such-session");
  check("(A) an unresolvable session keeps its id with null role/agent (no guess)", wGone.sessionId === "no-such-session" && wGone.role === null && wGone.agentName === null);

  const w1 = writeProjectMemory(db, projId, { key: "shared-note", text: "v1 text from the manager" }, wMgr);
  check("(A) first write ok at version 1", !("error" in w1) && w1.version === 1);
  const w2 = writeProjectMemory(db, projId, { key: "shared-note", text: "v2 text from the worker", baseVersion: 1 }, wDev);
  check("(A) second session's update ok at version 2", !("error" in w2) && w2.version === 2);
  const w3 = writeProjectMemory(db, projId, { key: "shared-note", text: "v3 text from the manager again", baseVersion: 2 }, wMgr);
  check("(A) third write ok at version 3", !("error" in w3) && w3.version === 3);

  const hist = readProjectMemoryHistory(db, projId, "shared-note").entries;
  const h2 = hist.find((e) => e.version === 2);
  const h3 = hist.find((e) => e.version === 3);
  check("(A) history has one row per text change (v2, v3)", hist.length === 2 && !!h2 && !!h3);
  check("(A) history v2 is attributed to the WORKER session/role/agent",
    h2?.writer?.sessionId === "sDev" && h2.writer.role === "worker" && h2.writer.agentName === "Dev");
  check("(A) history v3 is attributed to the MANAGER session/role/agent",
    h3?.writer?.sessionId === "sMgr" && h3.writer.role === "manager" && h3.writer.agentName === "Orchestrator");

  const read = readProjectMemory(db, projId, "shared-note");
  check("(A) memory_read shows the LAST writer (the manager, v3)",
    read.lastWriter?.sessionId === "sMgr" && read.lastWriter.role === "manager" && read.lastWriter.agentName === "Orchestrator");

  // metadata-only patch by the worker (text omitted): no history row, but it IS the latest write.
  const w4 = writeProjectMemory(db, projId, { key: "shared-note", pinned: true, baseVersion: 3 }, wDev);
  check("(A) metadata-only patch ok", !("error" in w4) && w4.version === 4);
  check("(A) a metadata-only patch writes no history row but updates last writer",
    readProjectMemoryHistory(db, projId, "shared-note").entries.length === 2
    && readProjectMemory(db, projId, "shared-note").lastWriter?.sessionId === "sDev");

  // (B) events
  const evs = (kind) => db.listEventsSince(0, 1000).filter((e) => e.kind === kind);
  const written = evs("memory_written");
  check("(B) every write filed a memory_written event (4)", written.length === 4);
  const wByDev = written.filter((e) => e.workerSessionId === "sDev");
  check("(B) a worker's write is filed under its manager with workerSessionId = the worker",
    wByDev.length === 2 && wByDev.every((e) => e.managerSessionId === "sMgr"));
  const ev2 = written.find((e) => e.detail?.version === 2);
  check("(B) the event detail names writer session/role/agent + key + version",
    ev2?.detail?.writerSessionId === "sDev" && ev2.detail.writerRole === "worker" && ev2.detail.writerAgent === "Dev"
    && ev2.detail.key === "shared-note" && ev2.detail.projectId === projId);
  check("(B) no event carries note text", written.every((e) => !JSON.stringify(e.detail).includes("text from")));

  const f = forgetProjectMemory(db, projId, "shared-note", wMgr);
  check("(B) forget deleted the note", f.deleted === true);
  const forgotten = evs("memory_forgotten");
  check("(B) the forget is attributed to the forgetting session",
    forgotten.length === 1 && forgotten[0].detail?.writerSessionId === "sMgr" && forgotten[0].detail.key === "shared-note"
    && forgotten[0].managerSessionId === "sMgr");
  const f2 = forgetProjectMemory(db, projId, "shared-note", wMgr);
  check("(B) an idempotent forget of a missing key files no further event", f2.deleted === false && evs("memory_forgotten").length === 1);

  // (C) no writer
  const nw1 = writeProjectMemory(db, projId, { key: "anon-note", text: "first" }, wMgr);
  const nw2 = writeProjectMemory(db, projId, { key: "anon-note", text: "second", baseVersion: nw1.version });
  check("(C) a write with no writer reads back lastWriter:null (never the previous writer carried over)",
    !("error" in nw2) && readProjectMemory(db, projId, "anon-note").lastWriter === null);
  check("(C) its history row has writer:null", readProjectMemoryHistory(db, projId, "anon-note").entries[0]?.writer === null);
  check("(C) no writer ⇒ no memory_written event for it", evs("memory_written").length === 4 + 1);
  db.close();
}

// ======================= (D) MIGRATION from a pre-card DB shape =======================
{
  const file = path.join(dir, "legacy.db");
  const projId = randomUUID();
  const t0 = "2026-01-01T00:00:00.000Z";
  const raw = new Database(file);
  raw.pragma("journal_mode = WAL");
  raw.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, vault_path TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, archived_at TEXT, reserved INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE project_memory (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), key TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1, request_ids TEXT, trigger_glob TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_retrieved_at TEXT, retrieval_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(project_id, key)
    );
    CREATE VIRTUAL TABLE project_memory_fts USING fts5(title, text, content='project_memory', content_rowid='rowid');
    CREATE TRIGGER project_memory_ai AFTER INSERT ON project_memory BEGIN
      INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
    END;
    CREATE TRIGGER project_memory_ad AFTER DELETE ON project_memory BEGIN
      INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
    END;
    CREATE TRIGGER project_memory_au AFTER UPDATE OF title, text ON project_memory BEGIN
      INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
      INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
    END;
    CREATE TABLE project_memory_history (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), memory_id TEXT NOT NULL, key TEXT NOT NULL,
      version INTEGER NOT NULL, old_text TEXT NOT NULL, new_text TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  raw.prepare("INSERT INTO projects (id, name, repo_path, vault_path, config_json, created_at, archived_at, reserved) VALUES (?, ?, ?, ?, '{}', ?, NULL, 0)")
    .run(projId, "Legacy", projId, projId, t0);
  const noteId = randomUUID();
  raw.prepare("INSERT INTO project_memory (id, project_id, key, title, text, version, created_at, updated_at) VALUES (?, ?, 'old-note', '', 'legacy v2 text', 2, ?, ?)")
    .run(noteId, projId, t0, t0);
  raw.prepare("INSERT INTO project_memory_history (id, project_id, memory_id, key, version, old_text, new_text, updated_at) VALUES (?, ?, ?, 'old-note', 2, 'legacy v1 text', 'legacy v2 text', ?)")
    .run(randomUUID(), projId, noteId, t0);
  raw.close();

  const cols = (f, t) => {
    const h = new Database(f, { readonly: true });
    try { return new Set(h.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)); } finally { h.close(); }
  };
  check("(D setup) the legacy DB has no writer columns on either table",
    !cols(file, "project_memory").has("last_writer_session_id") && !cols(file, "project_memory_history").has("writer_session_id"));

  let db = null, err = null;
  try { db = new Db(file); } catch (e) { err = e; }
  check("(D) opening Db against the legacy DB does not throw", err === null);
  if (db) {
    const c1 = cols(file, "project_memory"), c2 = cols(file, "project_memory_history");
    check("(D) project_memory gained last_writer_{session_id,role,agent}",
      c1.has("last_writer_session_id") && c1.has("last_writer_role") && c1.has("last_writer_agent"));
    check("(D) project_memory_history gained writer_{session_id,role,agent}",
      c2.has("writer_session_id") && c2.has("writer_role") && c2.has("writer_agent"));
    check("(D) the legacy note reads lastWriter:null (explicit unknown)", readProjectMemory(db, projId, "old-note").lastWriter === null);
    check("(D) the legacy history row reads writer:null", readProjectMemoryHistory(db, projId, "old-note").entries[0]?.writer === null);
    const w = { sessionId: "sNew", role: "manager", agentName: "Orchestrator" };
    const r = writeProjectMemory(db, projId, { key: "old-note", text: "post-migration edit", baseVersion: 2 }, w);
    check("(D) a post-migration write against the upgraded DB succeeds", !("error" in r) && r.version === 3);
    const entries = readProjectMemoryHistory(db, projId, "old-note").entries;
    check("(D) the new history row carries the writer while the legacy row stays null",
      entries.find((e) => e.version === 3)?.writer?.sessionId === "sNew" && entries.find((e) => e.version === 2)?.writer === null);
    check("(D) memory_read now shows the new writer", readProjectMemory(db, projId, "old-note").lastWriter?.sessionId === "sNew");
    db.close();
  }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
