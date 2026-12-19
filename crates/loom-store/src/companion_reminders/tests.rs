use loom_contract::companion::CompanionRoute;

use super::*;
use crate::testing::{booted, count, mem, seed_session};

fn reminder_of(id: &str, session: &str, at: &str, route: Option<CompanionRoute>) -> CompanionReminder {
    CompanionReminder {
        id: id.into(),
        session_id: session.into(),
        cron: "0 9 * * *".into(),
        prompt: format!("prompt {id}"),
        label: None,
        route,
        enabled: true,
        created_at: at.into(),
    }
}

fn route(chat_id: &str) -> CompanionRoute {
    CompanionRoute { channel: "telegram".into(), chat_id: chat_id.into() }
}

fn fixture() -> Connection {
    let conn = mem();
    seed_session(&conn, "s1", &[]);
    seed_session(&conn, "s2", &[]);
    conn
}

fn ids(rows: Vec<CompanionReminder>) -> Vec<String> {
    rows.into_iter().map(|r| r.id).collect()
}

#[test]
fn a_reminder_round_trips_with_its_label_and_route() {
    let conn = fixture();
    let full = CompanionReminder { label: Some("Standup".into()), ..reminder_of("r1", "s1", "2026-01-01", Some(route("42"))) };
    insert(&conn, &full).unwrap();
    insert(&conn, &reminder_of("r2", "s1", "2026-01-02", None)).unwrap();
    assert_eq!(get(&conn, "r1").unwrap(), Some(full));
    let bare = get(&conn, "r2").unwrap().unwrap();
    assert_eq!((bare.label, bare.route), (None, None));
    assert_eq!(get(&conn, "ghost").unwrap(), None);
    let stored: String = conn.query_row("SELECT route FROM companion_reminders WHERE id = 'r1'", [], |r| r.get(0)).unwrap();
    assert_eq!(stored, r#"{"channel":"telegram","chatId":"42"}"#);
}

#[test]
fn a_malformed_stored_route_reads_as_no_route() {
    let conn = fixture();
    insert(&conn, &reminder_of("r1", "s1", "2026-01-01", Some(route("42")))).unwrap();
    for bad in ["not json", "[]", r#"{"channel":"telegram"}"#, ""] {
        conn.execute("UPDATE companion_reminders SET route = ?", [bad]).unwrap();
        assert_eq!(get(&conn, "r1").unwrap().unwrap().route, None, "{bad:?}");
    }
}

#[test]
fn a_session_lists_its_reminders_in_creation_order_whatever_their_enabled_state() {
    let conn = fixture();
    insert(&conn, &reminder_of("late", "s1", "2026-02-01", None)).unwrap();
    insert(&conn, &reminder_of("early", "s1", "2026-01-01", None)).unwrap();
    insert(&conn, &reminder_of("tie", "s1", "2026-01-01", None)).unwrap();
    insert(&conn, &reminder_of("other", "s2", "2026-01-01", None)).unwrap();
    set_enabled(&conn, "early", false).unwrap();
    assert_eq!(ids(list_for_session(&conn, "s1").unwrap()), ["early", "tie", "late"]);
    assert_eq!(ids(list_for_session(&conn, "s2").unwrap()), ["other"]);
}

#[test]
fn the_enabled_list_is_scoped_to_one_session_when_given_and_spans_all_when_not() {
    let conn = fixture();
    insert(&conn, &reminder_of("a", "s1", "2026-01-01", None)).unwrap();
    insert(&conn, &reminder_of("b", "s2", "2026-01-02", None)).unwrap();
    insert(&conn, &reminder_of("c", "s1", "2026-01-03", None)).unwrap();
    set_enabled(&conn, "c", false).unwrap();
    assert_eq!(ids(list_enabled(&conn, Some("s1")).unwrap()), ["a"]);
    assert_eq!(ids(list_enabled(&conn, Some("s2")).unwrap()), ["b"]);
    assert_eq!(ids(list_enabled(&conn, None).unwrap()), ["a", "b"]);
    set_enabled(&conn, "c", true).unwrap();
    assert_eq!(ids(list_enabled(&conn, Some("s1")).unwrap()), ["a", "c"]);
}

#[test]
fn enabling_and_deleting_touch_only_the_named_reminder_and_an_unknown_id_is_a_no_op() {
    let conn = fixture();
    insert(&conn, &reminder_of("a", "s1", "2026-01-01", None)).unwrap();
    insert(&conn, &reminder_of("b", "s1", "2026-01-02", None)).unwrap();
    set_enabled(&conn, "a", false).unwrap();
    set_enabled(&conn, "ghost", false).unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_reminders WHERE enabled = 1"), 1);
    delete(&conn, "a").unwrap();
    delete(&conn, "a").unwrap();
    assert_eq!(ids(list_for_session(&conn, "s1").unwrap()), ["b"]);
}

#[test]
fn clearing_a_route_clears_only_that_reminders_route() {
    let conn = fixture();
    insert(&conn, &reminder_of("a", "s1", "2026-01-01", Some(route("1")))).unwrap();
    insert(&conn, &reminder_of("b", "s1", "2026-01-02", Some(route("2")))).unwrap();
    clear_route(&conn, "a").unwrap();
    clear_route(&conn, "ghost").unwrap();
    assert_eq!(get(&conn, "a").unwrap().unwrap().route, None);
    assert_eq!(get(&conn, "b").unwrap().unwrap().route, Some(route("2")));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_reminders WHERE route IS NULL"), 1);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("reminders-api").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            Ok(())
        })
        .await
        .unwrap();
    let r = reminder_of("r1", "s1", "2026-01-01", Some(route("9")));
    store.reminder_insert(r.clone()).await.unwrap();
    assert_eq!(store.reminder_get("r1".into()).await.unwrap(), Some(r.clone()));
    assert_eq!(store.reminders_for_session("s1".into()).await.unwrap(), vec![r.clone()]);
    assert_eq!(store.reminders_enabled(Some("s1".into())).await.unwrap(), vec![r]);
    store.reminder_set_enabled("r1".into(), false).await.unwrap();
    assert!(store.reminders_enabled(None).await.unwrap().is_empty());
    store.reminder_clear_route("r1".into()).await.unwrap();
    assert_eq!(store.reminder_get("r1".into()).await.unwrap().and_then(|r| r.route), None);
    store.reminder_delete("r1".into()).await.unwrap();
    assert_eq!(store.reminder_get("r1".into()).await.unwrap(), None);
}
