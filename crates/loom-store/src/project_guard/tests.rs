use super::*;
use crate::testing::{count, insert_agent_row, insert_project, insert_row, insert_session_row, mem};

fn guard(action: ProjectAction) -> Guard {
    Guard { action, gate_busy: false, confirm: Confirm::NotAsked }
}

fn purge(gate_busy: bool, name: Option<&str>) -> Guard {
    Guard { action: ProjectAction::Purge, gate_busy, confirm: Confirm::Name(name.map(str::to_owned)) }
}

fn refusal(conn: &Connection, id: &str, g: &Guard) -> Option<Refusal> {
    check(conn, id, g).unwrap().err()
}

fn archive_it(conn: &Connection, id: &str) {
    conn.execute("UPDATE projects SET archived_at = '2026-01-02T00:00:00.000Z' WHERE id = ?", [id]).unwrap();
}

fn live_session(conn: &Connection, project: &str, state: &str) {
    insert_agent_row(conn, project, "a1");
    insert_row(conn, "sessions", &[("id", "s1"), ("project_id", project), ("agent_id", "a1"), ("process_state", state)]);
}

#[test]
fn an_unknown_project_is_not_found_for_every_action() {
    let conn = mem();
    for action in [ProjectAction::Archive, ProjectAction::Delete, ProjectAction::Purge] {
        assert_eq!(refusal(&conn, "nope", &guard(action)), Some(Refusal::NotFound));
    }
}

#[test]
fn the_refusals_come_in_the_order_the_routes_answer_them() {
    let conn = mem();
    insert_project(&conn, "p");
    conn.execute("UPDATE projects SET reserved = 1 WHERE id = 'p'", []).unwrap();
    live_session(&conn, "p", "live");
    assert_eq!(refusal(&conn, "p", &purge(true, Some("wrong"))), Some(Refusal::Reserved), "reserved beats every later refusal");
    conn.execute("UPDATE projects SET reserved = 0 WHERE id = 'p'", []).unwrap();
    assert_eq!(refusal(&conn, "p", &purge(true, Some("wrong"))), Some(Refusal::NotArchived), "not archived beats live, gate and name");
    archive_it(&conn, "p");
    assert_eq!(refusal(&conn, "p", &purge(true, Some("wrong"))), Some(Refusal::Live(1)), "live beats gate and name");
    conn.execute("UPDATE sessions SET process_state = 'exited'", []).unwrap();
    assert_eq!(refusal(&conn, "p", &purge(true, Some("wrong"))), Some(Refusal::GateBusy), "gate beats name");
    assert_eq!(refusal(&conn, "p", &purge(false, Some("wrong"))), Some(Refusal::NameMismatch));
    assert_eq!(refusal(&conn, "p", &purge(false, None)), Some(Refusal::NameMismatch), "a name that is not a string never matches");
    assert_eq!(refusal(&conn, "p", &purge(false, Some("p"))), None);
}

#[test]
fn a_starting_session_counts_as_live_and_the_count_is_reported() {
    let conn = mem();
    insert_project(&conn, "p");
    live_session(&conn, "p", "starting");
    assert_eq!(refusal(&conn, "p", &guard(ProjectAction::Archive)), Some(Refusal::Live(1)));
    assert_eq!(refusal(&conn, "p", &guard(ProjectAction::Delete)), Some(Refusal::Live(1)));
}

#[test]
fn archive_ignores_the_gate_and_works_on_an_already_archived_project() {
    let conn = mem();
    insert_project(&conn, "p");
    let busy = Guard { gate_busy: true, ..guard(ProjectAction::Archive) };
    assert_eq!(refusal(&conn, "p", &busy), None);
    archive_it(&conn, "p");
    assert_eq!(refusal(&conn, "p", &busy), None);
    assert_eq!(refusal(&conn, "p", &Guard { gate_busy: true, ..guard(ProjectAction::Delete) }), Some(Refusal::GateBusy));
}

