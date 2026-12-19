//! Boot-time schema convergence: the same end state as TS `Db`'s constructor from any earlier shape.
//!
//! The migrations are idempotent functions that add what is missing, never a version ladder. The order is part of
//! the contract: the rename runs before the schema, every migration that indexes an added column runs after its
//! `ALTER`, and the credential fan-out runs after agents, profiles and connections have settled.

mod additive;
mod backfill;
mod columns;
mod fanout;
mod meta;
mod purge;
mod structural;
#[cfg(test)]
mod tests;

use std::collections::HashSet;

use rusqlite::Connection;

use crate::StoreError;

pub(crate) use self::meta::{CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY, CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY};

const SCHEMA: &str = include_str!("schema.sql");

pub(crate) fn run(conn: &Connection) -> Result<(), StoreError> {
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "secure_delete", "FAST")?;
    structural::topics_to_agents(conn)?;
    conn.execute_batch(&SCHEMA.replace("\r\n", "\n"))?;
    additive::sessions(conn)?;
    additive::projects(conn)?;
    additive::agents(conn)?;
    additive::profiles(conn)?;
    additive::tasks(conn)?;
    additive::mainline_landed_commits(conn)?;
    additive::schedules(conn)?;
    additive::runs(conn)?;
    additive::companion_config(conn)?;
    backfill::companion_home_to_per_session(conn)?;
    structural::companion_bindings(conn)?;
    additive::companion_binding_flags(conn)?;
    additive::wakes(conn)?;
    additive::pending_gate_ops(conn)?;
    additive::companion_messages(conn)?;
    backfill::companion_conversations(conn)?;
    additive::orchestration_events(conn)?;
    additive::questions(conn)?;
    additive::delivered_credentials_columns(conn)?;
    backfill::delivered_credentials(conn)?;
    additive::connections(conn)?;
    fanout::profile_credential_grants_to_agents(conn)?;
    additive::capability_defs(conn)?;
    additive::project_memory(conn)?;
    purge::session_env_history(conn)?;
    purge::alert_webhook_history(conn)?;
    additive::usage_samples(conn)?;
    backfill::card_policy_matches_v2(conn)?;
    backfill::card_policy_waivers_v2(conn)?;
    additive::mcp_call_log(conn)?;
    Ok(())
}

pub(crate) fn column_names(conn: &Connection, table: &str) -> Result<HashSet<String>, StoreError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |r| r.get::<_, String>(1))?.collect::<Result<_, _>>()?;
    Ok(names)
}

pub(crate) fn add_missing_columns(conn: &Connection, table: &str, wanted: &[(&str, &str)]) -> Result<(), StoreError> {
    let have = column_names(conn, table)?;
    for (name, def) in wanted {
        if !have.contains(*name) {
            conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {def}"))?;
        }
    }
    Ok(())
}

pub(crate) fn table_names(conn: &Connection) -> Result<HashSet<String>, StoreError> {
    let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'")?;
    let names = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
    Ok(names)
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
