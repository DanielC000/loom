import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 65d35189 — the `worktree_identity` table must appear on an ALREADY-EXISTING (pre-card) database, not just on a
// fresh one (a fresh DB is blind to a schema change that breaks an upgraded install). SYNTHETIC fixture built here, same
// shape as card-policy-waiver-migration.mjs: a reference DB is created by the real Db class in a temp LOOM_HOME, the one
// table under test is DROPPED and real rows (a project, a task, a session with a worktree_path) are added. The REAL
// ~/.loom database (or any backup of it) is never opened or copied.
//   (1) opening the legacy file does not throw; (2) the table exists with the expected columns and PK;
//   (3) pre-existing rows survive; (4) put/get/overwrite/delete round-trip; (5) a second open is idempotent and keeps data;
//   (6) no base-schema index references a column added by a migration step (this card adds no index at all).
import path from "node:path";
import Database from "better-sqlite3";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
const tmpHome = useOwnLoomHome("wtim-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const now = new Date().toISOString();
const dbFile = path.join(tmpHome, "legacy.db");
const WT = path.join(tmpHome, "wt-legacy");

{
  const ref = new Db(dbFile);
  ref.insertProject({ id: "legacy-p", name: "Legacy", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  ref.insertAgent({ id: "legacy-a", projectId: "legacy-p", name: "dev", startupPrompt: "", position: 0 });
  ref.insertSession({ id: "legacy-s", projectId: "legacy-p", agentId: "legacy-a", engineSessionId: null, title: null, cwd: WT, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", worktreePath: WT, branch: "loom/legacy" });
  ref.close();
  const raw = new Database(dbFile);
  check("(setup) the reference schema HAS the table before we drop it", !!raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worktree_identity'").get());
  raw.exec("DROP TABLE worktree_identity");
  check("(precondition) the legacy file has NO worktree_identity table", !raw.prepare("SELECT 1 FROM sqlite_master WHERE name='worktree_identity'").get());
  check("(precondition) the legacy file still holds the real session row", raw.prepare("SELECT count(*) AS c FROM sessions WHERE worktree_path IS NOT NULL").get().c === 1);
  raw.close();
}

let db, threw = null;
try { db = new Db(dbFile); } catch (e) { threw = e; }
check(`(1) opening the pre-card database does NOT throw (${threw ? threw.message : "ok"})`, threw === null);
if (!db) { console.log(`\n${failures} check(s) FAILED.`); await finishAndExit(1); }

{
  const raw = new Database(dbFile, { readonly: true });
  const cols = raw.prepare("PRAGMA table_info(worktree_identity)").all();
  check("(2) the table exists with the eight expected columns", cols.map((c) => c.name).sort().join() === "admin_entry,entry_ino,git_ino,path_key,recorded_at,root_dev,root_ino,source");
  check("(2) the primary key is exactly path_key", cols.filter((c) => c.pk > 0).map((c) => c.name).join() === "path_key");
  check("(3) pre-existing rows survived the open", db.getProject("legacy-p")?.name === "Legacy");
  check("(3) the boot backfill's input query sees the legacy session's worktree", JSON.stringify(db.listSessionWorktreePaths()) === JSON.stringify([{ worktreePath: WT, projectId: "legacy-p", repoKey: null }]));
  const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='worktree_identity' AND name NOT LIKE 'sqlite_autoindex%'").all();
  check("(6) the table carries NO explicit index (the card adds none)", idx.length === 0);
  raw.close();
}

const rec = { adminEntryName: "abc123", rootDev: "1", rootIno: "9007199254740993", gitFileIno: "5", entryIno: "7", recordedAt: now, source: "cut" };
check("(4) get on an unknown key is null", db.getWorktreeIdentity("k") === null);
db.putWorktreeIdentity("k", rec);
check("(4) put then get round-trips, including a 64-bit id that a JS number cannot hold", JSON.stringify(db.getWorktreeIdentity("k")) === JSON.stringify(rec));
db.putWorktreeIdentity("k", { ...rec, adminEntryName: "def456", source: "reuse" });
check("(4) put on an existing key OVERWRITES it", db.getWorktreeIdentity("k")?.adminEntryName === "def456" && db.getWorktreeIdentity("k")?.source === "reuse");
db.deleteWorktreeIdentity("k");
check("(4) delete removes it, and a second delete is a no-op", db.getWorktreeIdentity("k") === null && (db.deleteWorktreeIdentity("k"), true));

db.putWorktreeIdentity("keep", rec);
db.close();
{
  const again = new Db(dbFile);
  check("(5) a second open is idempotent and keeps the row", again.getWorktreeIdentity("keep")?.adminEntryName === "abc123");
  again.close();
}

finishAndExit(failures);
