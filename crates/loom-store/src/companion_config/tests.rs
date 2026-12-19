use super::*;
use crate::companion_bindings::{self, NewBinding};
use crate::testing::{booted, count, insert_row, mem, seed_session};
use loom_contract::companion::CompanionRoute;

fn new_config(session: &str) -> NewCompanionConfig {
    NewCompanionConfig {
        session_id: session.into(),
        bot_token_blob: Secret::from("v1:cipher"),
        channel: "telegram".into(),
        allowed_chat_id: "42".into(),
        chat_scope: ChatScope::Dm,
        heartbeat_interval_minutes: 15,
        heartbeat_prompt: Some("ping".into()),
        enabled: true,
        provisioned: None,
        name: None,
    }
}

fn bind(conn: &Connection, session: &str, chat: &str) {
    let new = NewBinding { session_id: session.into(), channel: "telegram".into(), chat_id: chat.into(), scope: ChatScope::Dm };
    companion_bindings::upsert(conn, &new).unwrap();
}

fn stored(conn: &Connection, session: &str) -> CompanionConfigRow {
    get(conn, session).unwrap().unwrap()
}

#[test]
fn a_first_insert_defaults_the_optional_fields_and_the_returned_row_is_what_is_stored() {
    let conn = mem();
    let row = upsert(&conn, &new_config("s1")).unwrap();
    assert_eq!((row.provisioned, row.name.as_str(), row.bindings_seeded, row.auto_recycle_on_exhaustion), (false, "", false, false));
    assert_eq!((row.last_chat_reply_turn_seq, row.zero_reply_alert_turn_seq), (None, None));
    assert_eq!(row.created_at, row.updated_at);
    assert_eq!(stored(&conn, "s1"), row);
    assert_eq!(get(&conn, "ghost").unwrap(), None);
    assert_eq!(row.bot_token_blob.as_str(), "v1:cipher");
}

#[test]
fn a_first_insert_derives_bindings_seeded_from_an_existing_binding_and_an_update_keeps_what_is_stored() {
    let conn = mem();
    bind(&conn, "s1", "42");
    assert!(upsert(&conn, &new_config("s1")).unwrap().bindings_seeded, "a binding written before the config row");
    conn.execute("DELETE FROM companion_bindings", []).unwrap();
    assert!(upsert(&conn, &new_config("s1")).unwrap().bindings_seeded, "the stored mark outlives the binding");

    conn.execute("UPDATE companion_config SET bindings_seeded = 0", []).unwrap();
    bind(&conn, "s1", "43");
    conn.execute("UPDATE companion_config SET bindings_seeded = 0", []).unwrap();
    assert!(!upsert(&conn, &new_config("s1")).unwrap().bindings_seeded, "an update never re-derives it");

    assert!(!upsert(&conn, &new_config("s2")).unwrap().bindings_seeded, "no binding, no mark");
}

#[test]
fn provisioned_and_name_are_kept_when_omitted_and_replaced_when_given() {
    let conn = mem();
    let first = NewCompanionConfig { provisioned: Some(true), name: Some("Ann".into()), ..new_config("s1") };
    let row = upsert(&conn, &first).unwrap();
    assert_eq!((row.provisioned, row.name.as_str()), (true, "Ann"));
    let omitted = upsert(&conn, &NewCompanionConfig { heartbeat_interval_minutes: 30, ..new_config("s1") }).unwrap();
    assert_eq!((omitted.provisioned, omitted.name.as_str(), omitted.heartbeat_interval_minutes), (true, "Ann", 30));
    let cleared = upsert(&conn, &NewCompanionConfig { provisioned: Some(false), name: Some(String::new()), ..new_config("s1") }).unwrap();
    assert_eq!((cleared.provisioned, cleared.name.as_str()), (false, ""));
    assert_eq!(stored(&conn, "s1"), cleared);
}

