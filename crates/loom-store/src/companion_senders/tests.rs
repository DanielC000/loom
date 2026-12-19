use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, mem, race};

const N: usize = 12;

#[test]
fn a_re_add_keeps_the_id_and_creation_time_and_replaces_the_label() {
    let conn = mem();
    let first = add(&conn, "s1", "telegram", "u1", Some("Ann")).unwrap();
    conn.execute("UPDATE companion_allowed_senders SET created_at = 'old'", []).unwrap();
    let again = add(&conn, "s1", "telegram", "u1", Some("Anne")).unwrap();
    assert_eq!((again.id.as_str(), again.created_at.as_str(), again.label.as_deref()), (first.id.as_str(), "old", Some("Anne")));
    assert_eq!(list(&conn, "s1").unwrap(), vec![again]);
    let cleared = add(&conn, "s1", "telegram", "u1", None).unwrap();
    assert_eq!((cleared.label, count(&conn, "SELECT COUNT(*) FROM companion_allowed_senders WHERE label IS NULL")), (None, 1));
}

#[test]
fn the_allowlist_is_per_session_channel_and_sender() {
    let conn = mem();
    add(&conn, "s1", "telegram", "u1", None).unwrap();
    assert!(is_allowed(&conn, "s1", "telegram", "u1").unwrap());
    for (session, channel, sender) in [("s2", "telegram", "u1"), ("s1", "in-app", "u1"), ("s1", "telegram", "u2")] {
        assert!(!is_allowed(&conn, session, channel, sender).unwrap(), "{session} {channel} {sender}");
    }
    add(&conn, "s1", "in-app", "u1", None).unwrap();
    add(&conn, "s2", "telegram", "u1", None).unwrap();
    assert_eq!(list(&conn, "s1").unwrap().len(), 2);
    assert_eq!(list(&conn, "s2").unwrap().len(), 1);
}

#[test]
fn removing_a_sender_is_by_id_and_idempotent() {
    let conn = mem();
    let kept = add(&conn, "s1", "telegram", "keep", None).unwrap();
    let gone = add(&conn, "s1", "telegram", "gone", None).unwrap();
    remove(&conn, &gone.id).unwrap();
    remove(&conn, &gone.id).unwrap();
    remove(&conn, "ghost").unwrap();
    assert_eq!(list(&conn, "s1").unwrap(), vec![kept]);
    assert!(!is_allowed(&conn, "s1", "telegram", "gone").unwrap());
}

#[test]
fn the_list_orders_by_creation_time_then_insertion() {
    let conn = mem();
    for (sender, at) in [("b", "2026-02"), ("a", "2026-01"), ("c", "2026-01")] {
        add(&conn, "s1", "telegram", sender, None).unwrap();
        conn.execute("UPDATE companion_allowed_senders SET created_at = ? WHERE sender_id = ?", [at, sender]).unwrap();
    }
    let order: Vec<String> = list(&conn, "s1").unwrap().into_iter().map(|s| s.sender_id).collect();
    assert_eq!(order, ["a", "c", "b"]);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("senders-api").await;
    let added = store.sender_add("s1".into(), "telegram".into(), "u1".into(), Some("Ann".into())).await.unwrap();
    assert!(store.sender_allowed("s1".into(), "telegram".into(), "u1".into()).await.unwrap());
    assert_eq!(store.senders_list("s1".into()).await.unwrap(), vec![added.clone()]);
    store.sender_remove(added.id).await.unwrap();
    assert!(!store.sender_allowed("s1".into(), "telegram".into(), "u1".into()).await.unwrap());
}

/// Atomicity: N racing adds of one sender leave one row, and every racer is handed that row's id.
#[tokio::test]
async fn racing_adds_of_one_sender_leave_one_row_with_one_stable_id() {
    let (store, _home) = booted("senders-add").await;
    let added = race(N, |i| {
        let s = store.clone();
        async move { s.sender_add("s1".into(), "telegram".into(), "u1".into(), Some(format!("label {i}"))).await.unwrap() }
    })
    .await;
    let stored = store.senders_list("s1".into()).await.unwrap();
    assert_eq!(stored.len(), 1);
    assert!(added.iter().all(|a| a.id == stored[0].id), "every racer was handed the stored id");
}

/// Split: every racer reads no existing row and picks its own id, then every racer writes. The unique key still keeps one
/// row, but only the first racer's id is stored and the other racers hold ids that exist nowhere.
#[tokio::test]
async fn the_split_read_then_upsert_hands_most_racers_an_id_that_was_never_stored() {
    let (store, _home) = booted("senders-add-split").await;
    let gate = barrier(N);
    let handed = race(N, |_| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let known = s.call(|c| Ok(count(c, "SELECT COUNT(*) FROM companion_allowed_senders") > 0)).await.unwrap();
            let id = crate::migrate::new_id();
            gate.wait().await;
            let written = id.clone();
            s.call(move |c| {
                Ok(c.execute(
                    "INSERT INTO companion_allowed_senders (id, session_id, channel, sender_id, created_at) VALUES (?, 's1', 'telegram', 'u1', 't')
                     ON CONFLICT(session_id, channel, sender_id) DO UPDATE SET label = NULL",
                    [written],
                )?)
            })
            .await
            .unwrap();
            (known, id)
        }
    })
    .await;
    assert!(handed.iter().all(|(known, _)| !known), "every racer's read found nothing");
    let stored = store.senders_list("s1".into()).await.unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(handed.iter().filter(|(_, id)| *id == stored[0].id).count(), 1);
}
