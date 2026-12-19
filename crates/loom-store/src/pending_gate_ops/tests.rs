use serde_json::json;

use super::*;
use crate::testing::{booted, mem, released_together};

fn op(id: &str, owner: &str) -> PendingGateOpRow {
    PendingGateOpRow {
        op_id: id.to_owned(),
        kind: "gate".to_owned(),
        key: format!("gate:{owner}"),
        owner_session_id: owner.to_owned(),
        project_id: Some("p".to_owned()),
        task_id: None,
        branch: None,
        started_at: "2026-12-01T00:00:00.000Z".to_owned(),
        state: "pending".to_owned(),
        surfaced_pending: false,
        verdict: None,
        verdict_payload: Value::Null,
    }
}

fn state(conn: &Connection, id: &str) -> String {
    let rows = list_by_op_ids(conn, &[id.to_owned()]).unwrap();
    rows[0].state.clone()
}

fn fail_verdict() -> Verdict {
    Verdict { kind: "fail".to_owned(), payload: json!({ "failedNames": ["a"] }) }
}

#[test]
fn a_minted_row_reads_back_and_a_remint_refreshes_identity_but_keeps_state_and_verdict() {
    let conn = mem();
    let minted = PendingGateOpRow { task_id: Some("t".into()), branch: Some("loom/x".into()), ..op("o1", "s1") };
    insert(&conn, &minted).unwrap();
    assert_eq!(list(&conn).unwrap(), [minted]);
    settle(&conn, "o1", Some(&fail_verdict())).unwrap();
    let remint = PendingGateOpRow { owner_session_id: "s2".into(), started_at: "2026-12-02T00:00:00.000Z".into(), ..op("o1", "s2") };
    insert(&conn, &remint).unwrap();
    let after = list(&conn).unwrap().remove(0);
    assert_eq!((after.owner_session_id.as_str(), after.started_at.as_str()), ("s2", "2026-12-02T00:00:00.000Z"));
    assert_eq!((after.state.as_str(), after.verdict.as_deref()), ("settled", Some("fail")));
    assert_eq!(after.task_id, None, "the identity columns are replaced, not merged");
}

#[test]
fn a_surfaced_mint_keeps_its_flag_and_mark_surfaced_sets_it() {
    let conn = mem();
    insert(&conn, &PendingGateOpRow { surfaced_pending: true, ..op("seen", "s1") }).unwrap();
    insert(&conn, &op("quiet", "s1")).unwrap();
    mark_surfaced(&conn, "quiet").unwrap();
    mark_surfaced(&conn, "missing").unwrap();
    assert!(list(&conn).unwrap().iter().all(|row| row.surfaced_pending));
}

#[test]
fn settling_with_a_verdict_stores_it_and_its_payload_and_without_one_leaves_them_empty() {
    let conn = mem();
    insert(&conn, &op("o1", "s1")).unwrap();
    insert(&conn, &op("o2", "s1")).unwrap();
    insert(&conn, &op("o3", "s1")).unwrap();
    assert!(settle(&conn, "o1", Some(&fail_verdict())).unwrap());
    assert!(settle(&conn, "o2", None).unwrap());
    assert!(settle(&conn, "o3", Some(&Verdict { kind: "pass".into(), payload: Value::Null })).unwrap());
    let by = |id: &str| list_by_op_ids(&conn, &[id.to_owned()]).unwrap().remove(0);
    assert_eq!((by("o1").verdict.as_deref(), by("o1").verdict_payload), (Some("fail"), json!({ "failedNames": ["a"] })));
    assert_eq!((by("o2").state.as_str(), by("o2").verdict), ("settled", None));
    assert_eq!((by("o3").verdict.as_deref(), by("o3").verdict_payload), (Some("pass"), Value::Null));
}

#[test]
fn a_row_leaves_pending_once_and_a_later_transition_never_overwrites_the_first() {
    let conn = mem();
    insert(&conn, &op("o1", "s1")).unwrap();
    assert!(settle(&conn, "o1", Some(&fail_verdict())).unwrap());
    assert!(!settle(&conn, "o1", Some(&Verdict { kind: "pass".into(), payload: Value::Null })).unwrap());
    assert!(!evict_dead_owner(&conn, "o1").unwrap());
    assert!(!mark_orphaned(&conn, "o1").unwrap());
    let kept = list(&conn).unwrap().remove(0);
    assert_eq!((kept.state.as_str(), kept.verdict.as_deref()), ("settled", Some("fail")));

    insert(&conn, &op("o2", "s1")).unwrap();
    assert!(mark_orphaned(&conn, "o2").unwrap());
    assert!(!settle(&conn, "o2", None).unwrap(), "a late settle of an orphaned op is refused");
    assert_eq!(state(&conn, "o2"), "orphaned-by-restart");

    insert(&conn, &op("o3", "s1")).unwrap();
    assert!(evict_dead_owner(&conn, "o3").unwrap());
    assert!(!mark_orphaned(&conn, "o3").unwrap());
    assert_eq!(state(&conn, "o3"), "evicted-dead-owner");
    assert!(!settle(&conn, "nobody", None).unwrap(), "an unknown op is not settled");
}

