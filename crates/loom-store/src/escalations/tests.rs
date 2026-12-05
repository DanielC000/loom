use serde_json::json;

use super::*;
use crate::events::{append, NewEvent};
use crate::testing::{insert_project, insert_row, mem};

fn put(conn: &Connection, kind: &str, task: Option<&str>, detail: Value) -> i64 {
    append(conn, &NewEvent { manager_session_id: "m", kind, detail, task_id: task, ..Default::default() }).unwrap()
}

fn card(conn: &Connection, id: &str, project: &str, column: &str) {
    insert_row(conn, "tasks", &[("id", id), ("project_id", project), ("column_key", column)]);
}

fn link(detail_project: &str, detail_task: &str) -> Value {
    json!({"destinationProjectId": detail_project, "destinationTaskId": detail_task})
}

#[test]
fn escalations_are_found_by_origin_or_by_platform_project_newest_first() {
    let conn = mem();
    put(&conn, "platform_escalate", None, json!({"originProjectId": "o1", "platformProjectId": "p1", "n": 1}));
    put(&conn, "platform_escalate", None, json!({"originProjectId": "o2", "platformProjectId": "p1", "n": 2}));
    put(&conn, "platform_escalate", None, json!({"originProjectId": "o1", "platformProjectId": "p2", "n": 3}));
    put(&conn, "something_else", None, json!({"originProjectId": "o1", "platformProjectId": "p1"}));
    let n = |events: Vec<OrchestrationEvent>| events.iter().map(|e| e.detail.as_ref().unwrap()["n"].as_i64().unwrap()).collect::<Vec<_>>();
    assert_eq!(n(for_origin_project(&conn, "o1").unwrap()), [3, 1]);
    assert_eq!(n(for_platform_project(&conn, "p1").unwrap()), [2, 1]);
    assert!(for_origin_project(&conn, "none").unwrap().is_empty());
}

#[test]
fn the_latest_link_wins_and_an_incomplete_or_missing_one_is_no_link() {
    let conn = mem();
    assert_eq!(find_triage(&conn, "e1").unwrap(), None);
    put(&conn, "escalation_triaged", Some("e1"), link("d1", "t1"));
    put(&conn, "escalation_triaged", Some("e1"), link("d2", "t2"));
    put(&conn, "escalation_triaged", Some("e2"), link("d1", ""));
    put(&conn, "escalation_triaged", Some("e3"), json!({"destinationProjectId": "d1"}));
    put(&conn, "escalation_triaged", Some("e4"), json!({}));
    put(&conn, "other_kind", Some("e5"), link("d1", "t1"));
    assert_eq!(
        find_triage(&conn, "e1").unwrap(),
        Some(TriageLink { destination_project_id: "d2".into(), destination_task_id: "t2".into() })
    );
    for none in ["e2", "e3", "e4", "e5"] {
        assert_eq!(find_triage(&conn, none).unwrap(), None, "{none}");
    }
    conn.execute("UPDATE orchestration_events SET detail_json = '{' WHERE task_id = 'e4'", []).unwrap();
    assert!(matches!(find_triage(&conn, "e4"), Err(StoreError::Json(_))), "a malformed detail throws, as JSON.parse does");
}

#[test]
fn the_bulk_links_take_the_latest_per_card_skip_terminal_cards_and_bound_the_open_ones() {
    let conn = mem();
    insert_project(&conn, "plat");
    insert_project(&conn, "other");
    for (id, project, column) in
        [("e1", "plat", "todo"), ("e2", "plat", "done"), ("e3", "plat", "todo"), ("e4", "plat", "todo"), ("e5", "other", "todo")]
    {
        card(&conn, id, project, column);
    }
    put(&conn, "escalation_triaged", Some("e1"), link("d1", "old"));
    put(&conn, "escalation_triaged", Some("e1"), link("d1", "new"));
    put(&conn, "escalation_triaged", Some("e2"), link("d2", "t"));
    put(&conn, "escalation_triaged", Some("e3"), json!({"destinationProjectId": "d3"}));
    put(&conn, "escalation_triaged", Some("e5"), link("d5", "t"));
    put(&conn, "escalation_triaged", Some("e4"), link("d4", "t"));
    let all = triage_links(&conn, "plat", None, 10).unwrap();
    let key =
        |l: &[TriagedEscalation]| l.iter().map(|t| (t.escalation_task_id.clone(), t.link.destination_task_id.clone())).collect::<Vec<_>>();
    assert_eq!(
        key(&all),
        [("e4".into(), "t".into()), ("e2".into(), "t".into()), ("e1".into(), "new".into())],
        "newest link first; the incomplete one and another project's are out"
    );
    assert_eq!(all[2].column_key, "todo");
    let open = triage_links(&conn, "plat", Some("done"), 10).unwrap();
    assert_eq!(key(&open), [("e4".into(), "t".into()), ("e1".into(), "new".into())]);
    assert_eq!(
        key(&triage_links(&conn, "plat", Some("done"), 1).unwrap()),
        [("e4".into(), "t".into())],
        "limit bounds the open population"
    );
}
