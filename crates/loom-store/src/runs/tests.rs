use serde_json::json;

use super::*;
use crate::testing::{booted, count, insert_agent_row, insert_project, mem, released_together};

fn seeded() -> Connection {
    let conn = mem();
    insert_project(&conn, "p");
    insert_agent_row(&conn, "p", "a");
    conn
}

fn run(id: &str, created_at: &str) -> AgentRun {
    AgentRun {
        id: id.into(),
        project_id: "p".into(),
        agent_id: "a".into(),
        session_id: None,
        key_id: None,
        status: "queued".into(),
        input: Value::Null,
        schema: Value::Null,
        result: Value::Null,
        usage: Value::Null,
        transcript_ref: None,
        error: None,
        webhook_url: None,
        idempotency_key: None,
        created_at: created_at.into(),
        started_at: None,
        ended_at: None,
    }
}

fn keyed(id: &str, key: &str, idempotency: &str) -> AgentRun {
    AgentRun { key_id: Some(key.into()), idempotency_key: Some(idempotency.into()), ..run(id, "2026-01-01T00:00:00.000Z") }
}

fn with_status(conn: &Connection, r: AgentRun, status: &str) -> AgentRun {
    insert_run(conn, &AgentRun { status: status.into(), ..r.clone() }).unwrap();
    get_run(conn, &r.id).unwrap().unwrap()
}

fn stored(conn: &Connection, column: &str, id: &str) -> Option<String> {
    conn.query_row(&format!("SELECT CAST({column} AS TEXT) FROM runs WHERE id = ?"), [id], |r| r.get(0)).unwrap()
}

#[test]
fn a_run_round_trips_every_field() {
    let conn = seeded();
    let full = AgentRun {
        session_id: Some("s".into()),
        key_id: Some("k".into()),
        status: "running".into(),
        input: json!({"q": [1, "two"]}),
        schema: json!({"type": "object"}),
        result: json!(7),
        usage: json!({"inputTokens": 3}),
        transcript_ref: Some("t".into()),
        error: Some("e".into()),
        webhook_url: Some("https://x".into()),
        idempotency_key: Some("i".into()),
        started_at: Some("2026-01-01T00:00:01.000Z".into()),
        ended_at: Some("2026-01-01T00:00:02.000Z".into()),
        ..run("r", "2026-01-01T00:00:00.000Z")
    };
    insert_run(&conn, &full).unwrap();
    assert_eq!(get_run(&conn, "r").unwrap(), Some(full));
    assert_eq!(get_run(&conn, "missing").unwrap(), None);
}

#[test]
fn an_absent_input_is_stored_as_json_null_and_an_absent_schema_result_and_usage_as_sql_null() {
    let conn = seeded();
    insert_run(&conn, &run("r", "2026-01-01T00:00:00.000Z")).unwrap();
    assert_eq!(stored(&conn, "input_json", "r").as_deref(), Some("null"));
    for column in ["schema_json", "result_json", "usage_json"] {
        assert_eq!(stored(&conn, column, "r"), None, "{column}");
    }
}

#[test]
fn a_malformed_stored_json_column_reads_as_null() {
    let conn = seeded();
    insert_run(&conn, &run("r", "2026-01-01T00:00:00.000Z")).unwrap();
    conn.execute("UPDATE runs SET input_json = '{bad', result_json = '', usage_json = '[1' WHERE id = 'r'", []).unwrap();
    let read = get_run(&conn, "r").unwrap().unwrap();
    assert_eq!((read.input, read.result, read.usage), (Value::Null, Value::Null, Value::Null));
}

