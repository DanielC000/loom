use serde_json::json;

use super::*;
use crate::events::{append, NewEvent};
use crate::testing::mem;

fn put(conn: &Connection, kind: &str, manager: &str, worker: Option<&str>, task: Option<&str>, detail: Value) -> i64 {
    append(conn, &NewEvent { manager_session_id: manager, kind, detail, worker_session_id: worker, task_id: task }).unwrap()
}

fn raw(conn: &Connection, id: &str, ts: &str, manager: &str, kind: &str, detail: Option<&str>, seq: i64) {
    conn.execute(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES (?, ?, ?, ?, ?, ?)",
        rusqlite::params![id, ts, manager, kind, detail, seq],
    )
    .unwrap();
}

fn ids(events: &[OrchestrationEvent]) -> Vec<String> {
    events.iter().map(|e| e.kind.clone()).collect()
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(ToString::to_string).collect()
}

#[test]
fn an_empty_detail_is_no_detail_and_a_malformed_one_is_an_error_as_json_parse_throws() {
    let conn = mem();
    raw(&conn, "a", "t", "m", "k", Some(""), 1);
    raw(&conn, "b", "t", "m", "k", None, 2);
    let rows = for_manager(&conn, "m").unwrap();
    assert!(rows.iter().all(|e| e.detail.is_none() && e.worker_session_id.is_none() && e.task_id.is_none()));
    raw(&conn, "c", "t", "m", "k", Some("{"), 3);
    assert!(matches!(for_manager(&conn, "m"), Err(StoreError::Json(_))));
}

#[test]
fn the_per_actor_reads_are_scoped_and_the_session_read_is_in_log_order() {
    let conn = mem();
    raw(&conn, "late", "2026-01-02T00:00:00.000Z", "m", "second", None, 1);
    raw(&conn, "early", "2026-01-01T00:00:00.000Z", "m", "first", None, 2);
    put(&conn, "x", "other", Some("w"), Some("t1"), json!({}));
    put(&conn, "y", "m", Some("w"), Some("t1"), json!({}));
    assert_eq!(ids(&for_manager(&conn, "m").unwrap()), ["first", "second", "y"]);
    assert_eq!(ids(&for_worker(&conn, "w").unwrap()), ["x", "y"]);
    // The session read is in the log's order, not the clock's (deviation from TS, card b9cb561b): "second" was appended first.
    assert_eq!(ids(&for_session(&conn, "m").unwrap()), ["second", "first", "y"]);
    assert_eq!(ids(&for_session(&conn, "w").unwrap()), ["x", "y"]);
    assert_eq!(ids(&for_task_kind(&conn, "t1", "y").unwrap()), ["y"]);
    assert!(for_worker_kinds(&conn, "w", &[]).unwrap().is_empty());
    assert_eq!(ids(&for_worker_kinds(&conn, "w", &strings(&["y", "nope"])).unwrap()), ["y"]);
}

#[test]
fn recent_by_kinds_is_newest_first_capped_and_empty_for_no_kinds() {
    let conn = mem();
    for kind in ["a", "b", "a", "c"] {
        put(&conn, kind, "m", None, None, json!({"n": kind}));
    }
    let two = recent_by_kinds(&conn, &strings(&["a", "b"]), 2).unwrap();
    assert_eq!(ids(&two), ["a", "b"]);
    assert_eq!(two[0].detail, Some(json!({"n": "a"})));
    assert!(recent_by_kinds(&conn, &[], 5).unwrap().is_empty());
    assert_eq!(
        latest_for_manager_by_kind(&conn, "m", "a").unwrap().unwrap().id,
        recent_by_kinds(&conn, &strings(&["a"]), 1).unwrap()[0].id
    );
    assert_eq!(latest_for_manager_by_kind(&conn, "m", "zzz").unwrap(), None);
}

#[test]
fn the_idle_episode_lookup_is_keyed_on_seq_strictly_below_and_on_the_two_idle_kinds() {
    let conn = mem();
    let first = put(&conn, "idle_report", "m", None, None, json!({}));
    let second = put(&conn, "idle_escalated", "m", None, None, json!({}));
    let busy = put(&conn, "something_else", "m", None, None, json!({}));
    put(&conn, "idle_report", "other", None, None, json!({}));
    assert_eq!(latest_idle_episode_before(&conn, "m", busy).unwrap().unwrap().kind, "idle_escalated");
    assert_eq!(latest_idle_episode_before(&conn, "m", second).unwrap().unwrap().kind, "idle_report", "strictly below");
    assert_eq!(latest_idle_episode_before(&conn, "m", first).unwrap(), None);
}

