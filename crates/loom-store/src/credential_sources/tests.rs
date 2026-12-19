use super::*;
use crate::testing::{insert_project, insert_row, mem};

const NO_EVENT: &str = "CREATE TRIGGER no_event BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;";

fn deliver(conn: &Connection, project: &str, id: &str, var: &str, at: &str, extra: &[(&str, &str)]) {
    let mut columns =
        vec![("id", id), ("project_id", project), ("credential_env_var", var), ("secret_blob", "v1:ciphertext-only"), ("delivered_at", at)];
    columns.extend_from_slice(extra);
    insert_row(conn, "delivered_credentials", &columns);
}

fn ids(rows: &[CredentialSourceRow]) -> Vec<&str> {
    rows.iter().map(|r| r.id.as_str()).collect()
}

fn events(conn: &Connection) -> Vec<(String, String)> {
    query_all(conn, "SELECT manager_session_id, detail_json FROM orchestration_events WHERE kind = 'credential_undeliverable'", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
    .unwrap()
}

fn notified(conn: &Connection, id: &str) -> Option<String> {
    conn.query_row("SELECT undeliverable_notified_at FROM delivered_credentials WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

#[test]
fn rows_come_oldest_delivered_first_and_a_tie_breaks_by_id() {
    let conn = mem();
    insert_project(&conn, "p");
    deliver(&conn, "p", "c", "K", "2026-03-01T00:00:00.000Z", &[]);
    deliver(&conn, "p", "b", "K", "2026-01-01T00:00:00.000Z", &[]);
    deliver(&conn, "p", "a", "K", "2026-01-01T00:00:00.000Z", &[]);
    deliver(&conn, "p", "d", "K", "2026-02-01T00:00:00.000Z", &[]);
    assert_eq!(ids(&sources(&conn, "p").unwrap()), ["a", "b", "d", "c"]);
}

#[test]
fn a_revoked_row_and_another_projects_row_are_not_sources() {
    let conn = mem();
    insert_project(&conn, "p");
    insert_project(&conn, "q");
    deliver(&conn, "p", "live", "A", "2026-01-01T00:00:00.000Z", &[]);
    deliver(&conn, "p", "gone", "B", "2026-01-02T00:00:00.000Z", &[("revoked_at", "2026-02-01T00:00:00.000Z")]);
    deliver(&conn, "q", "other", "C", "2026-01-03T00:00:00.000Z", &[]);
    let rows = sources(&conn, "p").unwrap();
    assert_eq!(ids(&rows), ["live"]);
    assert_eq!((rows[0].credential_env_var.as_str(), rows[0].secret_blob.as_str()), ("A", "v1:ciphertext-only"));
}

#[test]
fn a_row_is_marked_once_and_files_exactly_one_event() {
    let conn = mem();
    insert_project(&conn, "p");
    deliver(&conn, "p", "r1", "PATH", "2026-01-01T00:00:00.000Z", &[]);
    assert!(mark_undeliverable(&conn, "r1", "p", "PATH").unwrap());
    assert!(notified(&conn, "r1").is_some());
    assert!(!mark_undeliverable(&conn, "r1", "p", "PATH").unwrap(), "the second call stamps nothing");
    let filed = events(&conn);
    assert_eq!(filed.len(), 1);
    assert_eq!(filed[0].0, "", "the reference files it under an empty manager id");
    let detail: serde_json::Value = serde_json::from_str(&filed[0].1).unwrap();
    assert_eq!(detail, json!({"deliveredCredentialId": "r1", "projectId": "p", "credentialEnvVar": "PATH", "reason": "reserved-name"}));
}

#[test]
fn marking_a_row_that_does_not_exist_files_nothing() {
    let conn = mem();
    assert!(!mark_undeliverable(&conn, "missing", "p", "PATH").unwrap());
    assert!(events(&conn).is_empty());
}

#[test]
fn a_failed_append_leaves_the_row_unmarked_and_a_later_call_retries_both_halves() {
    let conn = mem();
    insert_project(&conn, "p");
    deliver(&conn, "p", "r1", "PATH", "2026-01-01T00:00:00.000Z", &[]);
    conn.execute_batch(NO_EVENT).unwrap();
    assert!(mark_undeliverable(&conn, "r1", "p", "PATH").is_err());
    assert_eq!(notified(&conn, "r1"), None, "the stamp rolled back with the failed append");
    conn.execute_batch("DROP TRIGGER no_event").unwrap();
    assert!(mark_undeliverable(&conn, "r1", "p", "PATH").unwrap());
    assert_eq!(events(&conn).len(), 1);
}

#[test]
fn a_source_row_prints_no_blob() {
    let row = CredentialSourceRow {
        id: "r".into(),
        credential_env_var: "TOKEN".into(),
        secret_blob: "v1:BLOB-MARKER".into(),
        delivered_at: "t".into(),
    };
    let printed = format!("{row:?}");
    assert!(printed.contains("TOKEN") && !printed.contains("BLOB-MARKER"), "{printed}");
}

#[tokio::test]
async fn the_store_methods_read_and_mark_over_the_db_thread() {
    let (store, _home) = crate::testing::booted("credential-sources").await;
    store
        .call(|conn| {
            insert_project(conn, "p");
            deliver(conn, "p", "r1", "NODE_OPTIONS", "2026-01-01T00:00:00.000Z", &[]);
            Ok(())
        })
        .await
        .unwrap();
    let rows = store.credential_sources("p".into()).await.unwrap();
    assert_eq!(ids(&rows), ["r1"]);
    assert!(store.credential_mark_undeliverable("r1".into(), "p".into(), "NODE_OPTIONS".into()).await.unwrap());
    assert!(!store.credential_mark_undeliverable("r1".into(), "p".into(), "NODE_OPTIONS".into()).await.unwrap());
}
