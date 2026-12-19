use super::*;
use crate::commondir::tests::barrier;
use crate::events::recorded;
use crate::testing::{booted, count, insert_row, mem, race};

const N: usize = 12;

fn new(session: &str, channel: &str, chat: &str, scope: ChatScope) -> NewBinding {
    NewBinding { session_id: session.into(), channel: channel.into(), chat_id: chat.into(), scope }
}

fn written(outcome: BindingWrite) -> CompanionBinding {
    match outcome {
        BindingWrite::Written(binding) => binding,
        other => panic!("expected a written binding, got {other:?}"),
    }
}

fn config_for(conn: &Connection, session: &str) {
    insert_row(conn, "companion_config", &[("session_id", session)]);
}

fn seeded(conn: &Connection, session: &str) -> i64 {
    count(conn, &format!("SELECT bindings_seeded FROM companion_config WHERE session_id = '{session}'"))
}

fn flagged(conn: &Connection, session: &str, channel: &str) -> bool {
    for_session(conn, session).unwrap().into_iter().find(|b| b.channel == channel).is_some_and(|b| b.flagged_non_private)
}

fn seed_children(conn: &Connection, session: &str) {
    for channel in ["telegram", "in-app"] {
        let key = format!("{session}-{channel}");
        insert_row(conn, "companion_bindings", &[("session_id", session), ("channel", channel), ("chat_id", &key)]);
        insert_row(conn, "companion_allowed_senders", &[("id", &key), ("session_id", session), ("channel", channel), ("sender_id", "u")]);
        insert_row(conn, "companion_pairing_codes", &[("code_id", &key), ("session_id", session), ("channel", channel)]);
    }
    let grant = format!("grant-{session}");
    insert_row(conn, "companion_capability_grants", &[("id", &grant), ("session_id", session), ("capability", "c")]);
}

fn rows(conn: &Connection, session: &str) -> [i64; 4] {
    ["companion_bindings", "companion_allowed_senders", "companion_pairing_codes", "companion_capability_grants"]
        .map(|table| count(conn, &format!("SELECT COUNT(*) FROM {table} WHERE session_id = '{session}'")))
}

#[test]
fn a_rebind_updates_in_place_keeps_the_creation_time_and_a_second_channel_coexists() {
    let conn = mem();
    let first = written(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).unwrap());
    assert_eq!((first.scope.clone(), first.flagged_non_private), (ChatScope::Dm, false));
    conn.execute("UPDATE companion_bindings SET created_at = 'old' WHERE session_id = 's1'", []).unwrap();
    let second = written(upsert(&conn, &new("s1", "telegram", "43", ChatScope::Group)).unwrap());
    assert_eq!((second.created_at.as_str(), second.chat_id.as_str(), second.scope.clone()), ("old", "43", ChatScope::Group));
    written(upsert(&conn, &new("s1", "in-app", "s1", ChatScope::Dm)).unwrap());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings"), 2);
    let stored = for_session(&conn, "s1").unwrap();
    assert_eq!(stored.iter().map(|b| b.channel.as_str()).collect::<Vec<_>>(), ["in-app", "telegram"]);
    assert_eq!(stored[1], second);
}

#[test]
fn the_global_list_orders_by_creation_time_then_insertion() {
    let conn = mem();
    for (session, chat, at) in [("s1", "1", "2026-02"), ("s2", "2", "2026-01"), ("s3", "3", "2026-01")] {
        insert_row(&conn, "companion_bindings", &[("session_id", session), ("channel", "telegram"), ("chat_id", chat), ("created_at", at)]);
    }
    let order: Vec<String> = list(&conn).unwrap().into_iter().map(|b| b.session_id).collect();
    assert_eq!(order, ["s2", "s3", "s1"]);
}

#[test]
fn a_dm_scope_telegram_chat_id_that_is_not_numeric_is_refused_and_nothing_is_written() {
    let conn = mem();
    config_for(&conn, "s1");
    let refused = upsert(&conn, &new("s1", "telegram", "@somechannel", ChatScope::Dm)).unwrap();
    assert_eq!(refused, BindingWrite::InvalidTelegramChatId(invalid_telegram_chat_id_message("telegram", "@somechannel")));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings"), 0);
    assert_eq!(seeded(&conn, "s1"), 0);
}

#[test]
fn the_numeric_refusal_never_widens_past_dm_scope_or_past_telegram_and_a_blank_id_is_numeric() {
    let conn = mem();
    written(upsert(&conn, &new("s1", "telegram", "@somechannel", ChatScope::Group)).unwrap());
    written(upsert(&conn, &new("s2", "in-app", "anything at all", ChatScope::Dm)).unwrap());
    written(upsert(&conn, &new("s3", "telegram", "", ChatScope::Dm)).unwrap());
    written(upsert(&conn, &new("s4", "telegram", "0x10", ChatScope::Dm)).unwrap());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings"), 4);
}

