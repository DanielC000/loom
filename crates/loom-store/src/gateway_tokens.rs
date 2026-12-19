//! Daemon-global gateway tokens for a non-loopback bind, stored hashed. The store never sees a secret: `loom-keys` mints
//! the id, salt and hash and verifies a presented token against `gateway_token_record`.
//!
//! TS: `createGatewayToken` to `deleteGatewayToken` (db.ts 6999 to 7063). Rotation replaces the secret at once with no
//! grace window (decision 80e2093f, KEEP); closing the sockets opened under the old secret is the gateway's (decision
//! 3c205fb5). `getGatewayAuthAttempts` and its two siblings (db.ts 7089 to 7109) are not ported: since card 179b6227 the
//! TS source itself says nothing reads or writes `gateway_auth_attempts` ("LEGACY, no longer consulted"); the table stays
//! in the schema.

use loom_contract::enums::KeyStatus;
use loom_contract::keys::{GatewayToken, GatewayTokenRecord};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::api_keys::{status, writable_status};
use crate::repo::{query_all, Sets};
use crate::time::iso_now;
use crate::{Store, StoreError};

fn record(r: &Row<'_>) -> rusqlite::Result<GatewayTokenRecord> {
    Ok(GatewayTokenRecord {
        token: GatewayToken {
            id: r.get("id")?,
            name: r.get::<_, Option<String>>("name")?.unwrap_or_default(),
            status: status(r.get("status")?),
            created_at: r.get("created_at")?,
            rotated_at: r.get("rotated_at")?,
        },
        salt: r.get::<_, String>("salt")?.into(),
        hash: r.get::<_, String>("hash")?.into(),
    })
}

/// Every token, newest first.
pub(crate) fn list(conn: &Connection) -> Result<Vec<GatewayToken>, StoreError> {
    let rows = query_all(conn, "SELECT * FROM gateway_tokens ORDER BY created_at DESC", [], record)?;
    Ok(rows.into_iter().map(|r| r.token).collect())
}

