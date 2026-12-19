//! The delivered credentials a spawn's environment is built from. TS: `listCredentialSessionEnvSources` (db.ts:11487) and
//! `markCredentialUndeliverableAndAudit` (db.ts:11593) over `markCredentialUndeliverableNotified` (db.ts:11577).
//!
//! The blob is the envelope CIPHERTEXT; this module never sees a plaintext secret, and the row type prints no blob.

use std::fmt;

use rusqlite::Connection;
use serde_json::json;

use crate::events::{append, NewEvent};
use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

/// One un-revoked delivered credential. `id` is a `delivered_credentials` row id.
#[derive(Clone, PartialEq, Eq)]
pub struct CredentialSourceRow {
    pub id: String,
    pub credential_env_var: String,
    pub secret_blob: String,
    pub delivered_at: String,
}

impl fmt::Debug for CredentialSourceRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialSourceRow")
            .field("id", &self.id)
            .field("credential_env_var", &self.credential_env_var)
            .field("delivered_at", &self.delivered_at)
            .finish_non_exhaustive()
    }
}

/// The project's not-revoked rows, oldest delivered first and then by id, so a rotated key (one name delivered twice) has its newest delivery
/// last and a timestamp tie is still deterministic.
pub(crate) fn sources(conn: &Connection, project_id: &str) -> Result<Vec<CredentialSourceRow>, StoreError> {
    query_all(
        conn,
        "SELECT id, credential_env_var, secret_blob, delivered_at FROM delivered_credentials
         WHERE project_id = ? AND revoked_at IS NULL ORDER BY delivered_at ASC, id ASC",
        [project_id],
        |row| {
            Ok(CredentialSourceRow {
                id: row.get(0)?,
                credential_env_var: row.get(1)?,
                secret_blob: row.get(2)?,
                delivered_at: row.get(3)?,
            })
        },
    )
}

/// Stamps the row once and files the `credential_undeliverable` event in the SAME transaction, so a failed append leaves the row unmarked and
/// a later spawn retries both halves. True only when this call stamped the row; the event is filed only then.
fn mark_undeliverable(conn: &Connection, id: &str, project_id: &str, credential_env_var: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let marked = tx.execute(
            "UPDATE delivered_credentials SET undeliverable_notified_at = ? WHERE id = ? AND undeliverable_notified_at IS NULL",
            rusqlite::params![iso_now(), id],
        )? > 0;
        if marked {
            append(
                tx,
                &NewEvent {
                    manager_session_id: "",
                    kind: "credential_undeliverable",
                    detail: json!({
                        "deliveredCredentialId": id,
                        "projectId": project_id,
                        "credentialEnvVar": credential_env_var,
                        "reason": "reserved-name",
                    }),
                    ..NewEvent::default()
                },
            )?;
        }
        Ok(marked)
    })
}

impl Store {
    pub async fn credential_sources(&self, project_id: String) -> Result<Vec<CredentialSourceRow>, StoreError> {
        self.call(move |conn| sources(conn, &project_id)).await
    }

    pub async fn credential_mark_undeliverable(
        &self,
        id: String,
        project_id: String,
        credential_env_var: String,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| mark_undeliverable(conn, &id, &project_id, &credential_env_var)).await
    }
}

#[cfg(test)]
mod tests;
