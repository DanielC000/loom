use serde_json::json;

use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, mem, race};
use crate::{companion_bindings, companion_config};

const N: usize = 12;

fn new_grant(session: &str, capability: &str, project: Option<&str>) -> NewGrant {
    NewGrant { session_id: session.into(), capability: capability.into(), project_id: project.map(str::to_owned), mode: None, config: None }
}

fn config(value: serde_json::Value) -> Option<Map<String, Value>> {
    value.as_object().cloned()
}

#[test]
fn a_null_project_grant_is_found_updated_and_deleted_by_its_null_key() {
    let conn = mem();
    let own = upsert(&conn, &new_grant("s1", "vault-read", None)).unwrap();
    let again = upsert(&conn, &new_grant("s1", "vault-read", None)).unwrap();
    let other = upsert(&conn, &new_grant("s1", "vault-read", Some("p1"))).unwrap();
    assert_eq!(again.id, own.id);
    assert_ne!(other.id, own.id);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_capability_grants"), 2);
    assert_eq!(get(&conn, "s1", "vault-read", None).unwrap(), Some(again));
    assert_eq!(get(&conn, "s1", "vault-read", Some("p1")).unwrap(), Some(other.clone()));
    assert_eq!(get(&conn, "s1", "vault-read", Some("p2")).unwrap(), None);
    delete(&conn, "s1", "vault-read", None).unwrap();
    assert_eq!(get(&conn, "s1", "vault-read", None).unwrap(), None);
    assert_eq!(for_session(&conn, "s1").unwrap(), vec![other]);
    delete(&conn, "s1", "vault-read", None).unwrap();
    delete(&conn, "s1", "ghost", Some("p1")).unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_capability_grants"), 1);
}

