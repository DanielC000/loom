//! The bounded change history of the platform config and of each project's config.
//!
//! TS: `recordPlatformConfigChange`, `listPlatformConfigHistory`, `recordProjectConfigChange`,
//! `listProjectConfigHistory` (db.ts 5161 to 5230, 5433 to 5485). One ring buffer of `HISTORY_LIMIT` rows, pruned on
//! every insert: global for the platform, per project for a project, so a busy project never evicts a quiet one's rows.

use rusqlite::{params, Connection, Transaction};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::mask::{mask_session_env, masked_webhook_url_value};
use crate::migrate::new_id;
use crate::time::iso_now;
use crate::{Store, StoreError};

pub const HISTORY_LIMIT: i64 = 200;

#[derive(Debug, Clone, Copy)]
pub(crate) enum Scope<'a> {
    Platform,
    Project(&'a str),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigHistoryEntry {
    pub id: String,
    pub changed_keys: Vec<String>,
    pub prior: Value,
    pub next: Value,
    pub actor: String,
    pub created_at: String,
}

/// Records the top-level keys that differ between `before` and `after` (compared as JSON text, so a resubmitted
/// untouched key never counts), each with its prior and resulting value. A write that changes nothing records nothing.
/// A project's `sessionEnv` and `orchestration.alertWebhook.url` are masked on the way in: a rotated-out secret must
/// never be archived in cleartext. Runs in the caller's transaction, so the record commits or rolls back with the
/// write it describes (`project_config_replace`, `platform_config_replace`).
pub(crate) fn record_change(tx: &Transaction<'_>, scope: Scope<'_>, before: &Value, after: &Value, actor: &str) -> Result<(), StoreError> {
    let empty = Map::new();
    let (before, after) = (before.as_object().unwrap_or(&empty), after.as_object().unwrap_or(&empty));
    let mut keys: Vec<&String> = before.keys().collect();
    keys.extend(after.keys().filter(|k| !before.contains_key(*k)));
    let (mut changed, mut prior, mut next) = (Vec::new(), Map::new(), Map::new());
    for key in keys {
        let (b, a) = (before.get(key), after.get(key));
        if b.map(Value::to_string) == a.map(Value::to_string) {
            continue;
        }
        changed.push(key.clone());
        let project = matches!(scope, Scope::Project(_));
        for (side, value) in [(&mut prior, b), (&mut next, a)] {
            let stored = match value {
                Some(v) if project => stored_form(key, v),
                other => other.cloned(),
            };
            if let Some(v) = stored {
                side.insert(key.clone(), v);
            }
        }
    }
    if changed.is_empty() {
        return Ok(());
    }
    changed.sort();
    let (id, now) = (new_id(), iso_now());
    let (changed, prior, next) = (serde_json::to_string(&changed)?, serde_json::to_string(&prior)?, serde_json::to_string(&next)?);
    match scope {
        Scope::Platform => {
            tx.execute(
                    "INSERT INTO platform_config_history (id, changed_keys, prior_json, next_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    params![id, changed, prior, next, actor, now],
                )?;
            tx.execute(
                "DELETE FROM platform_config_history WHERE id NOT IN (
                       SELECT id FROM platform_config_history ORDER BY created_at DESC, rowid DESC LIMIT ?)",
                [HISTORY_LIMIT],
            )?;
        }
        Scope::Project(project_id) => {
            tx.execute(
                    "INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    params![id, project_id, changed, prior, next, actor, now],
                )?;
            tx.execute(
                "DELETE FROM project_config_history WHERE project_id = ? AND id NOT IN (
                       SELECT id FROM project_config_history WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
                params![project_id, project_id, HISTORY_LIMIT],
            )?;
        }
    }
    Ok(())
}

/// What a project key is archived as: `None` drops it from that side (an empty `sessionEnv` has nothing to mask).
fn stored_form(key: &str, value: &Value) -> Option<Value> {
    match (key, value) {
        ("sessionEnv", env) => mask_session_env(env).map(Value::Object),
        ("orchestration", Value::Object(orchestration)) => {
            let mut masked = orchestration.clone();
            if let Some(Value::Object(webhook)) = masked.get_mut("alertWebhook") {
                if let Some(url) = masked_webhook_url_value(webhook.get("url")) {
                    webhook.insert("url".into(), Value::String(url));
                }
            }
            Some(Value::Object(masked))
        }
        _ => Some(value.clone()),
    }
}