#[test]
fn a_failed_timed_out_or_cancelled_run_does_not_hold_its_idempotency_pair() {
    let conn = seeded();
    for (i, status) in ["failed", "timed_out", "cancelled"].into_iter().enumerate() {
        with_status(&conn, keyed(&format!("dead{i}"), "k", "i"), status);
    }
    assert_eq!(get_run_by_idempotency(&conn, "k", "i").unwrap(), None);
    for (i, status) in ["queued", "starting", "running", "completed"].into_iter().enumerate() {
        let conn = seeded();
        with_status(&conn, keyed(&format!("live{i}"), "k", "i"), status);
        assert_eq!(get_run_by_idempotency(&conn, "k", "i").unwrap().map(|r| r.status), Some(status.to_owned()));
    }
    let conn = seeded();
    with_status(&conn, keyed("a", "k", "i"), "running");
    assert_eq!(get_run_by_idempotency(&conn, "other", "i").unwrap(), None);
    assert_eq!(get_run_by_idempotency(&conn, "k", "other").unwrap(), None);
}

#[test]
fn a_second_live_run_for_a_pair_is_the_typed_conflict_and_a_failed_first_run_frees_the_pair() {
    let conn = seeded();
    insert_run(&conn, &keyed("a", "k", "i")).unwrap();
    assert!(matches!(insert_run(&conn, &keyed("b", "k", "i")), Err(RunInsertError::IdempotencyConflict)));
    assert!(
        matches!(insert_run(&conn, &run("a", "2026-01-01T00:00:00.000Z")), Err(RunInsertError::Store(_))),
        "a duplicate id is not an idempotency conflict"
    );
    fail_run(&conn, "a", "boom", RunFailure::Failed, None).unwrap();
    insert_run(&conn, &keyed("b", "k", "i")).unwrap();
    insert_run(&conn, &keyed("c", "k2", "i")).unwrap();
}

#[test]
fn a_run_without_both_a_key_and_an_idempotency_key_claims_nothing() {
    let conn = seeded();
    for id in ["a", "b"] {
        assert_eq!(insert_run_idempotent(&conn, &run(id, "2026-01-01T00:00:00.000Z")).unwrap(), RunClaim::Inserted);
    }
    let only_key = AgentRun { key_id: Some("k".into()), ..run("c", "2026-01-01T00:00:00.000Z") };
    let only_idempotency = AgentRun { idempotency_key: Some("i".into()), ..run("d", "2026-01-01T00:00:00.000Z") };
    assert_eq!(insert_run_idempotent(&conn, &only_key).unwrap(), RunClaim::Inserted);
    assert_eq!(insert_run_idempotent(&conn, &only_idempotency).unwrap(), RunClaim::Inserted);
    assert_eq!(insert_run_idempotent(&conn, &keyed("e", "k", "i")).unwrap(), RunClaim::Inserted);
    assert!(matches!(insert_run_idempotent(&conn, &keyed("f", "k", "i")).unwrap(), RunClaim::Existing(found) if found.id == "e"));
    assert_eq!(count(&conn, "SELECT count(*) FROM runs"), 5);
}

#[test]
fn a_run_is_found_by_its_session_and_a_project_lists_its_runs_newest_first() {
    let conn = seeded();
    insert_project(&conn, "q");
    insert_run(&conn, &AgentRun { session_id: Some("s1".into()), ..run("old", "2026-01-01T00:00:00.000Z") }).unwrap();
    insert_run(&conn, &run("new", "2026-01-03T00:00:00.000Z")).unwrap();
    insert_run(&conn, &run("mid", "2026-01-02T00:00:00.000Z")).unwrap();
    insert_run(&conn, &AgentRun { project_id: "q".into(), ..run("other", "2026-01-04T00:00:00.000Z") }).unwrap();
    assert_eq!(get_run_by_session(&conn, "s1").unwrap().map(|r| r.id), Some("old".into()));
    assert_eq!(get_run_by_session(&conn, "none").unwrap(), None);
    let ids: Vec<_> = list_runs(&conn, "p").unwrap().into_iter().map(|r| r.id).collect();
    assert_eq!(ids, ["new", "mid", "old"]);
}

