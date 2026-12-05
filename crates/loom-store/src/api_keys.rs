//! Project API keys, stored hashed: the row API `loom-keys` sits on. The store never sees a secret. `loom-keys` mints the
//! id, salt and hash and passes them in (create, rotate); it reads the stored salt and hash back through `api_key_record`
//! to verify a presented token, and the status gate it applies on top is its own.
//!
//! TS: `createApiKey` to `deleteApiKey` (db.ts 6894 to 6975); `authenticateApiKey` is `loom-keys`.
//!
//! The allowlist check the REST handler ran before `createApiKey`/`updateApiKey` (`validateEndpointAllowlist`) is part of
//! `create` and `update` here, in the same transaction as the write: an agent deleted or demoted from endpoint between a
//! check and its write could otherwise leave an allowlist entry that was never valid.

use loom_contract::enums::KeyStatus;
use loom_contract::keys::{ApiKey, ApiKeyCaps, ApiKeyRecord};
use loom_contract::number::JsNumber;
use loom_contract::secret::Secret;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::agents::non_endpoint_agent;
use crate::repo::{in_tx, json_column, query_all, Sets};
use crate::time::iso_now;
use crate::{Store, StoreError};

pub(crate) fn status(raw: Option<String>) -> KeyStatus {
    KeyStatus::from(raw.as_deref().unwrap_or("active"))
}

/// The only way a status reaches a column, for API keys and gateway tokens alike. A value outside the three is refused here, so no writer can
/// store one; a foreign database that holds one is still read (and refused as revoked by the gate).
pub(crate) fn writable_status(status: &KeyStatus) -> Result<&str, StoreError> {
    match status {
        KeyStatus::Other(_) => Err(StoreError::Invariant("a key status must be active, paused or revoked")),
        known => Ok(known.as_str()),
    }
}

fn record(r: &Row<'_>) -> rusqlite::Result<ApiKeyRecord> {
    let cap = |col: &str| -> rusqlite::Result<Option<JsNumber>> { Ok(r.get::<_, Option<f64>>(col)?.map(JsNumber)) };
    Ok(ApiKeyRecord {
        key: ApiKey {
            id: r.get("id")?,
            project_id: r.get("project_id")?,
            name: r.get::<_, Option<String>>("name")?.unwrap_or_default(),
            endpoint_agent_ids: json_column(r.get("endpoint_agent_ids")?, Vec::new),
            caps: ApiKeyCaps {
                max_concurrent_runs: cap("max_concurrent_runs")?,
                daily_token_cap: cap("daily_token_cap")?,
                daily_spend_cap: cap("daily_spend_cap")?,
            },
            status: status(r.get("status")?),
            created_at: r.get("created_at")?,
            rotated_at: r.get("rotated_at")?,
        },
        salt: r.get::<_, String>("salt")?.into(),
        hash: r.get::<_, String>("hash")?.into(),
    })
}

/// A project's keys, newest first.
pub(crate) fn list(conn: &Connection, project_id: &str) -> Result<Vec<ApiKey>, StoreError> {
    let rows = query_all(conn, "SELECT * FROM api_keys WHERE project_id = ? ORDER BY created_at DESC", [project_id], record)?;
    Ok(rows.into_iter().map(|r| r.key).collect())
}