#[test]
fn an_update_keeps_the_creation_time_the_counters_and_the_auto_recycle_opt_in_and_rewrites_the_rest() {
    let conn = mem();
    upsert(&conn, &new_config("s1")).unwrap();
    conn.execute(
        "UPDATE companion_config SET created_at = 'old', updated_at = 'old', last_chat_reply_turn_seq = 5, zero_reply_alert_turn_seq = 7,
            auto_recycle_on_exhaustion = 1",
        [],
    )
    .unwrap();
    let changed = NewCompanionConfig {
        bot_token_blob: Secret::from("v1:other"),
        allowed_chat_id: "43".into(),
        chat_scope: ChatScope::Group,
        heartbeat_prompt: None,
        enabled: false,
        ..new_config("s1")
    };
    let row = upsert(&conn, &changed).unwrap();
    assert_eq!(row.created_at, "old");
    assert_ne!(row.updated_at, "old");
    assert_eq!((row.last_chat_reply_turn_seq, row.zero_reply_alert_turn_seq, row.auto_recycle_on_exhaustion), (Some(5), Some(7), true));
    assert_eq!(stored(&conn, "s1"), row);
    assert_eq!((row.bot_token_blob.as_str(), row.allowed_chat_id.as_str(), row.chat_scope.clone()), ("v1:other", "43", ChatScope::Group));
    assert_eq!((row.heartbeat_prompt, row.enabled), (None, false));
}

#[test]
fn the_list_orders_by_creation_time_then_insertion() {
    let conn = mem();
    for (session, at) in [("s1", "2026-02"), ("s2", "2026-01"), ("s3", "2026-01")] {
        upsert(&conn, &new_config(session)).unwrap();
        conn.execute("UPDATE companion_config SET created_at = ? WHERE session_id = ?", [at, session]).unwrap();
    }
    let order: Vec<String> = list(&conn).unwrap().into_iter().map(|c| c.session_id).collect();
    assert_eq!(order, ["s2", "s3", "s1"]);
}

#[test]
fn the_auto_recycle_opt_in_is_set_only_on_an_existing_config() {
    let conn = mem();
    assert!(!set_auto_recycle(&conn, "ghost", true).unwrap());
    upsert(&conn, &new_config("s1")).unwrap();
    conn.execute("UPDATE companion_config SET updated_at = 'old'", []).unwrap();
    assert!(set_auto_recycle(&conn, "s1", true).unwrap());
    let on = stored(&conn, "s1");
    assert!(on.auto_recycle_on_exhaustion);
    assert_ne!(on.updated_at, "old");
    assert!(set_auto_recycle(&conn, "s1", false).unwrap());
    assert!(!stored(&conn, "s1").auto_recycle_on_exhaustion);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_config"), 1);
}

fn seed_dependents(conn: &Connection, session: &str) {
    seed_session(conn, session, &[]);
    upsert(conn, &new_config(session)).unwrap();
    let key = format!("{session}-key");
    insert_row(conn, "companion_bindings", &[("session_id", session), ("channel", "telegram"), ("chat_id", &key)]);
    insert_row(conn, "companion_allowed_senders", &[("id", &key), ("session_id", session), ("channel", "telegram"), ("sender_id", "u")]);
    insert_row(conn, "companion_pairing_codes", &[("code_id", &key), ("session_id", session), ("channel", "telegram")]);
    insert_row(conn, "companion_capability_grants", &[("id", &key), ("session_id", session), ("capability", "c")]);
    insert_row(conn, "companion_reminders", &[("id", &key), ("session_id", session)]);
    companion_bindings::home_set(conn, session, &CompanionRoute { channel: "telegram".into(), chat_id: "1".into() }).unwrap();
}

fn dependents(conn: &Connection, session: &str) -> [i64; 6] {
    [
        "companion_config",
        "companion_bindings",
        "companion_allowed_senders",
        "companion_pairing_codes",
        "companion_capability_grants",
        "companion_reminders",
    ]
    .map(|table| count(conn, &format!("SELECT COUNT(*) FROM {table} WHERE session_id = '{session}'")))
}

