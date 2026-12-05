//! The two migrations that change a table's structure rather than appending to it.

use rusqlite::Connection;

use super::{column_names, table_names};
use crate::StoreError;

/// Renames the legacy `topics` table (and its foreign-key columns) to `agents`. It must run BEFORE the schema:
/// the schema's `CREATE TABLE IF NOT EXISTS agents` would otherwise create an empty table first and orphan the rows
/// still in `topics`. It fires only when `topics` exists and `agents` does not.
pub(super) fn topics_to_agents(conn: &Connection) -> Result<(), StoreError> {
    let tables = table_names(conn)?;
    if !tables.contains("topics") || tables.contains("agents") {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch("ALTER TABLE topics RENAME TO agents")?;
    for table in ["sessions", "schedules"] {
        if tables.contains(table) {
            tx.execute_batch(&format!("ALTER TABLE {table} RENAME COLUMN topic_id TO agent_id"))?;
        }
    }
    let profile_columns = column_names(&tx, "profiles")?;
    if profile_columns.contains("startup_prompt") && !profile_columns.contains("description") {
        tx.execute_batch("ALTER TABLE profiles RENAME COLUMN startup_prompt TO description")?;
    }
    tx.execute_batch("DROP INDEX IF EXISTS idx_topics_project; DROP INDEX IF EXISTS idx_sessions_topic;")?;
    tx.commit()?;
    Ok(())
}

/// Rebuilds `companion_bindings` without the legacy `session_id PRIMARY KEY` so one session can hold a binding per
/// channel. Fires only while `session_id` still carries the primary-key marker, so a rebuilt or absent table is a
/// no-op.
pub(super) fn companion_bindings(conn: &Connection) -> Result<(), StoreError> {
    let mut stmt = conn.prepare("PRAGMA table_info(companion_bindings)")?;
    let session_pk: Option<i64> = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(5)?)))?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .find(|(name, _)| name == "session_id")
        .map(|(_, pk)| pk);
    drop(stmt);
    if session_pk.unwrap_or(0) == 0 {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE companion_bindings_new (
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'dm',
        created_at TEXT
      );
      INSERT INTO companion_bindings_new (session_id, channel, chat_id, scope, created_at) SELECT session_id, channel, chat_id, scope, created_at FROM companion_bindings;
      DROP TABLE companion_bindings;
      ALTER TABLE companion_bindings_new RENAME TO companion_bindings;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_route ON companion_bindings(channel, chat_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_session_channel ON companion_bindings(session_id, channel);",
    )?;
    tx.commit()?;
    Ok(())
}