#[test]
fn delete_needs_no_archive_but_purge_does() {
    let conn = mem();
    insert_project(&conn, "p");
    assert_eq!(refusal(&conn, "p", &guard(ProjectAction::Delete)), None);
    assert_eq!(refusal(&conn, "p", &purge(false, Some("p"))), Some(Refusal::NotArchived));
}

#[tokio::test]
async fn act_applies_nothing_when_the_second_check_refuses() {
    let (store, _dir) = crate::testing::booted("guard-act").await;
    store
        .call(|c| {
            insert_project(c, "p");
            Ok(())
        })
        .await
        .unwrap();
    store
        .call(|c| {
            archive_it(c, "p");
            Ok(())
        })
        .await
        .unwrap();
    let out = store.project_act("p".into(), purge(false, Some("renamed"))).await.unwrap();
    assert_eq!(out, Acted::Refused(Refusal::NameMismatch));
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM projects WHERE id = 'p'"))).await.unwrap(), 1);
    let out = store.project_act("p".into(), purge(false, Some("p"))).await.unwrap();
    assert!(matches!(out, Acted::Deleted(_)));
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM projects WHERE id = 'p'"))).await.unwrap(), 0);
}

#[tokio::test]
async fn act_archive_sets_the_stamp_and_keeps_every_row() {
    let (store, _dir) = crate::testing::booted("guard-archive").await;
    store
        .call(|c| {
            insert_project(c, "p");
            Ok(())
        })
        .await
        .unwrap();
    store
        .call(|c| {
            insert_row(c, "tasks", &[("project_id", "p")]);
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(store.project_act("p".into(), guard(ProjectAction::Archive)).await.unwrap(), Acted::Archived);
    let kept = store.project_get("p".into()).await.unwrap().unwrap();
    assert!(kept.archived_at.is_some());
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM tasks WHERE project_id = 'p'"))).await.unwrap(), 1);
}

#[test]
fn the_preview_names_fifteen_kinds_in_order_and_counts_only_this_project() {
    let conn = mem();
    for p in ["p", "q"] {
        insert_project(&conn, p);
    }
    conn.pragma_update(None, "foreign_keys", false).unwrap();
    insert_agent_row(&conn, "p", "a1");
    insert_agent_row(&conn, "q", "a2");
    insert_session_row(&conn, "p", "a1", "s1");
    insert_session_row(&conn, "q", "a2", "s2");
    conn.execute("UPDATE sessions SET worktree_path = '/w' WHERE id = 's1'", []).unwrap();
    for (table, set) in [
        ("tasks", vec![("project_id", "p")]),
        ("tasks", vec![("project_id", "q")]),
        ("runs", vec![("project_id", "p"), ("agent_id", "a1")]),
        ("api_keys", vec![("project_id", "p")]),
        ("project_memory", vec![("project_id", "p")]),
        ("questions", vec![("project_id", "p")]),
        ("schedules", vec![("agent_id", "a1")]),
        ("event_triggers", vec![("project_id", "p")]),
        ("webhook_endpoints", vec![("id", "w1"), ("agent_id", "a1")]),
        ("project_links", vec![("project_a_id", "p"), ("project_b_id", "q")]),
        ("orchestration_events", vec![("manager_session_id", "s1"), ("kind", "deploy")]),
        ("connections", vec![("project_id", "p")]),
    ] {
        insert_row(&conn, table, &set);
    }
    let preview = purge_preview(&conn, "p").unwrap();
    let kinds: Vec<_> = preview.iter().map(|(k, _)| *k).collect();
    assert_eq!(
        kinds,
        [
            "agents",
            "sessions",
            "worktree rows",
            "tasks",
            "orchestration events",
            "schedules",
            "runs",
            "api keys",
            "memory notes",
            "event triggers",
            "webhook endpoints",
            "poll jobs",
            "questions",
            "connections",
            "project links"
        ]
    );
    let counts: Vec<_> = preview.iter().map(|(_, n)| *n).collect();
    assert_eq!(counts, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1], "one of each, nothing of q's");
}
