use super::*;
use crate::testing::{booted, count, insert_project, mem, released_together};

const AT: &str = "2026-02-01T00:00:00.000Z";

fn deliver(conn: &Connection, id: &str, env_var: &str, delivered_at: &str) {
    if count(conn, "SELECT count(*) FROM projects WHERE id = 'p'") == 0 {
        insert_project(conn, "p");
    }
    conn.execute(
        "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, delivered_at) VALUES (?, 'p', ?, 'v1:LEAK:LEAK:LEAK', ?)",
        [id, env_var, delivered_at],
    )
    .unwrap();
}

fn flags(rows: &[DeliveredCredentialSummary]) -> Vec<(&str, bool, Option<&str>)> {
    rows.iter().map(|r| (r.id.as_str(), r.wins_among_live, r.shadowed_by.as_deref())).collect()
}

#[test]
fn a_rotated_key_shows_its_newest_live_row_as_effective_and_the_older_one_as_shadowed() {
    let conn = mem();
    deliver(&conn, "old", "K", "2026-01-01T00:00:00.000Z");
    deliver(&conn, "new", "K", "2026-01-02T00:00:00.000Z");
    deliver(&conn, "other", "OTHER", "2026-01-03T00:00:00.000Z");
    let rows = list(&conn, "p").unwrap();
    assert_eq!(flags(&rows), [("other", true, None), ("new", true, None), ("old", false, Some("new"))]);
    assert_eq!(get(&conn, "old").unwrap().unwrap().shadowed_by.as_deref(), Some("new"));
    assert!(get(&conn, "new").unwrap().unwrap().wins_among_live);
    assert_eq!(get(&conn, "nope").unwrap(), None);
}

#[test]
fn an_identical_timestamp_is_broken_by_id_the_way_the_spawn_read_orders_it() {
    let conn = mem();
    deliver(&conn, "a", "K", AT);
    deliver(&conn, "b", "K", AT);
    assert_eq!(flags(&list(&conn, "p").unwrap()), [("b", true, None), ("a", false, Some("b"))]);
    let spawn = crate::credential_sources::sources(&conn, "p").unwrap();
    assert_eq!(spawn.last().map(|s| s.id.as_str()), Some("b"), "the list and the spawn read name the same winner");
}

#[test]
fn a_revoked_row_is_never_effective_and_never_shadowed() {
    let conn = mem();
    deliver(&conn, "old", "K", "2026-01-01T00:00:00.000Z");
    deliver(&conn, "new", "K", "2026-01-02T00:00:00.000Z");
    conn.execute("UPDATE delivered_credentials SET revoked_at = 'r', revoked_by = 'human' WHERE id = 'new'", []).unwrap();
    assert_eq!(flags(&list(&conn, "p").unwrap()), [("new", false, None), ("old", true, None)]);
}

#[test]
fn the_summary_carries_nothing_of_the_secret() {
    let conn = mem();
    deliver(&conn, "a", "K", AT);
    assert!(!format!("{:?}", list(&conn, "p").unwrap()).contains("LEAK"));
}

#[test]
fn a_revoke_takes_every_live_row_of_the_env_var_and_keeps_every_row() {
    let conn = mem();
    deliver(&conn, "old", "K", "2026-01-01T00:00:00.000Z");
    deliver(&conn, "new", "K", "2026-01-02T00:00:00.000Z");
    deliver(&conn, "other", "OTHER", "2026-01-03T00:00:00.000Z");
    conn.execute(
        "UPDATE delivered_credentials SET revoked_at = 'earlier', revoked_by = 'human', revoked_reason = 'first' WHERE id = 'old'",
        [],
    )
    .unwrap();
    deliver(&conn, "mid", "K", "2026-01-01T12:00:00.000Z");
    let Revoked::Done(done) = revoke(&conn, "new", Some("rotated")).unwrap() else { panic!("a live row must revoke") };
    assert_eq!(done.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["new", "mid"]);
    let stamp = done[0].revoked_at.clone().unwrap();
    assert!(stamp.ends_with('Z') && stamp.len() == 24, "the store stamps the time itself, in the one ISO format: {stamp}");
    assert!(done.iter().all(|r| r.revoked_at.as_deref() == Some(stamp.as_str())
        && r.revoked_reason.as_deref() == Some("rotated")
        && r.revoked_by.as_deref() == Some("human")));
    let old = get(&conn, "old").unwrap().unwrap();
    assert_eq!(
        (old.revoked_at.as_deref(), old.revoked_reason.as_deref()),
        (Some("earlier"), Some("first")),
        "an earlier revoke keeps its own stamp"
    );
    assert!(get(&conn, "other").unwrap().unwrap().revoked_at.is_none());
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 4, "nothing is deleted");
}

#[test]
fn revoking_a_revoked_or_unknown_row_writes_nothing() {
    let conn = mem();
    deliver(&conn, "a", "K", AT);
    assert!(matches!(revoke(&conn, "a", None).unwrap(), Revoked::Done(_)));
    let first = get(&conn, "a").unwrap().unwrap().revoked_at;
    assert_eq!(revoke(&conn, "a", Some("again")).unwrap(), Revoked::AlreadyRevoked);
    let after = get(&conn, "a").unwrap().unwrap();
    assert_eq!((after.revoked_at, after.revoked_reason), (first, None));
    assert_eq!(revoke(&conn, "nope", None).unwrap(), Revoked::Missing);
}

async fn seeded(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            deliver(c, "a", "K", AT);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_revokes_of_one_row_have_exactly_one_winner() {
    let (store, _home) = seeded("revoke-race").await;
    let outcomes = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.delivered_credential_revoke("a".into(), None).await.unwrap()
        }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Revoked::Done(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Revoked::AlreadyRevoked).count(), 7);
}

/// The control: a revoke that reads the row and then stamps it unguarded is accepted by every racer, and the last stamp overwrites the first.
#[tokio::test]
async fn the_revoke_split_into_check_then_write_is_accepted_by_every_racer() {
    let (store, _home) = seeded("revoke-split").await;
    let accepted = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let live = store.delivered_credential_get("a".into()).await.unwrap().is_some_and(|r| r.revoked_at.is_none());
            gate.wait().await;
            live && store
                .call(move |c| Ok(c.execute("UPDATE delivered_credentials SET revoked_at = ? WHERE id = 'a'", [format!("t{i}")])? == 1))
                .await
                .unwrap()
        }
    })
    .await;
    assert_eq!(accepted.iter().filter(|a| **a).count(), 8);
}
