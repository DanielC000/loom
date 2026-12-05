// Legacy-DB scenarios: the judge's own daemon boots on a fresh home, the scenario creates its rows through the real routes, then the daemon is stopped and
// the judge rewrites the DB it owns (node:sqlite) into the shape an OLDER release left behind: the daemon's own current schema with the migrated columns
// dropped (or a table dropped), synthetic rows only. The daemon is then booted over that file and must open it in place. Never a copy of anyone's real DB.
// What the drop-columns method can hide (each row of the round TSV names its method: drop-columns, drop-table, row-edit or hand-written CREATE):
//  - sibling columns dropped together stop being "already-migrated columns that must survive" and become backfills too;
//  - the shape is the current schema minus columns, so a mix of columns no release ever had together can occur;
//  - an index that named a dropped column is deleted and then recreated by the current base schema, so an older index definition is never presented;
//  - every other table is always current, so tolerance of absent tables or columns elsewhere in the DB is not exercised;
//  - kept columns hold values written by today's code paths, so old-only vocabularies and blob formats appear only where a scenario writes them by hand.
import { createRequire } from "node:module";
import path from "node:path";
import { waitFor } from "./client.mjs";

const sqlite = createRequire(import.meta.url)("node:sqlite");

/** Read-only handle on the daemon's live DB file (WAL: reads see committed rows). Call `.close()` when done. */
export function openRead(home) {
  return new sqlite.DatabaseSync(path.join(home, "loom.db"), { readOnly: true });
}

/** SQLite's own DROP COLUMN rewrite chokes on a CREATE TABLE whose column lines carry trailing "--" comments: store the same statement without them. */
function stripComments(db, table) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const plain = sql.split("\n").map((l) => l.replace(/\s*--.*$/, "")).join("\n");
  if (plain === sql) return;
  if (sql.split("\n").some((l) => { const i = l.indexOf("--"); return i >= 0 && (l.slice(0, i).split("'").length - 1) % 2 === 1; })) throw new Error(`refusing to strip comments from ${table}: a "--" sits inside a quoted literal`);
  const version = db.prepare("PRAGMA schema_version").get().schema_version;
  db.exec("PRAGMA writable_schema = ON");
  db.prepare("UPDATE sqlite_master SET sql = ? WHERE type = 'table' AND name = ?").run(plain, table);
  db.exec(`PRAGMA schema_version = ${version + 1}`);
  db.exec("PRAGMA writable_schema = OFF");
  const check = db.prepare("PRAGMA quick_check").get();
  if (Object.values(check)[0] !== "ok") throw new Error(`PRAGMA quick_check after the schema edit of ${table}: ${JSON.stringify(check)}`);
}

/** Drop columns (and any index that names them) from a judge-owned DB. */
export function dropColumns(db, table, cols) {
  stripComments(db, table);
  for (const col of cols) {
    for (const ix of db.prepare(`PRAGMA index_list(${table})`).all()) {
      if (ix.origin === "c" && db.prepare(`PRAGMA index_info(${ix.name})`).all().some((i) => i.name === col)) db.exec(`DROP INDEX "${ix.name}"`);
    }
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`);
  }
}

export const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/** Rewrite the running daemon's own DB through a second writer (WAL: the daemon sees the committed rows on its next read). */
export function editLive(c, edit) {
  const db = new sqlite.DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  try { db.exec("PRAGMA busy_timeout = 5000"); edit(db); } finally { db.close(); }
}

/**
 * Stop the scenario's own daemon (keeping its home), let `edit(db)` rewrite the stored DB through a writable handle, then boot the daemon over it:
 * what the daemon sees is a DB written by an older release. `c.api` follows the new port.
 */
export async function downgradeAndBoot(c, edit) {
  await c.daemon.stop({ keep: true });
  const db = new sqlite.DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  try { db.exec("PRAGMA journal_mode = WAL"); edit(db); } finally { db.close(); }
  await c.daemon.start();
}

/** `downgradeAndBoot`, then wait for the manager's resumed engine on the new port and hand it a fresh orchestration client (`mgr.orch`). */
export async function rebootManager(c, mgr, edit) {
  await downgradeAndBoot(c, edit);
  await waitFor(() => { const b = c.bootOf(mgr.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "manager engine boot on the new port", timeoutMs: 40000 });
  mgr.orch = c.mcp(mgr.sess, "loom-orchestration");
  await mgr.orch.init();
}