/// The full record, salt and hash included, for verifying a token. Never serialize it to a client.
pub(crate) fn get_record(conn: &Connection, id: &str) -> Result<Option<ApiKeyRecord>, StoreError> {
    Ok(conn.query_row("SELECT * FROM api_keys WHERE id = ?", [id], record).optional()?)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<ApiKey>, StoreError> {
    Ok(get_record(conn, id)?.map(|r| r.key))
}

/// What a create supplies: the minted id, salt and hash, and the key's metadata.
#[derive(Debug, Clone)]
pub struct NewApiKey {
    pub id: String,
    pub salt: Secret,
    pub hash: Secret,
    pub project_id: String,
    pub name: String,
    pub endpoint_agent_ids: Vec<String>,
    pub caps: ApiKeyCaps,
    /// `None` is active.
    pub status: Option<KeyStatus>,
}

/// The outcome of a write that validates the endpoint allowlist.
#[derive(Debug, Clone, PartialEq)]
pub enum KeyWrite {
    Written(ApiKey),
    /// This agent id is not an endpoint agent of the key's project; nothing was written.
    BadEndpointAgent(String),
    NotFound,
}

/// The insert alone, with no allowlist check: `create` is the checked entry point.
pub(crate) fn insert_record(conn: &Connection, new: &NewApiKey) -> Result<(), StoreError> {
    let cap = |c: Option<JsNumber>| c.map(|n| n.0);
    let active = KeyStatus::Active;
    let status = writable_status(new.status.as_ref().unwrap_or(&active))?;
    conn.execute(
        "INSERT INTO api_keys (id, project_id, name, salt, hash, endpoint_agent_ids, max_concurrent_runs, daily_token_cap,
            daily_spend_cap, status, created_at, rotated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        params![
            new.id,
            new.project_id,
            new.name,
            new.salt.as_str(),
            new.hash.as_str(),
            serde_json::to_string(&new.endpoint_agent_ids)?,
            cap(new.caps.max_concurrent_runs),
            cap(new.caps.daily_token_cap),
            cap(new.caps.daily_spend_cap),
            status,
            iso_now(),
        ],
    )?;
    Ok(())
}

pub(crate) fn create(conn: &Connection, new: &NewApiKey) -> Result<KeyWrite, StoreError> {
    in_tx(conn, |tx| {
        if let Some(bad) = non_endpoint_agent(tx, &new.project_id, &new.endpoint_agent_ids)? {
            return Ok(KeyWrite::BadEndpointAgent(bad));
        }
        insert_record(tx, new)?;
        Ok(get(tx, &new.id)?.map_or(KeyWrite::NotFound, KeyWrite::Written))
    })
}

/// A partial edit of the metadata. The secret is never touched here; `rotate` is the only path that changes it.
#[derive(Debug, Default, Clone)]
pub struct ApiKeyPatch {
    pub name: Option<String>,
    pub endpoint_agent_ids: Option<Vec<String>>,
    /// Replaces all three caps (an unset one becomes uncapped).
    pub caps: Option<ApiKeyCaps>,
    pub status: Option<KeyStatus>,
}

pub(crate) fn update(conn: &Connection, id: &str, patch: &ApiKeyPatch) -> Result<KeyWrite, StoreError> {
    in_tx(conn, |tx| {
        let Some(existing) = get(tx, id)? else { return Ok(KeyWrite::NotFound) };
        if let Some(ids) = &patch.endpoint_agent_ids {
            if let Some(bad) = non_endpoint_agent(tx, &existing.project_id, ids)? {
                return Ok(KeyWrite::BadEndpointAgent(bad));
            }
        }
        let status = patch.status.as_ref().map(|s| writable_status(s).map(str::to_owned)).transpose()?;
        let mut sets = Sets::default();
        sets.set_opt("name", patch.name.clone()).set_opt("status", status);
        if let Some(ids) = &patch.endpoint_agent_ids {
            sets.set("endpoint_agent_ids", serde_json::to_string(ids)?);
        }
        if let Some(caps) = &patch.caps {
            sets.set("max_concurrent_runs", caps.max_concurrent_runs.map(|n| n.0))
                .set("daily_token_cap", caps.daily_token_cap.map(|n| n.0))
                .set("daily_spend_cap", caps.daily_spend_cap.map(|n| n.0));
        }
        sets.run(tx, "api_keys", id)?;
        Ok(get(tx, id)?.map_or(KeyWrite::NotFound, KeyWrite::Written))
    })
}

/// Replaces the secret of the SAME row: the old token stops verifying at once. Identity, allowlist, caps and status stay.
/// The returned key is read after the write. `None` when the id is unknown.
pub(crate) fn rotate(conn: &Connection, id: &str, salt: &str, hash: &str) -> Result<Option<ApiKey>, StoreError> {
    conn.execute("UPDATE api_keys SET salt = ?, hash = ?, rotated_at = ? WHERE id = ?", params![salt, hash, iso_now(), id])?;
    get(conn, id)
}

/// A hard revoke; a soft one is `update` with status `revoked`.
pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM api_keys WHERE id = ?", [id])?;
    Ok(())
}

impl Store {
    pub async fn api_keys_list(&self, project_id: String) -> Result<Vec<ApiKey>, StoreError> {
        self.call(move |conn| list(conn, &project_id)).await
    }

    pub async fn api_key_get(&self, id: String) -> Result<Option<ApiKey>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    /// With salt and hash, for `loom-keys` to verify a token against.
    pub async fn api_key_record(&self, id: String) -> Result<Option<ApiKeyRecord>, StoreError> {
        self.call(move |conn| get_record(conn, &id)).await
    }

    pub async fn api_key_create(&self, new: NewApiKey) -> Result<KeyWrite, StoreError> {
        self.call(move |conn| create(conn, &new)).await
    }