#[test]
fn a_new_dm_binding_on_a_negative_telegram_id_is_flagged_by_shape_and_nothing_else_is() {
    let conn = mem();
    assert!(written(upsert(&conn, &new("s1", "telegram", "-1001", ChatScope::Dm)).unwrap()).flagged_non_private);
    assert!(!written(upsert(&conn, &new("s2", "telegram", "-1002", ChatScope::Group)).unwrap()).flagged_non_private);
    assert!(!written(upsert(&conn, &new("s3", "telegram", "42", ChatScope::Dm)).unwrap()).flagged_non_private);
    assert!(!written(upsert(&conn, &new("s4", "in-app", "-5", ChatScope::Dm)).unwrap()).flagged_non_private);
}

#[test]
fn a_same_route_rebind_keeps_a_runtime_flag_and_a_change_of_chat_or_scope_recomputes_it() {
    let conn = mem();
    written(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).unwrap());
    flag_non_private(&conn, "s1", "telegram").unwrap();
    assert!(flagged(&conn, "s1", "telegram"));
    assert!(written(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).unwrap()).flagged_non_private, "a bare resubmission");
    assert!(flagged(&conn, "s1", "telegram"));
    assert!(!written(upsert(&conn, &new("s1", "telegram", "43", ChatScope::Dm)).unwrap()).flagged_non_private, "a new chat id");
    flag_non_private(&conn, "s1", "telegram").unwrap();
    assert!(!written(upsert(&conn, &new("s1", "telegram", "43", ChatScope::Group)).unwrap()).flagged_non_private, "a new scope");
    assert!(!flagged(&conn, "s1", "telegram"));
}

#[test]
fn flagging_is_idempotent_and_a_no_op_for_a_binding_that_is_gone() {
    let conn = mem();
    flag_non_private(&conn, "ghost", "telegram").unwrap();
    written(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).unwrap());
    flag_non_private(&conn, "s1", "telegram").unwrap();
    flag_non_private(&conn, "s1", "telegram").unwrap();
    assert!(flagged(&conn, "s1", "telegram"));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings"), 1);
}

#[test]
fn bindings_seeded_is_set_only_by_a_successful_write_and_only_while_unset() {
    let conn = mem();
    config_for(&conn, "s1");
    config_for(&conn, "s2");
    written(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).unwrap());
    assert_eq!((seeded(&conn, "s1"), seeded(&conn, "s2")), (1, 0));
    assert_eq!(upsert(&conn, &new("s2", "telegram", "42", ChatScope::Dm)).unwrap(), BindingWrite::RouteTaken);
    assert_eq!(seeded(&conn, "s2"), 0, "a refused write marks nothing");
    conn.execute("UPDATE companion_config SET updated_at = 'old' WHERE session_id = 's1'", []).unwrap();
    written(upsert(&conn, &new("s1", "telegram", "43", ChatScope::Dm)).unwrap());
    let stamp: String = conn.query_row("SELECT updated_at FROM companion_config WHERE session_id = 's1'", [], |r| r.get(0)).unwrap();
    assert_eq!(stamp, "old", "an already-seeded config is not rewritten");
    written(upsert(&conn, &new("s3", "telegram", "7", ChatScope::Dm)).unwrap());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_config WHERE session_id = 's3'"), 0, "no config row is invented");
}

#[test]
fn only_a_taken_route_is_an_answer_any_other_constraint_failure_is_an_error() {
    let conn = mem();
    conn.execute_batch("CREATE TRIGGER no_binding BEFORE INSERT ON companion_bindings BEGIN SELECT RAISE(ABORT, 'boom'); END").unwrap();
    assert!(upsert(&conn, &new("s1", "telegram", "42", ChatScope::Dm)).is_err());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings"), 0);
}

#[test]
fn an_unbound_route_refusal_is_recorded_as_an_event_under_the_session() {
    let conn = mem();
    unbound_route_refused(&conn, "s1", "telegram", "7").unwrap();
    assert_eq!(recorded(&conn), [("s1".to_owned(), json!({"channel": "telegram", "chatId": "7"}))]);
}

#[test]
fn unbinding_one_channel_clears_that_channels_bindings_senders_and_codes_only() {
    let conn = mem();
    seed_children(&conn, "s1");
    seed_children(&conn, "s2");
    delete(&conn, "s1", Some("telegram")).unwrap();
    assert_eq!(rows(&conn, "s1"), [1, 1, 1, 1], "the in-app rows and the grants stay");
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_bindings WHERE session_id = 's1' AND channel = 'telegram'"), 0);
    assert_eq!(rows(&conn, "s2"), [2, 2, 2, 1]);
    delete(&conn, "s1", Some("telegram")).unwrap();
    assert_eq!(rows(&conn, "s1"), [1, 1, 1, 1]);
}

#[test]
fn a_full_unbind_clears_every_channel_and_the_capability_grants_and_touches_no_other_session() {
    let conn = mem();
    seed_children(&conn, "s1");
    seed_children(&conn, "s2");
    delete(&conn, "s1", None).unwrap();
    assert_eq!(rows(&conn, "s1"), [0, 0, 0, 0]);
    assert_eq!(rows(&conn, "s2"), [2, 2, 2, 1]);
    delete(&conn, "s1", None).unwrap();
}