#[test]
fn a_status_change_stamps_started_at_only_when_given() {
    let conn = seeded();
    insert_run(&conn, &AgentRun { started_at: Some("2026-01-01T00:00:05.000Z".into()), ..run("r", "2026-01-01T00:00:00.000Z") }).unwrap();
    set_run_status(&conn, "r", "running", None).unwrap();
    let read = get_run(&conn, "r").unwrap().unwrap();
    assert_eq!(
        (read.status.as_str(), read.started_at.as_deref()),
        ("running", Some("2026-01-01T00:00:05.000Z")),
        "a status change keeps started_at"
    );
    set_run_status(&conn, "r", "starting", Some("2026-01-02T00:00:00.000Z")).unwrap();
    assert_eq!(stored(&conn, "started_at", "r").as_deref(), Some("2026-01-02T00:00:00.000Z"));
}

#[test]
fn a_result_completes_the_run_and_a_failure_ends_it_with_the_given_status_and_error() {
    let conn = seeded();
    for id in ["a", "b", "c", "d", "e"] {
        insert_run(&conn, &run(id, "2026-01-01T00:00:00.000Z")).unwrap();
    }
    record_run_result(&conn, "a", &json!({"answer": 42}), Some("2026-02-01T00:00:00.000Z")).unwrap();
    let a = get_run(&conn, "a").unwrap().unwrap();
    assert_eq!(
        (a.status.as_str(), a.result, a.ended_at.as_deref()),
        ("completed", json!({"answer": 42}), Some("2026-02-01T00:00:00.000Z"))
    );
    record_run_result(&conn, "b", &Value::Null, None).unwrap();
    assert_eq!(stored(&conn, "result_json", "b").as_deref(), Some("null"), "a null result is stored as the text null, not SQL NULL");
    assert!(stored(&conn, "ended_at", "b").is_some_and(|t| t.ends_with('Z')), "an absent end time is the clock");
    for (id, status, name) in
        [("c", RunFailure::Failed, "failed"), ("d", RunFailure::TimedOut, "timed_out"), ("e", RunFailure::Cancelled, "cancelled")]
    {
        fail_run(&conn, id, "why", status, Some("2026-03-01T00:00:00.000Z")).unwrap();
        let read = get_run(&conn, id).unwrap().unwrap();
        assert_eq!(
            (read.status.as_str(), read.error.as_deref(), read.ended_at.as_deref()),
            (name, Some("why"), Some("2026-03-01T00:00:00.000Z"))
        );
    }
}

#[test]
fn a_failure_leaves_a_completed_timed_out_or_cancelled_run_alone_and_overwrites_a_failed_one() {
    let conn = seeded();
    for status in ["completed", "timed_out", "cancelled"] {
        let id = format!("final-{status}");
        with_status(&conn, run(&id, "2026-01-01T00:00:00.000Z"), status);
        assert!(!fail_run(&conn, &id, "late", RunFailure::Failed, Some("2026-05-01T00:00:00.000Z")).unwrap(), "{status}");
        let read = get_run(&conn, &id).unwrap().unwrap();
        assert_eq!((read.status.as_str(), read.error, read.ended_at), (status, None, None), "{status} is untouched");
    }
    insert_run(&conn, &run("f", "2026-01-01T00:00:00.000Z")).unwrap();
    assert!(fail_run(&conn, "f", "exited", RunFailure::Failed, None).unwrap());
    assert!(fail_run(&conn, "f", "spawn error: precise", RunFailure::TimedOut, None).unwrap(), "a failed run takes the precise failure");
    let read = get_run(&conn, "f").unwrap().unwrap();
    assert_eq!((read.status.as_str(), read.error.as_deref()), ("timed_out", Some("spawn error: precise")));
    assert!(!fail_run(&conn, "f", "again", RunFailure::Failed, None).unwrap(), "timed_out is final now");
    assert!(!fail_run(&conn, "missing", "x", RunFailure::Failed, None).unwrap());
}