    pub async fn api_key_update(&self, id: String, patch: ApiKeyPatch) -> Result<KeyWrite, StoreError> {
        self.call(move |conn| update(conn, &id, &patch)).await
    }

    pub async fn api_key_rotate(&self, id: String, salt: String, hash: String) -> Result<Option<ApiKey>, StoreError> {
        self.call(move |conn| rotate(conn, &id, &salt, &hash)).await
    }

    pub async fn api_key_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::{self, AgentPatch};
    use crate::testing::{booted, count, insert_agent_row, insert_project, insert_row, mem, TempDir};

    fn caps() -> ApiKeyCaps {
        ApiKeyCaps { max_concurrent_runs: Some(JsNumber(2.0)), daily_token_cap: None, daily_spend_cap: Some(JsNumber(1.5)) }
    }

    fn new_key(id: &str, project: &str, allow: &[&str]) -> NewApiKey {
        NewApiKey {
            id: id.into(),
            salt: format!("salt-{id}").into(),
            hash: format!("hash-{id}").into(),
            project_id: project.into(),
            name: id.into(),
            endpoint_agent_ids: allow.iter().map(|s| (*s).to_owned()).collect(),
            caps: caps(),
            status: None,
        }
    }

    fn with_endpoint_agent(conn: &Connection) {
        insert_project(conn, "p");
        insert_agent_row(conn, "p", "ep");
        conn.execute("UPDATE agents SET endpoint = 1 WHERE id = 'ep'", []).unwrap();
        insert_agent_row(conn, "p", "plain");
    }

    #[test]
    fn a_created_key_keeps_its_secret_columns_out_of_the_public_shape() {
        let conn = mem();
        with_endpoint_agent(&conn);
        let KeyWrite::Written(key) = create(&conn, &new_key("k", "p", &["ep"])).unwrap() else { unreachable!("allowlist is valid") };
        assert_eq!(
            (key.id.as_str(), key.status.clone(), key.rotated_at.clone(), key.endpoint_agent_ids.clone()),
            ("k", KeyStatus::Active, None, vec!["ep".to_owned()])
        );
        assert_eq!(
            serde_json::to_value(key.caps).unwrap(),
            serde_json::json!({"maxConcurrentRuns": 2, "dailyTokenCap": null, "dailySpendCap": 1.5})
        );
        let stored = get_record(&conn, "k").unwrap().unwrap();
        assert_eq!((stored.salt.as_str(), stored.hash.as_str(), stored.key), ("salt-k", "hash-k", key));
        assert!(!serde_json::to_string(&get(&conn, "k").unwrap()).unwrap().contains("salt"));
        assert_eq!(get(&conn, "ghost").unwrap(), None);
    }

    #[test]
    fn a_formatted_record_or_create_request_never_contains_the_secret_bytes() {
        let conn = mem();
        with_endpoint_agent(&conn);
        let new = NewApiKey { salt: "SALT-9f3".into(), hash: "HASH-77a".into(), ..new_key("k", "p", &[]) };
        create(&conn, &new).unwrap();
        let shown = format!("{new:?} {:?} {:#?}", get_record(&conn, "k").unwrap(), get_record(&conn, "k").unwrap());
        assert!(!shown.contains("SALT-9f3") && !shown.contains("HASH-77a"), "{shown}");
        assert!(shown.contains("<redacted>"));
    }

    #[test]
    fn keys_list_newest_first_per_project() {
        let conn = mem();
        with_endpoint_agent(&conn);
        insert_project(&conn, "q");
        for (id, project, at) in [("old", "p", "2026-01-01"), ("new", "p", "2026-02-01"), ("other", "q", "2026-03-01")] {
            insert_row(&conn, "api_keys", &[("id", id), ("project_id", project), ("created_at", at)]);
        }
        let ids: Vec<_> = list(&conn, "p").unwrap().into_iter().map(|k| k.id).collect();
        assert_eq!(ids, ["new", "old"]);
    }