#[test]
fn a_stored_payload_that_is_not_json_reads_as_none() {
    let conn = mem();
    insert(&conn, &op("o1", "s1")).unwrap();
    conn.execute("UPDATE pending_gate_ops SET verdict = 'fail', verdict_payload_json = 'not json' WHERE op_id = 'o1'", []).unwrap();
    let row = list(&conn).unwrap().remove(0);
    assert_eq!((row.verdict.as_deref(), row.verdict_payload), (Some("fail"), Value::Null));
}

#[test]
fn a_batched_lookup_returns_only_the_rows_that_exist_across_chunk_boundaries() {
    let conn = mem();
    let ids: Vec<String> = (0..650).map(|n| format!("op-{n:04}")).collect();
    for id in ids.iter().step_by(2) {
        insert(&conn, &op(id, "s1")).unwrap();
    }
    assert_eq!(list_by_op_ids(&conn, &ids).unwrap().len(), 325);
    assert!(list_by_op_ids(&conn, &[]).unwrap().is_empty());
    assert!(list_by_op_ids(&conn, &["op-0001".to_owned()]).unwrap().is_empty(), "an id with no row is absent");
}

#[test]
fn the_boot_sweeps_split_pending_rows_by_whether_a_caller_was_told_and_bound_them_strictly_before_the_boot_instant() {
    let conn = mem();
    let boot = "2026-12-05T00:00:00.000Z";
    insert(&conn, &PendingGateOpRow { surfaced_pending: true, ..op("told", "s1") }).unwrap();
    insert(&conn, &op("untold", "s1")).unwrap();
    insert(&conn, &PendingGateOpRow { surfaced_pending: true, started_at: boot.into(), ..op("at-boot", "s1") }).unwrap();
    insert(&conn, &PendingGateOpRow { started_at: "2026-12-06T00:00:00.000Z".into(), ..op("after-boot", "s1") }).unwrap();
    insert(&conn, &PendingGateOpRow { surfaced_pending: true, ..op("done", "s1") }).unwrap();
    settle(&conn, "done", None).unwrap();
    let ids = |rows: Vec<PendingGateOpRow>| rows.into_iter().map(|r| r.op_id).collect::<Vec<_>>();
    assert_eq!(ids(list_surfaced_pending(&conn, boot).unwrap()), ["told"]);
    assert_eq!(ids(list_unsurfaced_pending(&conn, boot).unwrap()), ["untold"]);
}

fn found(lookup: OpLookup) -> String {
    match lookup {
        OpLookup::Found(row) => row.op_id,
        other => panic!("expected a hit, got {other:?}"),
    }
}

#[test]
fn a_lookup_takes_an_exact_id_at_any_length_or_a_unique_prefix_of_at_least_eight() {
    let conn = mem();
    insert(&conn, &op("short", "s1")).unwrap();
    insert(&conn, &op("aaaaaaaa-1", "s1")).unwrap();
    insert(&conn, &op("bbbbbbbb-1", "s1")).unwrap();
    insert(&conn, &op("bbbbbbbb-2", "s1")).unwrap();
    let all = OpScope::default();
    assert_eq!(found(find_by_op_id(&conn, "short", &all).unwrap()), "short");
    assert_eq!(found(find_by_op_id(&conn, "aaaaaaaa", &all).unwrap()), "aaaaaaaa-1");
    assert_eq!(found(find_by_op_id(&conn, "bbbbbbbb-2", &all).unwrap()), "bbbbbbbb-2");
    assert_eq!(find_by_op_id(&conn, "bbbbbbbb", &all).unwrap(), OpLookup::Ambiguous(vec!["bbbbbbbb-1".into(), "bbbbbbbb-2".into()]));
    assert_eq!(find_by_op_id(&conn, "aaaaaaa", &all).unwrap(), OpLookup::None, "seven characters is too short to prefix-match");
    assert_eq!(find_by_op_id(&conn, "zzzzzzzz", &all).unwrap(), OpLookup::None);
}

#[test]
fn an_exact_id_beats_a_prefix_that_would_be_ambiguous() {
    let conn = mem();
    insert(&conn, &op("cccccccc", "s1")).unwrap();
    insert(&conn, &op("cccccccc-1", "s1")).unwrap();
    assert_eq!(found(find_by_op_id(&conn, "cccccccc", &OpScope::default()).unwrap()), "cccccccc");
}