#[test]
fn a_teardown_patch_changes_only_the_columns_it_names() {
    let conn = seeded();
    insert_run(&conn, &AgentRun { usage: json!({"turns": 1}), transcript_ref: Some("t0".into()), ..run("r", "2026-01-01T00:00:00.000Z") })
        .unwrap();
    set_run_teardown(&conn, "r", &RunTeardown::default()).unwrap();
    set_run_teardown(&conn, "r", &RunTeardown { usage: Some(json!({"turns": 2})), transcript_ref: Maybe::Absent }).unwrap();
    let read = get_run(&conn, "r").unwrap().unwrap();
    assert_eq!((read.usage, read.transcript_ref.as_deref()), (json!({"turns": 2}), Some("t0")), "an absent transcript_ref is left alone");
    set_run_teardown(&conn, "r", &RunTeardown { usage: None, transcript_ref: Maybe::Value("t1".into()) }).unwrap();
    assert_eq!(get_run(&conn, "r").unwrap().map(|r| (r.usage, r.transcript_ref)), Some((json!({"turns": 2}), Some("t1".into()))));
    set_run_teardown(&conn, "r", &RunTeardown { usage: Some(Value::Null), transcript_ref: Maybe::Null }).unwrap();
    assert_eq!(stored(&conn, "usage_json", "r"), None, "a null usage clears the column");
    assert_eq!(stored(&conn, "transcript_ref", "r"), None);
}

#[test]
fn in_flight_runs_are_the_queued_starting_and_running_ones_oldest_first() {
    let conn = seeded();
    for (id, status, at) in [
        ("c", "running", "2026-01-03T00:00:00.000Z"),
        ("a", "queued", "2026-01-01T00:00:00.000Z"),
        ("b", "starting", "2026-01-02T00:00:00.000Z"),
        ("done", "completed", "2026-01-04T00:00:00.000Z"),
        ("dead", "failed", "2026-01-05T00:00:00.000Z"),
    ] {
        insert_run(&conn, &AgentRun { status: status.into(), key_id: Some("k".into()), ..run(id, at) }).unwrap();
    }
    insert_run(&conn, &AgentRun { status: "running".into(), key_id: Some("other".into()), ..run("x", "2026-01-06T00:00:00.000Z") })
        .unwrap();
    let ids = |runs: Vec<AgentRun>| runs.into_iter().map(|r| r.id).collect::<Vec<_>>();
    assert_eq!(ids(list_interrupted_runs(&conn).unwrap()), ["a", "b", "c", "x"]);
    assert_eq!(ids(list_in_flight_runs_for_key(&conn, "k").unwrap()), ["a", "b", "c"]);
    assert_eq!(count_in_flight_runs_for_key(&conn, "k").unwrap(), 3);
    assert_eq!(count_in_flight_runs_for_key(&conn, "none").unwrap(), 0);
}

#[test]
fn a_keys_token_and_spend_sums_cover_its_retained_snapshots_from_the_cutoff_on() {
    let conn = seeded();
    let with_usage = |id: &str, key: &str, at: &str, usage: Value| {
        insert_run(&conn, &AgentRun { key_id: Some(key.into()), usage, ..run(id, at) }).unwrap();
    };
    with_usage("before", "k", "2026-01-01T23:59:59.999Z", json!({"inputTokens": 1000, "costUsd": 10}));
    with_usage("at", "k", "2026-01-02T00:00:00.000Z", json!({"inputTokens": 5, "costUsd": 0.25}));
    with_usage("after", "k", "2026-01-03T00:00:00.000Z", json!({"inputTokens": 7, "costUsd": 0.5}));
    with_usage("bare", "k", "2026-01-03T00:00:00.000Z", json!({"turns": 1}));
    with_usage("none", "k", "2026-01-03T00:00:00.000Z", Value::Null);
    with_usage("other", "k2", "2026-01-03T00:00:00.000Z", json!({"inputTokens": 99, "costUsd": 99}));
    let since = "2026-01-02T00:00:00.000Z";
    assert_eq!(sum_key_tokens_since(&conn, "k", since).unwrap().0, 12.0);
    assert_eq!(sum_key_spend_since(&conn, "k", since).unwrap().0, 0.75);
    assert_eq!(sum_key_tokens_since(&conn, "nobody", since).unwrap().0, 0.0);
}