/// The full record, salt and hash included. Never serialize it to a client.
pub(crate) fn get_record(conn: &Connection, id: &str) -> Result<Option<GatewayTokenRecord>, StoreError> {
    Ok(conn.query_row("SELECT * FROM gateway_tokens WHERE id = ?", [id], record).optional()?)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<GatewayToken>, StoreError> {
    Ok(get_record(conn, id)?.map(|r| r.token))
}

/// Inserts an active token with the minted id, salt and hash.
pub(crate) fn create(conn: &Connection, id: &str, salt: &str, hash: &str, name: &str) -> Result<GatewayToken, StoreError> {
    conn.execute(
        "INSERT INTO gateway_tokens (id, name, salt, hash, status, created_at, rotated_at) VALUES (?, ?, ?, ?, 'active', ?, NULL)",
        params![id, name, salt, hash, iso_now()],
    )?;
    get(conn, id)?.ok_or(StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
}

/// Name and status only (pause and revoke live here); the secret is never touched.
pub(crate) fn update(conn: &Connection, id: &str, name: Option<&str>, new_status: Option<&KeyStatus>) -> Result<(), StoreError> {
    let status = new_status.map(|s| writable_status(s).map(str::to_owned)).transpose()?;
    let mut sets = Sets::default();
    sets.set_opt("name", name.map(str::to_owned)).set_opt("status", status);
    sets.run(conn, "gateway_tokens", id)?;
    Ok(())
}

/// Replaces the secret of the SAME row; `None` when the id is unknown. The answer is read after the write.
pub(crate) fn rotate(conn: &Connection, id: &str, salt: &str, hash: &str) -> Result<Option<GatewayToken>, StoreError> {
    conn.execute("UPDATE gateway_tokens SET salt = ?, hash = ?, rotated_at = ? WHERE id = ?", params![salt, hash, iso_now(), id])?;
    get(conn, id)
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM gateway_tokens WHERE id = ?", [id])?;
    Ok(())
}

impl Store {
    pub async fn gateway_tokens_list(&self) -> Result<Vec<GatewayToken>, StoreError> {
        self.call(list).await
    }

    pub async fn gateway_token_get(&self, id: String) -> Result<Option<GatewayToken>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    /// With salt and hash, for `loom-keys` to verify a token against.
    pub async fn gateway_token_record(&self, id: String) -> Result<Option<GatewayTokenRecord>, StoreError> {
        self.call(move |conn| get_record(conn, &id)).await
    }

    pub async fn gateway_token_create(&self, id: String, salt: String, hash: String, name: String) -> Result<GatewayToken, StoreError> {
        self.call(move |conn| create(conn, &id, &salt, &hash, &name)).await
    }

    pub async fn gateway_token_update(&self, id: String, name: Option<String>, status: Option<KeyStatus>) -> Result<(), StoreError> {
        self.call(move |conn| update(conn, &id, name.as_deref(), status.as_ref())).await
    }

    pub async fn gateway_token_rotate(&self, id: String, salt: String, hash: String) -> Result<Option<GatewayToken>, StoreError> {
        self.call(move |conn| rotate(conn, &id, &salt, &hash)).await
    }

    pub async fn gateway_token_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{insert_row, mem};

    #[test]
    fn a_created_token_is_active_and_its_record_carries_salt_and_hash_only_internally() {
        let conn = mem();
        let token = create(&conn, "t", "salt", "hash", "remote").unwrap();
        assert_eq!((token.status.clone(), token.name.as_str(), token.rotated_at.clone()), (KeyStatus::Active, "remote", None));
        let stored = get_record(&conn, "t").unwrap().unwrap();
        assert_eq!((stored.salt.as_str(), stored.hash.as_str(), stored.token.clone()), ("salt", "hash", token.clone()));
        let wire = serde_json::to_string(&token).unwrap();
        assert!(!wire.contains("salt") && !wire.contains("hash"));
        assert_eq!(get(&conn, "ghost").unwrap(), None);
    }

    #[test]
    fn a_formatted_record_never_contains_the_secret_bytes() {
        let conn = mem();
        create(&conn, "t", "SALT-9f3", "HASH-77a", "n").unwrap();
        let shown = format!("{:?}", get_record(&conn, "t").unwrap());
        assert!(!shown.contains("SALT-9f3") && !shown.contains("HASH-77a") && shown.contains("<redacted>"), "{shown}");
    }

    #[test]
    fn a_status_outside_the_three_is_refused_and_the_row_keeps_its_name_and_status() {
        let conn = mem();
        create(&conn, "t", "salt", "hash", "a").unwrap();
        for odd in ["Revoked", "", "disabled"] {
            let refused = update(&conn, "t", Some("b"), Some(&KeyStatus::Other(odd.into())));
            assert!(matches!(refused, Err(StoreError::Invariant(_))), "{odd:?}");
        }
        let kept = get(&conn, "t").unwrap().unwrap();
        assert_eq!((kept.name.as_str(), kept.status), ("a", KeyStatus::Active));
        for known in [KeyStatus::Paused, KeyStatus::Revoked, KeyStatus::Active] {
            update(&conn, "t", None, Some(&known)).unwrap();
            assert_eq!(get(&conn, "t").unwrap().unwrap().status, known);
        }
    }

    #[test]
    fn tokens_list_newest_first_and_an_unknown_status_is_kept_for_the_gate_to_refuse() {
        let conn = mem();
        for (id, at) in [("old", "2026-01-01"), ("new", "2026-02-01")] {
            insert_row(&conn, "gateway_tokens", &[("id", id), ("created_at", at), ("status", "odd")]);
        }
        let listed = list(&conn).unwrap();
        assert_eq!(listed.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["new", "old"]);
        assert_eq!(listed[0].status, KeyStatus::Other("odd".into()));
    }

    #[test]
    fn update_changes_name_and_status_only_and_rotation_replaces_the_secret_in_place() {
        let conn = mem();
        create(&conn, "t", "salt", "hash", "a").unwrap();
        update(&conn, "t", None, None).unwrap();
        update(&conn, "t", Some("b"), Some(&KeyStatus::Paused)).unwrap();
        let rotated = rotate(&conn, "t", "salt2", "hash2").unwrap().unwrap();
        assert_eq!((rotated.name.as_str(), rotated.status.clone()), ("b", KeyStatus::Paused));
        assert!(rotated.rotated_at.is_some());
        let stored = get_record(&conn, "t").unwrap().unwrap();
        assert_eq!((stored.salt.as_str(), stored.hash.as_str()), ("salt2", "hash2"));
        assert_eq!(rotate(&conn, "ghost", "s", "h").unwrap(), None);
        delete(&conn, "t").unwrap();
        delete(&conn, "t").unwrap();
        assert_eq!(get(&conn, "t").unwrap(), None);
    }
}