/// Newest first, at most `HISTORY_LIMIT` rows however large `limit` is, and at least one.
pub(crate) fn list(conn: &Connection, scope: Scope<'_>, limit: i64) -> Result<Vec<ConfigHistoryEntry>, StoreError> {
    let limit = limit.clamp(1, HISTORY_LIMIT);
    let columns = "id, changed_keys, prior_json, next_json, actor, created_at";
    let map = |r: &rusqlite::Row<'_>| {
        let json = |col: usize, fallback: Value| r.get::<_, String>(col).map(|s| serde_json::from_str(&s).unwrap_or(fallback));
        Ok(ConfigHistoryEntry {
            id: r.get(0)?,
            changed_keys: serde_json::from_value(json(1, Value::Array(Vec::new()))?).unwrap_or_default(),
            prior: json(2, Value::Object(Map::new()))?,
            next: json(3, Value::Object(Map::new()))?,
            actor: r.get(4)?,
            created_at: r.get(5)?,
        })
    };
    let rows = match scope {
        Scope::Platform => conn
            .prepare(&format!("SELECT {columns} FROM platform_config_history ORDER BY created_at DESC, rowid DESC LIMIT ?"))?
            .query_map([limit], map)?
            .collect::<Result<_, _>>()?,
        Scope::Project(project_id) => conn
            .prepare(&format!(
                "SELECT {columns} FROM project_config_history WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
            ))?
            .query_map(params![project_id, limit], map)?
            .collect::<Result<_, _>>()?,
    };
    Ok(rows)
}

impl Store {
    pub async fn platform_config_history(&self, limit: i64) -> Result<Vec<ConfigHistoryEntry>, StoreError> {
        self.call(move |conn| list(conn, Scope::Platform, limit)).await
    }

    pub async fn project_config_history(&self, project_id: String, limit: i64) -> Result<Vec<ConfigHistoryEntry>, StoreError> {
        self.call(move |conn| list(conn, Scope::Project(&project_id), limit)).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::repo::in_tx;
    use crate::testing::{insert_project, mem};

    fn record(conn: &Connection, scope: Scope<'_>, before: Value, after: Value) {
        in_tx(conn, |tx| record_change(tx, scope, &before, &after, "human")).unwrap();
    }

    fn rows(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_record_cannot_open_its_own_transaction_inside_the_callers() {
        let conn = mem();
        let nested = in_tx(&conn, |tx| in_tx(tx, |_| Ok(())));
        assert!(matches!(nested, Err(StoreError::NestedTransaction)));
        assert!(conn.is_autocommit());
    }

    #[test]
    fn only_the_keys_that_differ_are_recorded_with_their_prior_and_next_values() {
        let conn = mem();
        record(&conn, Scope::Platform, json!({"a": 1, "b": {"x": 1}, "gone": true}), json!({"a": 1, "b": {"x": 2}, "new": null}));
        let rows = list(&conn, Scope::Platform, 50).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].changed_keys, ["b", "gone", "new"]);
        assert_eq!(rows[0].prior, json!({"b": {"x": 1}, "gone": true}));
        assert_eq!(rows[0].next, json!({"b": {"x": 2}, "new": null}));
        assert_eq!(rows[0].actor, "human");
    }

    #[test]
    fn a_write_that_changes_nothing_records_nothing() {
        let conn = mem();
        record(&conn, Scope::Platform, json!({"a": [1, 2]}), json!({"a": [1, 2]}));
        assert!(list(&conn, Scope::Platform, 50).unwrap().is_empty());
    }

