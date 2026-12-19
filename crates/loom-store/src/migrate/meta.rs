//! `app_meta` key/value access for one-shot markers, and the ISO-8601 clock the migrations stamp with.

use rusqlite::{params, Connection, OptionalExtension};

use crate::StoreError;

pub(super) const DEFERRAL_EDGES_MARKER: &str = "task_deferral_edges_backfill_done";
pub(super) const CARD_POLICY_MATCHES_V2_MARKER: &str = "card_policy_matches_v2_backfill_done";
pub(super) const CARD_POLICY_WAIVERS_V2_MARKER: &str = "card_policy_waivers_v2_backfill_done";
pub(super) const CREDENTIAL_GRANT_FANOUT_MARKER: &str = "profile_credential_grants_fanout_done";
pub(crate) const CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY: &str = "profile_credential_grants_fanout_summary";
pub(crate) const CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY: &str = "profile_credential_grants_fanout_exempt";
pub(super) const COMPANION_HOME_KEY_PREFIX: &str = crate::companion_bindings::HOME_KEY_PREFIX;
pub(super) const COMPANION_HOME_KEY_LEGACY: &str = "companion_home";

pub(super) fn now_iso(conn: &Connection) -> Result<String, StoreError> {
    Ok(conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?)
}

pub(super) fn get(conn: &Connection, key: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row("SELECT value FROM app_meta WHERE key = ?", [key], |r| r.get(0)).optional()?)
}

pub(super) fn set(conn: &Connection, key: &str, value: &str) -> Result<(), StoreError> {
    let at = now_iso(conn)?;
    conn.execute(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3",
        params![key, value, at],
    )?;
    Ok(())
}

pub(super) fn delete(conn: &Connection, key: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM app_meta WHERE key = ?", [key])?;
    Ok(())
}