#[test]
fn a_keys_sums_serialize_as_javascript_writes_them_for_the_cap_rejection_detail() {
    let conn = seeded();
    insert_run(
        &conn,
        &AgentRun { key_id: Some("k".into()), usage: json!({"inputTokens": 12, "costUsd": 1.5}), ..run("a", "2026-01-02T00:00:00.000Z") },
    )
    .unwrap();
    insert_run(&conn, &AgentRun { key_id: Some("k".into()), usage: json!({"costUsd": 0.5}), ..run("b", "2026-01-02T00:00:00.000Z") })
        .unwrap();
    let since = "2026-01-01T00:00:00.000Z";
    let detail = json!({
        "tokens": serde_json::to_value(sum_key_tokens_since(&conn, "k", since).unwrap()).unwrap(),
        "spend": serde_json::to_value(sum_key_spend_since(&conn, "k", since).unwrap()).unwrap(),
        "none": serde_json::to_value(sum_key_tokens_since(&conn, "nobody", since).unwrap()).unwrap(),
    });
    assert_eq!(detail, json!({"none": 0, "spend": 2, "tokens": 12}), "a whole sum is the integer 12, not the float 12.0");
}

#[tokio::test]
async fn racing_claims_of_one_pair_insert_exactly_one_run_and_the_rest_read_it() {
    let (store, _home) = booted("run-claim-race").await;
    seed_run_parents(&store).await;
    let claims = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.run_insert_idempotent(keyed(&format!("r{i}"), "k", "i")).await.map_err(|e| e.to_string())
        }
    })
    .await;
    let errors: Vec<_> = claims.iter().filter_map(|c| c.as_ref().err()).collect();
    assert!(errors.is_empty(), "no racer fails: the losers read the winner instead of hitting the unique index: {errors:?}");
    let claims: Vec<RunClaim> = claims.into_iter().flatten().collect();
    let winners: Vec<_> = claims.iter().enumerate().filter(|(_, c)| **c == RunClaim::Inserted).map(|(i, _)| format!("r{i}")).collect();
    assert_eq!(winners.len(), 1, "exactly one insert");
    for claim in claims.iter().filter(|c| **c != RunClaim::Inserted) {
        assert!(matches!(claim, RunClaim::Existing(found) if found.id == winners[0]), "every loser reads the winner's run");
    }
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM runs"))).await.unwrap(), 1);
}

#[tokio::test]
async fn the_claim_split_into_lookup_then_insert_lets_every_racer_believe_it_may_start_a_run() {
    let (store, _home) = booted("run-claim-split").await;
    seed_run_parents(&store).await;
    let believed_free = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let existing = store.run_by_idempotency("k".into(), "i".into()).await.unwrap();
            gate.wait().await;
            if existing.is_none() {
                let _ = store.run_insert(keyed(&format!("r{i}"), "k", "i")).await;
            }
            existing.is_none()
        }
    })
    .await;
    assert!(believed_free.iter().all(|free| *free), "every racer saw no run, so each would have started a second one");
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM runs"))).await.unwrap(), 1, "only the unique index kept the table to one");
}

async fn seed_run_parents(store: &Store) {
    store
        .call(|c| {
            insert_project(c, "p");
            insert_agent_row(c, "p", "a");
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn the_store_methods_reach_the_free_functions() {
    let (store, _home) = booted("run-store").await;
    seed_run_parents(&store).await;
    store.run_insert(run("r", "2026-01-01T00:00:00.000Z")).await.unwrap();
    store.run_set_status("r".into(), "running".into(), Some("2026-01-01T00:00:01.000Z".into())).await.unwrap();
    assert_eq!(store.run_get("r".into()).await.unwrap().map(|r| r.status), Some("running".into()));
    assert_eq!(store.runs_interrupted().await.unwrap().len(), 1);
    assert_eq!(store.runs_list("p".into()).await.unwrap().len(), 1);
    store.run_fail("r".into(), "x".into(), RunFailure::Failed, None).await.unwrap();
    assert!(store.runs_interrupted().await.unwrap().is_empty());
}