    #[test]
    fn the_project_ring_buffer_keeps_exactly_the_newest_rows_and_never_evicts_another_project() {
        let conn = mem();
        insert_project(&conn, "p1");
        insert_project(&conn, "p2");
        record(&conn, Scope::Project("p2"), json!({}), json!({"docLint": true}));
        for i in 0..(HISTORY_LIMIT + 5) {
            record(&conn, Scope::Project("p1"), json!({"n": i}), json!({"n": i + 1}));
        }
        let p1: i64 = conn.query_row("SELECT COUNT(*) FROM project_config_history WHERE project_id = 'p1'", [], |r| r.get(0)).unwrap();
        assert_eq!(p1, HISTORY_LIMIT);
        assert_eq!(rows(&conn, "project_config_history"), HISTORY_LIMIT + 1);
        let newest = list(&conn, Scope::Project("p1"), 1000).unwrap();
        assert_eq!(newest[0].next, json!({"n": HISTORY_LIMIT + 5}));
        assert_eq!(newest.last().map(|e| e.next.clone()), Some(json!({"n": 6})));
        assert_eq!(list(&conn, Scope::Project("p2"), 1000).unwrap().len(), 1);
        assert_eq!(list(&conn, Scope::Project("p1"), 0).unwrap().len(), 1);
    }

    #[test]
    fn the_platform_ring_buffer_keeps_exactly_the_newest_rows() {
        let conn = mem();
        for i in 0..(HISTORY_LIMIT + 5) {
            record(&conn, Scope::Platform, json!({"n": i}), json!({"n": i + 1}));
        }
        assert_eq!(rows(&conn, "platform_config_history"), HISTORY_LIMIT);
        let newest = list(&conn, Scope::Platform, 1000).unwrap();
        assert_eq!(newest[0].next, json!({"n": HISTORY_LIMIT + 5}));
        assert_eq!(newest.last().map(|e| e.next.clone()), Some(json!({"n": 6})));
    }

    #[test]
    fn a_string_or_array_session_env_is_archived_masked() {
        assert_eq!(stored_form("sessionEnv", &json!("AB")), Some(json!({"0": "•", "1": "•"})));
        assert_eq!(stored_form("sessionEnv", &json!(["TOK=abc"])), Some(json!({"0": "•••••••"})));
        assert_eq!(stored_form("sessionEnv", &json!({})), None);
    }

    #[test]
    fn a_projects_secrets_are_masked_before_they_are_archived() {
        let conn = mem();
        insert_project(&conn, "p");
        let before = json!({"sessionEnv": {"TOKEN": "abc"}, "orchestration": {"gateCommand": "x", "alertWebhook": {"url": "https://hooks.example/secret", "events": ["a"]}}});
        let after = json!({"sessionEnv": {"TOKEN": "abcdef"}, "orchestration": {"gateCommand": "y", "alertWebhook": {"url": "https://hooks.example/other", "events": ["a"]}}});
        record(&conn, Scope::Project("p"), before, after);
        let row = &list(&conn, Scope::Project("p"), 5).unwrap()[0];
        assert_eq!(row.prior["sessionEnv"], json!({"TOKEN": "•••"}));
        assert_eq!(row.next["sessionEnv"], json!({"TOKEN": "••••••"}));
        assert_eq!(row.prior["orchestration"], json!({"gateCommand": "x", "alertWebhook": {"url": "https://***", "events": ["a"]}}));
        assert_eq!(row.next["orchestration"]["alertWebhook"]["url"], "https://***");
        let stored: String = conn.query_row("SELECT prior_json || next_json FROM project_config_history", [], |r| r.get(0)).unwrap();
        assert!(!stored.contains("secret") && !stored.contains("abc"));
    }

    #[test]
    fn an_emptied_session_env_is_a_change_with_nothing_to_show_on_that_side() {
        let conn = mem();
        insert_project(&conn, "p");
        record(&conn, Scope::Project("p"), json!({"sessionEnv": {"A": "x"}}), json!({"sessionEnv": {}}));
        let row = &list(&conn, Scope::Project("p"), 5).unwrap()[0];
        assert_eq!(row.changed_keys, ["sessionEnv"]);
        assert_eq!(row.prior, json!({"sessionEnv": {"A": "•"}}));
        assert_eq!(row.next, json!({}));
    }
}
