//! Masks secrets that rows written before write-time masking left in `project_config_history`. Both scans are
//! idempotent (masking a masked value reproduces it) and never drop or reorder a row's other keys.

use rusqlite::Connection;
use serde_json::{Map, Value};

use crate::mask::{mask_session_env, masked_webhook_url_value};
use crate::StoreError;

pub(super) fn session_env_history(conn: &Connection) -> Result<(), StoreError> {
    rewrite_history(conn, "%sessionEnv%", |blob| {
        let Some(masked) = blob.get("sessionEnv").and_then(mask_session_env) else { return false };
        if blob.get("sessionEnv") == Some(&Value::Object(masked.clone())) {
            return false;
        }
        blob.insert("sessionEnv".into(), Value::Object(masked));
        true
    })
}

pub(super) fn alert_webhook_history(conn: &Connection) -> Result<(), StoreError> {
    rewrite_history(conn, "%orchestration%", |blob| {
        let Some(Value::Object(orchestration)) = blob.get_mut("orchestration") else { return false };
        let Some(Value::Object(webhook)) = orchestration.get_mut("alertWebhook") else { return false };
        let Some(masked) = masked_webhook_url_value(webhook.get("url")) else { return false };
        if webhook.get("url").and_then(Value::as_str) == Some(masked.as_str()) {
            return false;
        }
        webhook.insert("url".into(), Value::String(masked));
        true
    })
}

fn rewrite_history(conn: &Connection, changed_keys_like: &str, mask: impl Fn(&mut Map<String, Value>) -> bool) -> Result<(), StoreError> {
    let rows: Vec<(String, String, String)> = conn
        .prepare("SELECT id, prior_json, next_json FROM project_config_history WHERE changed_keys LIKE ?")?
        .query_map([changed_keys_like], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    if rows.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    for (id, prior_json, next_json) in rows {
        let (Ok(mut prior), Ok(mut next)) = (serde_json::from_str::<Value>(&prior_json), serde_json::from_str::<Value>(&next_json)) else {
            continue;
        };
        let side = |blob: &mut Value| blob.as_object_mut().is_some_and(&mask);
        let prior_changed = side(&mut prior);
        let next_changed = side(&mut next);
        if prior_changed || next_changed {
            tx.execute(
                "UPDATE project_config_history SET prior_json = ?, next_json = ? WHERE id = ?",
                rusqlite::params![serde_json::to_string(&prior)?, serde_json::to_string(&next)?, id],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}