#[test]
fn only_a_nudged_true_event_of_the_same_lineage_and_items_counts() {
    let conn = mem();
    put(&conn, "k", "m", None, None, json!({"lineageRootId": "L", "itemsKey": "i", "nudged": false}));
    put(&conn, "k", "m", None, None, json!({"lineageRootId": "L", "itemsKey": "i"}));
    assert!(!has_nudged_for_lineage_items(&conn, "k", "L", "i").unwrap());
    put(&conn, "k", "m", None, None, json!({"lineageRootId": "L", "itemsKey": "i", "nudged": true}));
    assert!(has_nudged_for_lineage_items(&conn, "k", "L", "i").unwrap());
    assert!(!has_nudged_for_lineage_items(&conn, "k", "L", "other").unwrap());
    assert!(!has_nudged_for_lineage_items(&conn, "k", "M", "i").unwrap());
    assert!(!has_nudged_for_lineage_items(&conn, "other_kind", "L", "i").unwrap());
}

#[test]
fn the_branch_seq_lookup_is_scoped_by_repo_and_the_bulk_map_agrees_with_it() {
    let conn = mem();
    let primary = put(&conn, "merge_done", "m", None, None, json!({"branch": "b"}));
    let null_repo = put(&conn, "merge_done", "m", None, None, json!({"branch": "b", "repoKey": null}));
    let docs = put(&conn, "merge_done", "m", None, None, json!({"branch": "b", "repoKey": "docs"}));
    put(&conn, "merge_done", "m", None, None, json!({"branch": "b", "repoKey": 5}));
    put(&conn, "merge_rejected", "m", None, None, json!({"branch": "b"}));
    put(&conn, "merge_done", "m", None, None, json!({"repoKey": "docs"}));
    assert_eq!(latest_seq_for_branch(&conn, "b", "merge_done", None).unwrap(), Some(null_repo.max(primary)));
    assert_eq!(latest_seq_for_branch(&conn, "b", "merge_done", Some("docs")).unwrap(), Some(docs));
    assert_eq!(latest_seq_for_branch(&conn, "b", "merge_done", Some("other")).unwrap(), None);
    let map = latest_seq_map(&conn, "merge_done").unwrap();
    assert_eq!(map.len(), 2, "a branchless row and a non-string repoKey are never keyed");
    assert_eq!(map[&seq_map_key("b", None)], null_repo);
    assert_eq!(map[&seq_map_key("b", Some("docs"))], docs);
    assert_eq!(ids(&for_branch(&conn, "b", "merge_done").unwrap()).len(), 4);
}

#[test]
fn the_map_keys_cannot_alias_a_branch_with_a_repo() {
    assert_ne!(seq_map_key("a", Some("b")), seq_map_key("a\u{0}b", None));
    assert_ne!(presence_key(Some("t"), None), presence_key(None, Some("t")));
    assert_ne!(presence_key(None, None), presence_key(Some(""), Some("")));
}

#[test]
fn worker_presence_collects_each_merge_event_and_names_task_and_branch() {
    let conn = mem();
    put(&conn, "merge_request", "m", Some("w1"), Some("t"), json!({"branch": "b"}));
    put(&conn, "merge_done", "m", Some("w1"), Some("t"), json!({"branch": "b"}));
    put(&conn, "merge_done", "m", Some("w1"), None, json!({}));
    put(&conn, "merge_rejected", "m", Some("w2"), None, json!({}));
    put(&conn, "merge_done", "m", None, Some("t"), json!({"branch": "b"}));
    let map = worker_event_presence(&conn).unwrap();
    assert_eq!(map.len(), 2);
    let w1 = &map["w1"];
    assert!(w1.has_merge_request && !w1.has_merge_rejected);
    assert_eq!(w1.merge_done_keys, HashSet::from([presence_key(Some("t"), Some("b")), presence_key(None, None)]));
    assert!(map["w2"].has_merge_rejected && map["w2"].merge_done_keys.is_empty() && !map["w2"].has_merge_request);
}