#[test]
fn deleting_a_config_cascades_to_routing_authorization_and_home_but_keeps_attempts_and_reminders() {
    let conn = mem();
    seed_dependents(&conn, "s1");
    seed_dependents(&conn, "s2");
    conn.execute(
        "INSERT INTO companion_pairing_attempts (channel, sender_id, attempts, window_start, locked_until) VALUES ('telegram', 'u', 3, 0, 99)",
        [],
    )
    .unwrap();
    delete(&conn, "s1").unwrap();
    assert_eq!(dependents(&conn, "s1"), [0, 0, 0, 0, 0, 1], "only the reminder survives");
    assert_eq!(companion_bindings::home_get(&conn, "s1").unwrap(), None);
    assert_eq!(count(&conn, "SELECT attempts FROM companion_pairing_attempts"), 3);
    assert_eq!(dependents(&conn, "s2"), [1, 1, 1, 1, 1, 1]);
    assert!(companion_bindings::home_get(&conn, "s2").unwrap().is_some());
    delete(&conn, "s1").unwrap();
    delete(&conn, "ghost").unwrap();
}

#[test]
fn a_reply_resets_the_baseline_and_clears_the_alert_and_an_alert_marks_the_current_streak() {
    let conn = mem();
    upsert(&conn, &new_config("s1")).unwrap();
    zero_reply_alert_mark(&conn, "s1", 9).unwrap();
    assert_eq!((stored(&conn, "s1").last_chat_reply_turn_seq, stored(&conn, "s1").zero_reply_alert_turn_seq), (None, Some(9)));
    conn.execute("UPDATE companion_config SET updated_at = 'old'", []).unwrap();
    chat_reply_record(&conn, "s1", 12).unwrap();
    let row = stored(&conn, "s1");
    assert_eq!((row.last_chat_reply_turn_seq, row.zero_reply_alert_turn_seq), (Some(12), None));
    assert_ne!(row.updated_at, "old");
    chat_reply_record(&conn, "ghost", 1).unwrap();
    zero_reply_alert_mark(&conn, "ghost", 1).unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_config"), 1);
}

#[test]
fn a_delivered_reply_records_the_sessions_current_turn_and_a_missing_session_records_nothing() {
    let conn = mem();
    seed_session(&conn, "s1", &[("turn_seq", "7")]);
    upsert(&conn, &new_config("s1")).unwrap();
    upsert(&conn, &new_config("ghost")).unwrap();
    zero_reply_alert_mark(&conn, "s1", 3).unwrap();
    chat_reply_delivered(&conn, "s1").unwrap();
    let row = stored(&conn, "s1");
    assert_eq!((row.last_chat_reply_turn_seq, row.zero_reply_alert_turn_seq), (Some(7), None));
    chat_reply_delivered(&conn, "ghost").unwrap();
    assert_eq!(stored(&conn, "ghost").last_chat_reply_turn_seq, None);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("config-api").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[("turn_seq", "4")]);
            Ok(())
        })
        .await
        .unwrap();
    let row = store.companion_config_upsert(new_config("s1")).await.unwrap();
    assert_eq!(store.companion_config_get("s1".into()).await.unwrap(), Some(row.clone()));
    assert_eq!(store.companion_config_list().await.unwrap(), vec![row]);
    assert!(store.companion_auto_recycle_set("s1".into(), true).await.unwrap());
    store.companion_zero_reply_alert_mark("s1".into(), 2).await.unwrap();
    store.companion_chat_reply_delivered("s1".into()).await.unwrap();
    store.companion_chat_reply_record("s1".into(), 6).await.unwrap();
    let after = store.companion_config_get("s1".into()).await.unwrap().unwrap();
    assert_eq!((after.last_chat_reply_turn_seq, after.zero_reply_alert_turn_seq, after.auto_recycle_on_exhaustion), (Some(6), None, true));
    store.companion_config_delete("s1".into()).await.unwrap();
    assert_eq!(store.companion_config_get("s1".into()).await.unwrap(), None);
}