/// The length is UTF-16 code units, as `String.length` counts: four emoji are 4 characters and 8 units.
#[test]
fn the_prefix_length_floor_counts_utf16_units_not_characters() {
    let conn = mem();
    insert(&conn, &op("\u{1F600}\u{1F600}\u{1F600}\u{1F600}-x", "s1")).unwrap();
    insert(&conn, &op("\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}-x", "s1")).unwrap();
    let all = OpScope::default();
    assert_eq!(
        found(find_by_op_id(&conn, "\u{1F600}\u{1F600}\u{1F600}\u{1F600}", &all).unwrap()),
        "\u{1F600}\u{1F600}\u{1F600}\u{1F600}-x",
        "4 characters, 8 units: resolves"
    );
    assert_eq!(find_by_op_id(&conn, "\u{1F600}\u{1F600}\u{1F600}", &all).unwrap(), OpLookup::None, "6 units");
    assert_eq!(find_by_op_id(&conn, "\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}", &all).unwrap(), OpLookup::None, "7 characters, 7 units");
}

#[test]
fn a_scoped_lookup_never_sees_or_counts_another_scopes_rows() {
    let conn = mem();
    insert(&conn, &op("cccccccc-1", "mine")).unwrap();
    insert(&conn, &PendingGateOpRow { project_id: Some("other".into()), ..op("cccccccc-2", "theirs") }).unwrap();
    let mine = OpScope { owner_session_id: Some("mine".into()), project_id: None };
    assert_eq!(found(find_by_op_id(&conn, "cccccccc", &mine).unwrap()), "cccccccc-1", "the stranger's same-prefix op is not an ambiguity");
    assert_eq!(find_by_op_id(&conn, "cccccccc-2", &mine).unwrap(), OpLookup::None);
    let project = OpScope { owner_session_id: None, project_id: Some("other".into()) };
    assert_eq!(found(find_by_op_id(&conn, "cccccccc", &project).unwrap()), "cccccccc-2");
    let both = OpScope { owner_session_id: Some("mine".into()), project_id: Some("other".into()) };
    assert_eq!(find_by_op_id(&conn, "cccccccc", &both).unwrap(), OpLookup::None);
}

/// The claim: one call per racer, and exactly one of them leaves `pending`.
#[tokio::test]
async fn racing_settles_of_one_op_have_exactly_one_winner_and_the_winners_verdict_is_what_is_stored() {
    let (store, _home) = booted("gate-op-settle-race").await;
    store.pending_gate_op_insert(op("o1", "s1")).await.unwrap();
    let wins = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            let verdict = Verdict { kind: format!("v{i}"), payload: json!({ "racer": i }) };
            store.pending_gate_op_settle("o1".into(), Some(verdict)).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|won| **won).count(), 1);
    let winner = wins.iter().position(|won| *won).unwrap();
    let stored = store.pending_gate_op_list().await.unwrap().remove(0);
    assert_eq!((stored.verdict, stored.verdict_payload), (Some(format!("v{winner}")), json!({ "racer": winner })));
}

/// The three transitions compete for the same row: whichever lands first owns it and the other two are refused.
#[tokio::test]
async fn a_settle_an_eviction_and_an_orphaning_racing_for_one_op_have_exactly_one_winner() {
    let (store, _home) = booted("gate-op-transition-race").await;
    store.pending_gate_op_insert(op("o1", "s1")).await.unwrap();
    let outcomes = released_together(9, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            match i % 3 {
                0 => store.pending_gate_op_settle("o1".into(), None).await.unwrap(),
                1 => store.pending_gate_op_evict_dead_owner("o1".into()).await.unwrap(),
                _ => store.pending_gate_op_mark_orphaned("o1".into()).await.unwrap(),
            }
        }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|won| **won).count(), 1);
    let winner = outcomes.iter().position(|won| *won).unwrap();
    let expected = ["settled", "evicted-dead-owner", "orphaned-by-restart"][winner % 3];
    assert_eq!(store.pending_gate_op_list().await.unwrap()[0].state, expected, "the stored state is the winner's");
}

/// The settle written as a check and a separate UNGUARDED write: every racer's write changes the row, so each would announce its own
/// settlement, and the stored verdict is whichever write ran last. The guard in `settle` is what makes only one of them change it.
#[tokio::test]
async fn the_settle_split_into_check_then_write_lets_every_racer_settle() {
    let (store, _home) = booted("gate-op-settle-split").await;
    store.pending_gate_op_insert(op("o1", "s1")).await.unwrap();
    let changed = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let still_pending = store.pending_gate_op_list_by_op_ids(vec!["o1".into()]).await.unwrap()[0].state == "pending";
            gate.wait().await;
            if !still_pending {
                return 0;
            }
            let (verdict, payload) = (format!("v{i}"), json!({ "racer": i }).to_string());
            store
                .call(move |c| {
                    Ok(c.execute(
                        "UPDATE pending_gate_ops SET state = 'settled', verdict = ?1, verdict_payload_json = ?2 WHERE op_id = 'o1'",
                        [verdict, payload],
                    )?)
                })
                .await
                .unwrap()
        }
    })
    .await;
    assert_eq!(changed, [1; 8], "every racer's write changed the row, so every racer would announce a settlement");
    let stored = store.pending_gate_op_list().await.unwrap().remove(0);
    let racer = stored.verdict_payload["racer"].as_u64().unwrap();
    assert_eq!(stored.verdict, Some(format!("v{racer}")), "the verdict is the last writer's, the others' are overwritten");
}