#[test]
fn a_non_text_branch_adds_no_merge_done_key_and_never_aliases_a_branchless_row() {
    let conn = mem();
    put(&conn, "merge_done", "m", Some("w"), Some("t"), json!({"branch": 5}));
    assert!(worker_event_presence(&conn).unwrap()["w"].merge_done_keys.is_empty(), "no key, not the branchless one");
    put(&conn, "merge_request", "m", Some("w"), Some("t"), json!({"branch": 5}));
    assert!(worker_event_presence(&conn).unwrap()["w"].has_merge_request, "the flag does not depend on the branch");
    put(&conn, "merge_done", "m", Some("w"), Some("t"), json!({}));
    assert_eq!(worker_event_presence(&conn).unwrap()["w"].merge_done_keys, HashSet::from([presence_key(Some("t"), None)]));
}

#[test]
fn failed_successor_ids_and_retained_branches_are_distinct_and_skip_the_unnamed() {
    let conn = mem();
    for id in ["s1", "s1", "s2"] {
        put(&conn, "recycle_failed", "m", None, None, json!({"failedSuccessorId": id}));
    }
    put(&conn, "recycle_failed", "m", None, None, json!({}));
    put(&conn, "other", "m", None, None, json!({"failedSuccessorId": "s3"}));
    assert_eq!(failed_recycle_successor_ids(&conn).unwrap(), HashSet::from(["s1".to_owned(), "s2".to_owned()]));
    for (kind, branch) in [
        ("batch_merge_branch_retained", json!("a")),
        ("merge_branch_retained", json!("a")),
        ("merge_branch_retained", json!("")),
        ("merge_branch_retained", json!(7)),
    ] {
        put(&conn, kind, "m", None, None, json!({"branch": branch}));
    }
    put(&conn, "merge_branch_retained", "m", None, None, json!({}));
    put(&conn, "other", "m", None, None, json!({"branch": "z"}));
    assert_eq!(retained_branches(&conn).unwrap(), ["a"]);
}

#[test]
fn the_ever_recorded_set_is_distinct_and_the_retirement_epoch_is_compared_by_seq() {
    let conn = mem();
    put(&conn, "worker_retired", "m", Some("w"), None, json!({}));
    put(&conn, "worker_retired", "m", Some("w"), None, json!({}));
    put(&conn, "worker_retired", "m", None, None, json!({}));
    assert_eq!(worker_ids_with_kind(&conn, &strings(&["worker_retired"])).unwrap(), ["w"]);
    assert!(worker_ids_with_kind(&conn, &[]).unwrap().is_empty());
    assert!(is_worker_retirement_active(&conn, "w").unwrap());
    put(&conn, "worker_retirement_lifted", "m", Some("w"), None, json!({}));
    assert!(!is_worker_retirement_active(&conn, "w").unwrap(), "lifted after the latest retirement");
    put(&conn, "worker_retired", "m", Some("w"), None, json!({}));
    assert!(is_worker_retirement_active(&conn, "w").unwrap(), "a new retirement epoch");
    assert!(!is_worker_retirement_active(&conn, "never").unwrap());
}

#[test]
fn the_dispatcher_is_the_manager_that_filed_the_spawn_event() {
    let conn = mem();
    put(&conn, "spawn_worker", "mgr", Some("w1"), None, json!({}));
    put(&conn, "spawn_worker", "mgr2", Some("w2"), None, json!({}));
    put(&conn, "other", "mgr3", Some("w3"), None, json!({}));
    let found = dispatcher_session_ids(&conn, &strings(&["w1", "w2", "w3", "w4"])).unwrap();
    assert_eq!(found, HashMap::from([("w1".to_owned(), "mgr".to_owned()), ("w2".to_owned(), "mgr2".to_owned())]));
    assert!(dispatcher_session_ids(&conn, &[]).unwrap().is_empty());
}

#[test]
fn the_gate_op_events_are_found_by_op_id_oldest_first() {
    let conn = mem();
    let first = put(&conn, "build_gate", "m", None, None, json!({"opId": "o1"}));
    put(&conn, "build_gate", "m", None, None, json!({"opId": "o2"}));
    let last = put(&conn, "deploy", "m", None, None, json!({"opId": "o1"}));
    let found = gate_op_events(&conn, "o1").unwrap();
    assert_eq!(ids(&found), ["build_gate", "deploy"]);
    assert!(first < last);
}