    #[test]
    fn an_unreadable_allowlist_reads_as_empty_and_a_null_status_as_active() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_row(&conn, "api_keys", &[("id", "k"), ("project_id", "p"), ("endpoint_agent_ids", "{")]);
        let key = get(&conn, "k").unwrap().unwrap();
        assert_eq!((key.endpoint_agent_ids, key.status), (vec![], KeyStatus::Active));
    }

    #[test]
    fn create_and_update_refuse_an_allowlist_entry_that_is_not_an_endpoint_agent_and_write_nothing() {
        let conn = mem();
        with_endpoint_agent(&conn);
        assert_eq!(create(&conn, &new_key("k", "p", &["ep", "plain"])).unwrap(), KeyWrite::BadEndpointAgent("plain".into()));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM api_keys"), 0);
        create(&conn, &new_key("k", "p", &["ep"])).unwrap();
        let patch = ApiKeyPatch { name: Some("renamed".into()), endpoint_agent_ids: Some(vec!["ghost".into()]), ..Default::default() };
        assert_eq!(update(&conn, "k", &patch).unwrap(), KeyWrite::BadEndpointAgent("ghost".into()));
        assert_eq!(get(&conn, "k").unwrap().unwrap().name, "k", "the refused patch wrote none of its fields");
        assert_eq!(update(&conn, "ghost", &ApiKeyPatch::default()).unwrap(), KeyWrite::NotFound);
    }

    #[test]
    fn an_update_writes_only_the_named_fields_and_replaces_the_caps_as_a_set() {
        let conn = mem();
        with_endpoint_agent(&conn);
        create(&conn, &new_key("k", "p", &["ep"])).unwrap();
        let only_status = ApiKeyPatch { status: Some(KeyStatus::Paused), ..Default::default() };
        let KeyWrite::Written(key) = update(&conn, "k", &only_status).unwrap() else { unreachable!("exists") };
        assert_eq!((key.status, key.caps, key.name.as_str()), (KeyStatus::Paused, caps(), "k"));
        let new_caps = ApiKeyCaps { max_concurrent_runs: None, daily_token_cap: Some(JsNumber(100.0)), daily_spend_cap: None };
        let patch = ApiKeyPatch { caps: Some(new_caps), endpoint_agent_ids: Some(vec![]), ..Default::default() };
        let KeyWrite::Written(key) = update(&conn, "k", &patch).unwrap() else { unreachable!("exists") };
        assert_eq!((key.caps, key.endpoint_agent_ids, key.status), (new_caps, vec![], KeyStatus::Paused));
    }

    #[test]
    fn a_status_outside_the_three_is_refused_by_create_and_update_and_nothing_is_written() {
        let conn = mem();
        with_endpoint_agent(&conn);
        let odd = KeyStatus::Other("Revoked".into());
        let new = NewApiKey { status: Some(odd.clone()), ..new_key("k", "p", &[]) };
        assert!(matches!(create(&conn, &new), Err(StoreError::Invariant(_))));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM api_keys"), 0);
        create(&conn, &new_key("k", "p", &[])).unwrap();
        let patch = ApiKeyPatch { name: Some("renamed".into()), status: Some(odd), ..Default::default() };
        assert!(matches!(update(&conn, "k", &patch), Err(StoreError::Invariant(_))));
        let key = get(&conn, "k").unwrap().unwrap();
        assert_eq!((key.status, key.name.as_str()), (KeyStatus::Active, "k"), "the refused patch wrote none of its fields");
        for known in [KeyStatus::Paused, KeyStatus::Revoked, KeyStatus::Active] {
            let patch = ApiKeyPatch { status: Some(known.clone()), ..Default::default() };
            let KeyWrite::Written(key) = update(&conn, "k", &patch).unwrap() else { unreachable!("exists") };
            assert_eq!(key.status, known);
        }
    }

    #[test]
    fn rotation_replaces_salt_and_hash_of_the_same_row_and_stamps_the_time() {
        let conn = mem();
        with_endpoint_agent(&conn);
        create(&conn, &new_key("k", "p", &[])).unwrap();
        let key = rotate(&conn, "k", "salt2", "hash2").unwrap().unwrap();
        assert!(key.rotated_at.is_some());
        let stored = get_record(&conn, "k").unwrap().unwrap();
        assert_eq!((stored.salt.as_str(), stored.hash.as_str(), stored.key.name.as_str()), ("salt2", "hash2", "k"));
        assert_eq!(rotate(&conn, "ghost", "s", "h").unwrap(), None);
        delete(&conn, "k").unwrap();
        delete(&conn, "k").unwrap();
        assert_eq!(get(&conn, "k").unwrap(), None);
    }

    async fn store_with_endpoint_agent(tag: &str) -> (Store, TempDir) {
        let (store, home) = booted(tag).await;
        store
            .call(|c| {
                with_endpoint_agent(c);
                Ok(())
            })
            .await
            .unwrap();
        (store, home)
    }

    /// Demotes the endpoint agent and reports how many keys existed at that moment: the witness for whether a create had
    /// already written (the final state cannot tell "created, then demoted" from "validated, demoted, then inserted").
    async fn demote_and_count_keys(store: &Store) -> i64 {
        let demote = |c: &Connection| {
            agents::update(c, "ep", &AgentPatch { endpoint: Some(false), ..Default::default() })?;
            Ok(count(c, "SELECT COUNT(*) FROM api_keys"))
        };
        store.call(demote).await.unwrap()
    }

    /// Atomicity: a key that was written was valid when it was written. The two schedules are explicit, create then
    /// demotion and demotion then create, so nothing depends on scheduling. The demotion records how many keys existed.
    #[tokio::test]
    async fn a_created_key_was_valid_when_it_was_written_in_either_order() {
        let (store, _home) = store_with_endpoint_agent("key-create-first").await;
        let created = store.api_key_create(new_key("k", "p", &["ep"])).await.unwrap();
        assert!(matches!(created, KeyWrite::Written(_)));
        assert_eq!(demote_and_count_keys(&store).await, 1);

        let (store, _home) = store_with_endpoint_agent("key-demote-first").await;
        assert_eq!(demote_and_count_keys(&store).await, 0);
        let refused = store.api_key_create(new_key("k", "p", &["ep"])).await.unwrap();
        assert_eq!(refused, KeyWrite::BadEndpointAgent("ep".into()));
        assert_eq!(store.api_keys_list("p".into()).await.unwrap().len(), 0);
    }

    /// The split version (validate in one call, insert in a later one) with the demotion in between, the schedule a race
    /// produces: it writes its key after the agent was demoted, while the demotion saw no key.
    #[tokio::test]
    async fn the_split_validate_then_insert_writes_a_key_after_the_agent_was_demoted() {
        let (store, _home) = store_with_endpoint_agent("key-create-split").await;
        let bad = store.call(|c| non_endpoint_agent(c, "p", &["ep".to_owned()])).await.unwrap();
        assert_eq!(bad, None, "validation passed");
        let seen_by_demotion = demote_and_count_keys(&store).await;
        store.call(|c| insert_record(c, &new_key("k", "p", &["ep"]))).await.unwrap();
        assert_eq!(seen_by_demotion, 0);
        let stored = store.api_key_get("k".into()).await.unwrap().unwrap();
        assert_eq!(stored.endpoint_agent_ids, ["ep"], "a key whose allowlist entry is no longer an endpoint agent");
    }

    async fn store_with_key(tag: &str) -> (Store, TempDir) {
        let (store, home) = store_with_endpoint_agent(tag).await;
        store.call(|c| create(c, &new_key("k", "p", &[])).map(drop)).await.unwrap();
        (store, home)
    }

    /// Deletes the key and reports the hash it found stored: the witness for whether a rotation had written.
    async fn delete_and_read_hash(store: &Store) -> Option<String> {
        let delete_it = |c: &Connection| {
            let hash = get_record(c, "k")?.map(|r| r.hash.as_str().to_owned());
            delete(c, "k")?;
            Ok(hash)
        };
        store.call(delete_it).await.unwrap()
    }

    /// Atomicity: a rotation that reports a key had written its new hash before a delete that follows it.
    #[tokio::test]
    async fn a_rotation_that_reports_a_key_had_written_before_the_delete_ran() {
        let (store, _home) = store_with_key("key-rotate").await;
        let rotated = store.api_key_rotate("k".into(), "s2".into(), "h2".into()).await.unwrap();
        assert!(rotated.is_some());
        assert_eq!(delete_and_read_hash(&store).await.as_deref(), Some("h2"));
    }

    /// The split rotation (read the record, then write) with the delete in between: it still reports a key, although the
    /// delete found the old hash and its write matched no row.
    #[tokio::test]
    async fn the_split_rotation_reports_a_key_the_delete_had_already_removed() {
        let (store, _home) = store_with_key("key-rotate-split").await;
        let read = store.api_key_record("k".into()).await.unwrap();
        let seen_by_delete = delete_and_read_hash(&store).await;
        store.call(|c| Ok(c.execute("UPDATE api_keys SET salt = 's2', hash = 'h2' WHERE id = 'k'", [])?)).await.unwrap();
        assert!(read.is_some(), "the split rotation answers from its stale read");
        assert_eq!(seen_by_delete.as_deref(), Some("hash-k"));
        assert!(store.api_key_get("k".into()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn rotating_a_key_that_is_already_gone_reports_none() {
        let (store, _home) = store_with_key("key-rotate-gone").await;
        store.api_key_delete("k".into()).await.unwrap();
        assert_eq!(store.api_key_rotate("k".into(), "s".into(), "h".into()).await.unwrap(), None);
    }
}
