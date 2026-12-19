use std::cell::{Cell, RefCell};

use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, insert_row, mem, race};

const N: usize = 12;
const SECRET: &str = "right-secret";
const MINTED_AT: i64 = 1_000;
const TTL: i64 = 10_000;
const EXPIRES: i64 = MINTED_AT + TTL;
const NOW: i64 = 5_000;
const POLICY: LockoutPolicy = LockoutPolicy { max_attempts: 5, window_ms: 60_000, lockout_ms: 600_000 };

/// A constant-time compare of the hash a fixture minted for a secret, standing in for the keys crate's verifier.
fn verify(presented: &str, salt: &str, hash: &str) -> bool {
    let expected = format!("{salt}|{presented}");
    expected.len() == hash.len() && expected.bytes().zip(hash.bytes()).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

fn code(id: &str, session: &str, channel: &str, grant: GrantType) -> NewPairingCode {
    NewPairingCode {
        id: id.into(),
        salt: format!("salt-{id}").into(),
        hash: format!("salt-{id}|{SECRET}").into(),
        session_id: session.into(),
        channel: channel.into(),
        grant,
        ttl_ms: TTL,
    }
}

fn mint_code(conn: &Connection, id: &str, grant: GrantType) {
    mint_row(conn, &code(id, "s1", "telegram", grant), MINTED_AT).unwrap();
}

fn input(code_id: &str, expected: GrantType) -> RedeemInput {
    RedeemInput {
        code_id: code_id.into(),
        secret: SECRET.into(),
        channel: "telegram".into(),
        sender_id: "sender".into(),
        chat_id: "42".into(),
        expected,
        binding_session_id: Some("s1".into()),
        policy: POLICY,
    }
}

fn dm_input() -> RedeemInput {
    input("c1", GrantType::DmBind)
}

fn race_input() -> RedeemInput {
    RedeemInput { policy: LockoutPolicy { max_attempts: 1000, ..POLICY }, ..dm_input() }
}

fn fixture() -> Connection {
    let conn = mem();
    mint_code(&conn, "c1", GrantType::DmBind);
    conn
}

fn strikes(conn: &Connection) -> i64 {
    count(conn, "SELECT COALESCE(SUM(attempts), 0) FROM companion_pairing_attempts")
}

fn consumed(conn: &Connection, id: &str) -> bool {
    get(conn, id).unwrap().unwrap().consumed_at.is_some()
}

fn bindings(conn: &Connection) -> i64 {
    count(conn, "SELECT COUNT(*) FROM companion_bindings")
}

fn seed_strikes(conn: &Connection, attempts: i64, locked_until: Option<i64>) {
    conn.execute(
        "INSERT INTO companion_pairing_attempts (channel, sender_id, attempts, window_start, locked_until) VALUES ('telegram', 'sender', ?, 0, ?)",
        params![attempts, locked_until],
    )
    .unwrap();
}

#[test]
fn a_valid_dm_bind_binds_the_session_consumes_the_code_and_clears_the_strikes() {
    let conn = fixture();
    insert_row(&conn, "companion_config", &[("session_id", "s1")]);
    seed_strikes(&conn, 2, None);
    let Redeemed::Bound(bound) = redeem(&conn, &dm_input(), NOW, verify).unwrap() else { panic!("the code did not bind") };
    let shape = (bound.session_id.as_str(), bound.channel.as_str(), bound.chat_id.as_str(), bound.scope.clone(), bound.flagged_non_private);
    assert_eq!(shape, ("s1", "telegram", "42", ChatScope::Dm, false));
    assert_eq!(companion_bindings::list(&conn).unwrap(), vec![bound]);
    let stored = get(&conn, "c1").unwrap().unwrap();
    assert_eq!((stored.consumed_at, stored.consumed_by.as_deref()), (Some(NOW), Some("sender")));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_pairing_attempts"), 0);
    assert_eq!(count(&conn, "SELECT bindings_seeded FROM companion_config WHERE session_id = 's1'"), 1);
    assert_eq!(redeem(&conn, &dm_input(), NOW, verify).unwrap(), Redeemed::Rejected, "single use");
}

#[test]
fn a_dm_bind_on_a_negative_telegram_id_binds_flagged() {
    let conn = fixture();
    let group_chat = RedeemInput { chat_id: "-1001".into(), ..dm_input() };
    let Redeemed::Bound(bound) = redeem(&conn, &group_chat, NOW, verify).unwrap() else { panic!("the code did not bind") };
    assert!(bound.flagged_non_private);
}

#[test]
fn a_valid_group_sender_code_allowlists_the_sender_consumes_the_code_and_clears_the_strikes() {
    let conn = mem();
    mint_code(&conn, "g1", GrantType::GroupSender);
    seed_strikes(&conn, 2, None);
    let redeemed = redeem(&conn, &input("g1", GrantType::GroupSender), NOW, verify).unwrap();
    assert_eq!(redeemed, Redeemed::SenderAdded { session_id: "s1".into() });
    assert!(companion_senders::is_allowed(&conn, "s1", "telegram", "sender").unwrap());
    assert!(consumed(&conn, "g1"));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_pairing_attempts"), 0);
    assert_eq!(redeem(&conn, &input("g1", GrantType::GroupSender), NOW, verify).unwrap(), Redeemed::Rejected);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_allowed_senders"), 1);
}

#[test]
fn a_code_redeems_up_to_the_millisecond_before_its_expiry_and_not_at_it() {
    let conn = fixture();
    assert_eq!(redeem(&conn, &dm_input(), EXPIRES, verify).unwrap(), Redeemed::Rejected);
    assert!(matches!(redeem(&conn, &dm_input(), EXPIRES - 1, verify).unwrap(), Redeemed::Bound(_)));
}

#[test]
fn a_dm_bind_may_repeat_its_chat_and_add_another_channel_but_never_moves_a_bound_one() {
    let same_chat = fixture();
    companion_bindings::upsert(
        &same_chat,
        &NewBinding { session_id: "s1".into(), channel: "telegram".into(), chat_id: "42".into(), scope: ChatScope::Dm },
    )
    .unwrap();
    assert!(matches!(redeem(&same_chat, &dm_input(), NOW, verify).unwrap(), Redeemed::Bound(_)));
    assert_eq!(bindings(&same_chat), 1);

    let other_channel = fixture();
    companion_bindings::upsert(
        &other_channel,
        &NewBinding { session_id: "s1".into(), channel: "in-app".into(), chat_id: "s1".into(), scope: ChatScope::Dm },
    )
    .unwrap();
    assert!(matches!(redeem(&other_channel, &dm_input(), NOW, verify).unwrap(), Redeemed::Bound(_)));
    assert_eq!(bindings(&other_channel), 2);

    let moved = fixture();
    companion_bindings::upsert(
        &moved,
        &NewBinding { session_id: "s1".into(), channel: "telegram".into(), chat_id: "99".into(), scope: ChatScope::Dm },
    )
    .unwrap();
    assert_eq!(redeem(&moved, &dm_input(), NOW, verify).unwrap(), Redeemed::Rejected);
    assert_eq!(companion_bindings::for_session(&moved, "s1").unwrap()[0].chat_id, "99");
}

struct Case {
    name: &'static str,
    setup: fn(&Connection),
    tweak: fn(&mut RedeemInput),
    now: i64,
    bumps: bool,
}

fn keep_setup(_: &Connection) {}

fn keep_input(_: &mut RedeemInput) {}

fn bind(conn: &Connection, session: &str, chat: &str) {
    let new = NewBinding { session_id: session.into(), channel: "telegram".into(), chat_id: chat.into(), scope: ChatScope::Dm };
    companion_bindings::upsert(conn, &new).unwrap();
}

/// Every cause of a rejection answers the same value. The checks that fail on the code bump the strike counter; a locked-out
/// sender, a takeover and a grant that could not be written do not, and none of them consumes the code or writes a grant.
#[test]
fn every_rejected_cause_is_the_same_reply_and_only_the_failed_checks_count_a_strike() {
    let cases = [
        Case { name: "wrong secret", setup: keep_setup, tweak: |i| i.secret = "wrong".into(), now: NOW, bumps: true },
        Case { name: "expired", setup: keep_setup, tweak: keep_input, now: EXPIRES, bumps: true },
        Case {
            name: "consumed",
            setup: |c| {
                c.execute("UPDATE companion_pairing_codes SET consumed_at = 1", []).unwrap();
            },
            tweak: keep_input,
            now: NOW,
            bumps: true,
        },
        Case { name: "wrong channel", setup: keep_setup, tweak: |i| i.channel = "in-app".into(), now: NOW, bumps: true },
        Case { name: "wrong grant type", setup: keep_setup, tweak: |i| i.expected = GrantType::GroupSender, now: NOW, bumps: true },
        Case { name: "wrong session", setup: keep_setup, tweak: |i| i.binding_session_id = Some("other".into()), now: NOW, bumps: true },
        Case {
            name: "group-sender for another session",
            setup: |c| mint_code(c, "g1", GrantType::GroupSender),
            tweak: |i| {
                i.code_id = "g1".into();
                i.expected = GrantType::GroupSender;
                i.binding_session_id = Some("other".into());
            },
            now: NOW,
            bumps: true,
        },
        Case {
            name: "group-sender with no session",
            setup: |c| mint_code(c, "g1", GrantType::GroupSender),
            tweak: |i| {
                i.code_id = "g1".into();
                i.expected = GrantType::GroupSender;
                i.binding_session_id = None;
            },
            now: NOW,
            bumps: true,
        },
        Case { name: "unknown code", setup: keep_setup, tweak: |i| i.code_id = "ghost".into(), now: NOW, bumps: true },
        Case { name: "locked out", setup: |c| seed_strikes(c, 5, Some(NOW + 1000)), tweak: keep_input, now: NOW, bumps: false },
        Case { name: "takeover", setup: |c| bind(c, "s1", "99"), tweak: keep_input, now: NOW, bumps: false },
        Case { name: "route collision", setup: |c| bind(c, "s2", "42"), tweak: keep_input, now: NOW, bumps: false },
        Case { name: "non-numeric chat id", setup: keep_setup, tweak: |i| i.chat_id = "@chan".into(), now: NOW, bumps: false },
    ];
    for case in cases {
        let conn = fixture();
        (case.setup)(&conn);
        let mut presented = dm_input();
        (case.tweak)(&mut presented);
        let before =
            (strikes(&conn), bindings(&conn), count(&conn, "SELECT COUNT(*) FROM companion_pairing_codes WHERE consumed_at IS NOT NULL"));
        let reply = redeem(&conn, &presented, case.now, verify).unwrap();
        assert_eq!(reply, Redeemed::Rejected, "{}", case.name);
        let after = (
            strikes(&conn) - i64::from(case.bumps),
            bindings(&conn),
            count(&conn, "SELECT COUNT(*) FROM companion_pairing_codes WHERE consumed_at IS NOT NULL"),
        );
        assert_eq!(after, before, "{}", case.name);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_allowed_senders"), 0, "{}", case.name);
    }
}

#[test]
fn a_failure_after_the_grant_was_written_rolls_the_whole_redemption_back() {
    let conn = fixture();
    conn.execute_batch("CREATE TRIGGER no_consume BEFORE UPDATE ON companion_pairing_codes BEGIN SELECT RAISE(ABORT, 'boom'); END")
        .unwrap();
    assert!(redeem(&conn, &dm_input(), NOW, verify).is_err());
    assert_eq!((bindings(&conn), consumed(&conn, "c1"), strikes(&conn)), (0, false, 0));
}

#[test]
fn five_failures_lock_the_sender_out_for_the_lockout_and_a_locked_sender_is_rejected_before_any_code_is_loaded() {
    let conn = mem();
    mint_row(&conn, &NewPairingCode { ttl_ms: 10_000_000, ..code("c1", "s1", "telegram", GrantType::DmBind) }, MINTED_AT).unwrap();
    let wrong = RedeemInput { secret: "wrong".into(), ..dm_input() };
    for strike in 1..=5 {
        assert_eq!(redeem(&conn, &wrong, NOW, verify).unwrap(), Redeemed::Rejected);
        assert_eq!(strikes(&conn), strike);
    }
    let calls = Cell::new(0);
    let counting = |_: &str, _: &str, _: &str| {
        calls.set(calls.get() + 1);
        true
    };
    assert_eq!(redeem(&conn, &dm_input(), NOW + 1, counting).unwrap(), Redeemed::Rejected, "the right secret, while locked");
    assert_eq!((calls.get(), strikes(&conn), consumed(&conn, "c1")), (0, 5, false));
    assert_eq!(redeem(&conn, &dm_input(), NOW + 600_000 - 1, verify).unwrap(), Redeemed::Rejected, "the lock ends at its instant");
    assert!(matches!(redeem(&conn, &dm_input(), NOW + 600_000, verify).unwrap(), Redeemed::Bound(_)));
    assert_eq!(strikes(&conn), 0);
}

#[test]
fn a_failure_after_the_window_restarts_the_count() {
    let conn = fixture();
    let wrong = RedeemInput { secret: "wrong".into(), ..dm_input() };
    for _ in 0..4 {
        redeem(&conn, &wrong, NOW, verify).unwrap();
    }
    assert_eq!(strikes(&conn), 4);
    redeem(&conn, &wrong, NOW + 60_001, verify).unwrap();
    assert_eq!(strikes(&conn), 1);
}

#[test]
fn a_verifier_that_refuses_rejects_a_code_that_passed_every_other_check_and_counts_a_strike() {
    let conn = fixture();
    assert_eq!(redeem(&conn, &dm_input(), NOW, |_, _, _| false).unwrap(), Redeemed::Rejected);
    assert_eq!((strikes(&conn), consumed(&conn, "c1"), bindings(&conn)), (1, false, 0));
}

#[test]
fn the_verifier_runs_once_inside_the_transaction_with_the_stored_salt_and_hash_and_the_presented_secret() {
    let conn = fixture();
    let seen = RefCell::new(Vec::new());
    let inside = Cell::new(false);
    let spy = |presented: &str, salt: &str, hash: &str| {
        seen.borrow_mut().push((salt.to_owned(), hash.to_owned(), presented.to_owned()));
        inside.set(!conn.is_autocommit());
        true
    };
    assert!(matches!(redeem(&conn, &dm_input(), NOW, spy).unwrap(), Redeemed::Bound(_)));
    assert_eq!(*seen.borrow(), [("salt-c1".to_owned(), format!("salt-c1|{SECRET}"), SECRET.to_owned())]);
    assert!(inside.get());
}

#[test]
fn the_verifier_is_never_asked_about_a_code_that_failed_an_earlier_check() {
    let conn = fixture();
    let calls = Cell::new(0);
    let counting = |_: &str, _: &str, _: &str| {
        calls.set(calls.get() + 1);
        true
    };
    assert_eq!(redeem(&conn, &dm_input(), EXPIRES, counting).unwrap(), Redeemed::Rejected);
    assert_eq!(calls.get(), 0);
}

#[test]
fn a_minted_code_keeps_only_the_salt_and_hash_and_reports_its_expiry() {
    let conn = mem();
    let expires = mint_row(&conn, &code("c1", "s1", "telegram", GrantType::DmBind), MINTED_AT).unwrap();
    assert_eq!(expires, "1970-01-01T00:00:11.000Z");
    let row = get(&conn, "c1").unwrap().unwrap();
    assert_eq!((row.minted_at, row.expires_at, row.consumed_at, row.grant_type.as_str()), (MINTED_AT, EXPIRES, None, "dm-bind"));
    assert_eq!((row.code_salt.as_str(), row.code_hash.as_str()), ("salt-c1", "salt-c1|right-secret"));
    assert!(!format!("{row:?} {:?}", code("c1", "s1", "telegram", GrantType::DmBind)).contains("salt-c1"));
    assert!(!format!("{:?}", dm_input()).contains(SECRET));
}

#[test]
fn minting_first_purges_the_codes_that_expired_before_now_and_keeps_one_that_expires_at_it() {
    let conn = mem();
    mint_row(&conn, &NewPairingCode { ttl_ms: 100, ..code("old", "s1", "telegram", GrantType::DmBind) }, 0).unwrap();
    mint_row(&conn, &NewPairingCode { ttl_ms: MINTED_AT, ..code("edge", "s1", "telegram", GrantType::DmBind) }, 0).unwrap();
    mint_code(&conn, "new", GrantType::DmBind);
    assert!(get(&conn, "old").unwrap().is_none());
    assert!(get(&conn, "edge").unwrap().is_some());
    assert!(get(&conn, "new").unwrap().is_some());
}

#[test]
fn a_mint_that_fails_leaves_the_purge_undone() {
    let conn = mem();
    mint_row(&conn, &NewPairingCode { ttl_ms: 100, ..code("old", "s1", "telegram", GrantType::DmBind) }, 0).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER no_new BEFORE INSERT ON companion_pairing_codes WHEN NEW.code_id = 'new' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    )
    .unwrap();
    assert!(mint_row(&conn, &code("new", "s1", "telegram", GrantType::DmBind), MINTED_AT).is_err());
    assert!(get(&conn, "old").unwrap().is_some());
}