#[test]
fn a_re_upsert_keeps_the_id_and_creation_time_and_an_omitted_mode_or_config_keeps_what_is_stored() {
    let conn = mem();
    let first =
        upsert(&conn, &NewGrant { mode: Some(GrantMode::Act), config: config(json!({ "z": 1, "a": [2] })), ..new_grant("s1", "c", None) })
            .unwrap();
    assert_eq!((first.mode, serde_json::to_string(&first.config).unwrap()), (GrantMode::Act, r#"{"z":1,"a":[2]}"#.to_owned()));
    conn.execute("UPDATE companion_capability_grants SET created_at = 'old'", []).unwrap();
    let kept = upsert(&conn, &new_grant("s1", "c", None)).unwrap();
    assert_eq!(
        (kept.id.as_str(), kept.created_at.as_str(), kept.mode, &kept.config),
        (first.id.as_str(), "old", GrantMode::Act, &first.config)
    );
    let replaced =
        upsert(&conn, &NewGrant { mode: Some(GrantMode::Read), config: config(json!({})), ..new_grant("s1", "c", None) }).unwrap();
    assert_eq!((replaced.mode, replaced.config.len()), (GrantMode::Read, 0));
    assert_eq!(get(&conn, "s1", "c", None).unwrap(), Some(replaced));
    let fresh = upsert(&conn, &new_grant("s1", "d", None)).unwrap();
    assert_eq!((fresh.mode, fresh.config.len()), (GrantMode::Read, 0));
}

#[test]
fn a_corrupt_or_non_object_config_and_an_unknown_mode_read_as_the_defaults() {
    let conn = mem();
    for (config_json, mode) in [("not json", "weird"), ("[1,2]", "read"), ("null", "act"), ("", "act")] {
        conn.execute("DELETE FROM companion_capability_grants", []).unwrap();
        conn.execute(
            "INSERT INTO companion_capability_grants (id, session_id, capability, project_id, mode, config_json, created_at) VALUES ('g', 's1', 'c', NULL, ?, ?, 't')",
            [mode, config_json],
        )
        .unwrap();
        let read = get(&conn, "s1", "c", None).unwrap().unwrap();
        assert_eq!(read.config.len(), 0, "{config_json}");
        assert_eq!(read.mode, if mode == "act" { GrantMode::Act } else { GrantMode::Read }, "{mode}");
    }
}

#[test]
fn grants_are_read_per_session_in_creation_order_and_a_session_delete_clears_only_its_own() {
    let conn = mem();
    for (session, capability, at) in [("s1", "b", "2026-02"), ("s1", "a", "2026-01"), ("s2", "a", "2026-01")] {
        upsert(&conn, &new_grant(session, capability, None)).unwrap();
        conn.execute(
            "UPDATE companion_capability_grants SET created_at = ? WHERE session_id = ? AND capability = ?",
            [at, session, capability],
        )
        .unwrap();
    }
    let order: Vec<String> = for_session(&conn, "s1").unwrap().into_iter().map(|g| g.capability).collect();
    assert_eq!(order, ["a", "b"]);
    delete_for_session(&conn, "s1").unwrap();
    delete_for_session(&conn, "ghost").unwrap();
    assert!(for_session(&conn, "s1").unwrap().is_empty());
    assert_eq!(for_session(&conn, "s2").unwrap().len(), 1);
}

#[test]
fn a_full_unbind_and_a_config_delete_clear_the_session_grants_but_a_per_channel_unbind_keeps_them() {
    let conn = mem();
    for session in ["s1", "s2", "s3"] {
        upsert(&conn, &new_grant(session, "c", None)).unwrap();
    }
    companion_bindings::delete(&conn, "s1", Some("telegram")).unwrap();
    assert_eq!(for_session(&conn, "s1").unwrap().len(), 1);
    companion_bindings::delete(&conn, "s1", None).unwrap();
    assert!(for_session(&conn, "s1").unwrap().is_empty());
    companion_config::delete(&conn, "s2").unwrap();
    assert!(for_session(&conn, "s2").unwrap().is_empty());
    assert_eq!(for_session(&conn, "s3").unwrap().len(), 1);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("grants-api").await;
    let made = store.grant_upsert(NewGrant { mode: Some(GrantMode::Act), ..new_grant("s1", "c", None) }).await.unwrap();
    assert_eq!(store.grant_get("s1".into(), "c".into(), None).await.unwrap(), Some(made.clone()));
    assert_eq!(store.grants_for_session("s1".into()).await.unwrap(), vec![made]);
    store.grant_delete("s1".into(), "c".into(), None).await.unwrap();
    store.grant_upsert(new_grant("s1", "d", Some("p"))).await.unwrap();
    store.grants_delete_for_session("s1".into()).await.unwrap();
    assert!(store.grants_for_session("s1".into()).await.unwrap().is_empty());
}

/// Atomicity: N racing upserts of one NULL-project grant leave one row, and every racer is handed that row's id.
#[tokio::test]
async fn racing_upserts_of_a_null_project_grant_leave_one_row() {
    let (store, _home) = booted("grants-null").await;
    let written = race(N, |_| {
        let s = store.clone();
        async move { s.grant_upsert(new_grant("s1", "c", None)).await.unwrap() }
    })
    .await;
    let stored = store.grants_for_session("s1".into()).await.unwrap();
    assert_eq!(stored.len(), 1);
    assert!(written.iter().all(|g| g.id == stored[0].id), "every racer was handed the stored id");
}

/// Split: every racer reads no grant, then every racer inserts. The unique index does not fire on a NULL project, so each
/// racer leaves its own row.
#[tokio::test]
async fn the_split_read_then_insert_writes_a_null_project_grant_per_racer() {
    let (store, _home) = booted("grants-null-split").await;
    let gate = barrier(N);
    let known = race(N, |_| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let known = s.grant_get("s1".into(), "c".into(), None).await.unwrap().is_some();
            gate.wait().await;
            s.call(|c| {
                Ok(c.execute(
                    "INSERT INTO companion_capability_grants (id, session_id, capability, project_id, mode, config_json, created_at)
                     VALUES (?, 's1', 'c', NULL, 'read', '{}', 't')",
                    [crate::migrate::new_id()],
                )?)
            })
            .await
            .unwrap();
            known
        }
    })
    .await;
    assert!(known.iter().all(|k| !k), "every racer's read found nothing");
    assert_eq!(store.grants_for_session("s1".into()).await.unwrap().len(), N);
}
