//! Per-session capability grants: the one gate every opt-in companion lever is read through.
//!
//! TS: `listCompanionCapabilityGrantsForSession` to `deleteCompanionCapabilityGrantsForSession` (db.ts 6520 to 6587). A grant is
//! keyed on (session, capability, project) where a NULL project is the companion's own. The UNIQUE index never fires for a NULL
//! column, so the key is matched with `IS` and an upsert is one read-modify-write: N racing upserts of a NULL-project grant leave one row.

use loom_contract::companion_data::{CompanionCapabilityGrant, GrantMode};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{Map, Value};

use crate::migrate::new_id;
use crate::repo::{in_tx, json_column, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

/// `IS`, never `=`: a NULL project id equals nothing under `=`.
const BY_KEY: &str = "session_id = ?1 AND capability = ?2 AND project_id IS ?3";

fn grant(r: &Row<'_>) -> rusqlite::Result<CompanionCapabilityGrant> {
    let config = match json_column(r.get::<_, Option<String>>("config_json")?, || Value::Null) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    Ok(CompanionCapabilityGrant {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        capability: r.get("capability")?,
        project_id: r.get("project_id")?,
        mode: if r.get::<_, String>("mode")? == "act" { GrantMode::Act } else { GrantMode::Read },
        config,
        created_at: r.get("created_at")?,
    })
}

/// What a grant write supplies. A `mode` or `config` left `None` keeps the stored value (`read` and `{}` on a first insert).
#[derive(Debug, Clone)]
pub struct NewGrant {
    pub session_id: String,
    pub capability: String,
    pub project_id: Option<String>,
    pub mode: Option<GrantMode>,
    pub config: Option<Map<String, Value>>,
}

pub(crate) fn for_session(conn: &Connection, session_id: &str) -> Result<Vec<CompanionCapabilityGrant>, StoreError> {
    query_all(conn, "SELECT * FROM companion_capability_grants WHERE session_id = ? ORDER BY created_at, rowid", [session_id], grant)
}

pub(crate) fn get(
    conn: &Connection,
    session_id: &str,
    capability: &str,
    project_id: Option<&str>,
) -> Result<Option<CompanionCapabilityGrant>, StoreError> {
    Ok(conn
        .query_row(&format!("SELECT * FROM companion_capability_grants WHERE {BY_KEY}"), params![session_id, capability, project_id], grant)
        .optional()?)
}

pub(crate) fn upsert(conn: &Connection, new: &NewGrant) -> Result<CompanionCapabilityGrant, StoreError> {
    in_tx(conn, |tx| {
        let existing = get(tx, &new.session_id, &new.capability, new.project_id.as_deref())?;
        let row = CompanionCapabilityGrant {
            id: existing.as_ref().map_or_else(new_id, |e| e.id.clone()),
            session_id: new.session_id.clone(),
            capability: new.capability.clone(),
            project_id: new.project_id.clone(),
            mode: new.mode.or_else(|| existing.as_ref().map(|e| e.mode)).unwrap_or(GrantMode::Read),
            config: new.config.clone().or_else(|| existing.as_ref().map(|e| e.config.clone())).unwrap_or_default(),
            created_at: existing.as_ref().map_or_else(iso_now, |e| e.created_at.clone()),
        };
        let config_json = serde_json::to_string(&row.config)?;
        if existing.is_some() {
            tx.execute(
                "UPDATE companion_capability_grants SET mode = ?, config_json = ? WHERE id = ?",
                params![row.mode.as_str(), config_json, row.id],
            )?;
        } else {
            tx.execute(
                "INSERT INTO companion_capability_grants (id, session_id, capability, project_id, mode, config_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![row.id, row.session_id, row.capability, row.project_id, row.mode.as_str(), config_json, row.created_at],
            )?;
        }
        Ok(row)
    })
}

/// Idempotent: a missing match is a no-op.
pub(crate) fn delete(conn: &Connection, session_id: &str, capability: &str, project_id: Option<&str>) -> Result<(), StoreError> {
    conn.execute(&format!("DELETE FROM companion_capability_grants WHERE {BY_KEY}"), params![session_id, capability, project_id])?;
    Ok(())
}

pub(crate) fn delete_for_session(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_capability_grants WHERE session_id = ?", [session_id])?;
    Ok(())
}

impl Store {
    pub async fn grants_for_session(&self, session_id: String) -> Result<Vec<CompanionCapabilityGrant>, StoreError> {
        self.call(move |conn| for_session(conn, &session_id)).await
    }

    pub async fn grant_get(
        &self,
        session_id: String,
        capability: String,
        project_id: Option<String>,
    ) -> Result<Option<CompanionCapabilityGrant>, StoreError> {
        self.call(move |conn| get(conn, &session_id, &capability, project_id.as_deref())).await
    }

    pub async fn grant_upsert(&self, new: NewGrant) -> Result<CompanionCapabilityGrant, StoreError> {
        self.call(move |conn| upsert(conn, &new)).await
    }

    pub async fn grant_delete(&self, session_id: String, capability: String, project_id: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &session_id, &capability, project_id.as_deref())).await
    }

    pub async fn grants_delete_for_session(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete_for_session(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;