#[test]
fn a_home_channel_round_trips_per_session_and_a_corrupt_one_reads_as_none() {
    let conn = mem();
    assert_eq!(home_get(&conn, "s1").unwrap(), None);
    let home = CompanionRoute { channel: "telegram".into(), chat_id: "42".into() };
    home_set(&conn, "s1", &home).unwrap();
    home_set(&conn, "s2", &CompanionRoute { channel: "in-app".into(), chat_id: "s2".into() }).unwrap();
    assert_eq!(home_get(&conn, "s1").unwrap(), Some(home));
    assert_eq!(meta::get(&conn, "companion_home:s1").unwrap().as_deref(), Some(r#"{"channel":"telegram","chatId":"42"}"#));
    for bad in ["", "{", "[]", r#"{"channel":"telegram"}"#, r#"{"channel":1,"chatId":"2"}"#] {
        meta::set(&conn, "companion_home:bad", bad).unwrap();
        assert_eq!(home_get(&conn, "bad").unwrap(), None, "{bad:?}");
    }
    home_clear(&conn, "s1").unwrap();
    home_clear(&conn, "s1").unwrap();
    assert_eq!(home_get(&conn, "s1").unwrap(), None);
    assert!(home_get(&conn, "s2").unwrap().is_some());
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("bindings-api").await;
    let bound = written(store.binding_upsert(new("s1", "telegram", "42", ChatScope::Dm)).await.unwrap());
    assert_eq!(store.binding_list().await.unwrap(), vec![bound.clone()]);
    assert_eq!(store.bindings_for_session("s1".into()).await.unwrap(), vec![bound]);
    store.binding_flag_non_private("s1".into(), "telegram".into()).await.unwrap();
    store.binding_unbound_route_refused("s1".into(), "telegram".into(), "9".into()).await.unwrap();
    let home = CompanionRoute { channel: "telegram".into(), chat_id: "42".into() };
    store.home_set("s1".into(), home.clone()).await.unwrap();
    assert_eq!(store.home_get("s1".into()).await.unwrap(), Some(home));
    store.home_clear("s1".into()).await.unwrap();
    store.binding_delete("s1".into(), Some("telegram".into())).await.unwrap();
    assert!(store.binding_list().await.unwrap().is_empty());
}

/// Atomicity: sessions racing for one route leave one owner, the loser is told the route is taken, and only the owner's
/// config is marked seeded.
#[tokio::test]
async fn racing_binds_of_one_route_from_two_sessions_have_one_owner_and_no_half_written_mark() {
    let (store, _home) = booted("bindings-route").await;
    store
        .call(|c| {
            config_for(c, "a");
            config_for(c, "b");
            Ok(())
        })
        .await
        .unwrap();
    let outcomes = race(N, |i| {
        let s = store.clone();
        let session = if i % 2 == 0 { "a" } else { "b" };
        async move { (session, s.binding_upsert(new(session, "telegram", "42", ChatScope::Dm)).await.unwrap()) }
    })
    .await;
    let bound = store.binding_list().await.unwrap();
    assert_eq!(bound.len(), 1);
    let owner = bound[0].session_id.clone();
    for (session, outcome) in &outcomes {
        if *session == owner {
            assert!(matches!(outcome, BindingWrite::Written(_)), "{session}");
        } else {
            assert_eq!(*outcome, BindingWrite::RouteTaken, "{session}");
        }
    }
    let (a, b) = store.call(|c| Ok((seeded(c, "a"), seeded(c, "b")))).await.unwrap();
    assert_eq!(if owner == "a" { (a, b) } else { (b, a) }, (1, 0));
}

/// Split: the route insert and the seeded mark are two calls, the mark unconditional, so the session that lost the route is
/// marked seeded without a binding.
#[tokio::test]
async fn the_split_insert_then_mark_leaves_the_session_that_lost_the_route_marked_seeded() {
    let (store, _home) = booted("bindings-route-split").await;
    store
        .call(|c| {
            config_for(c, "a");
            config_for(c, "b");
            Ok(())
        })
        .await
        .unwrap();
    let gate = barrier(N);
    race(N, |i| {
        let (s, gate) = (store.clone(), gate.clone());
        let session = if i % 2 == 0 { "a" } else { "b" };
        async move {
            s.call(move |c| {
                Ok(c.execute(
                    "INSERT OR IGNORE INTO companion_bindings (session_id, channel, chat_id) VALUES (?, 'telegram', '42')",
                    [session],
                )?)
            })
            .await
            .unwrap();
            gate.wait().await;
            s.call(move |c| Ok(c.execute("UPDATE companion_config SET bindings_seeded = 1 WHERE session_id = ?", [session])?))
                .await
                .unwrap();
        }
    })
    .await;
    assert_eq!(store.binding_list().await.unwrap().len(), 1);
    let (a, b) = store.call(|c| Ok((seeded(c, "a"), seeded(c, "b")))).await.unwrap();
    assert_eq!((a, b), (1, 1), "both are marked although only one holds the route");
}