#[test]
fn purging_drops_only_the_codes_that_expired_before_now() {
    let conn = mem();
    mint_code(&conn, "c1", GrantType::DmBind);
    purge_expired(&conn, EXPIRES).unwrap();
    assert!(get(&conn, "c1").unwrap().is_some());
    purge_expired(&conn, EXPIRES + 1).unwrap();
    purge_expired(&conn, EXPIRES + 1).unwrap();
    assert!(get(&conn, "c1").unwrap().is_none());
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("pairing-api").await;
    let expires = store.pairing_mint(code("c1", "s1", "telegram", GrantType::DmBind), MINTED_AT).await.unwrap();
    assert_eq!(expires, "1970-01-01T00:00:11.000Z");
    assert_eq!(store.pairing_get("c1".into()).await.unwrap().map(|c| c.session_id), Some("s1".into()));
    let redeemed = store.pairing_redeem(dm_input(), NOW, verify).await.unwrap();
    assert!(matches!(redeemed, Redeemed::Bound(_)));
    store.pairing_purge_expired(EXPIRES + 1).await.unwrap();
    assert_eq!(store.pairing_get("c1".into()).await.unwrap(), None);
}

/// Atomicity: of N racers on one valid code exactly one binds; the rest are rejected and each counts one strike; the code
/// is consumed once and exactly one binding exists.
#[tokio::test]
async fn racing_redemptions_of_one_code_have_one_winner_one_binding_and_a_strike_per_loser() {
    let (store, _home) = booted("pairing-redeem").await;
    store.pairing_mint(code("c1", "s1", "telegram", GrantType::DmBind), MINTED_AT).await.unwrap();
    let outcomes = race(N, |_| {
        let s = store.clone();
        async move { s.pairing_redeem(race_input(), NOW, verify).await.unwrap() }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Redeemed::Bound(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Redeemed::Rejected).count(), N - 1);
    let seen = store
        .call(|c| Ok((bindings(c), count(c, "SELECT COUNT(*) FROM companion_pairing_codes WHERE consumed_at IS NOT NULL"), strikes(c))))
        .await
        .unwrap();
    assert_eq!(seen, (1, 1, i64::try_from(N - 1).unwrap()));
}

/// Split: every racer's check passes before any racer grants, so each one binds and consumes the same code.
#[tokio::test]
async fn the_split_check_then_grant_binds_the_one_code_once_per_racer() {
    let (store, _home) = booted("pairing-redeem-split").await;
    store.pairing_mint(code("c1", "s1", "telegram", GrantType::DmBind), MINTED_AT).await.unwrap();
    let gate = barrier(N);
    let outcomes = race(N, |_| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let checked = s.call(|c| in_tx(c, |tx| check(tx, &race_input(), NOW, verify))).await.unwrap();
            gate.wait().await;
            match checked {
                None => Redeemed::Rejected,
                Some(code) => s.call(move |c| in_tx(c, |tx| grant(tx, &race_input(), &code, NOW))).await.unwrap(),
            }
        }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Redeemed::Bound(_))).count(), N);
}
