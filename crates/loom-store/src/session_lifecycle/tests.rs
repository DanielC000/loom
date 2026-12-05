use loom_contract::agent::CodexProvider;
use serde_json::json;

use super::*;
use crate::commondir::tests::barrier;
use crate::sessions;
use crate::testing::{booted, count, insert_row, mem, sample_session, seed_session, session_column};

const NO_WRITE: &str = "CREATE TRIGGER no_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";

fn parent(conn: &Connection) {
    crate::testing::insert_project(conn, "p");
    crate::testing::insert_agent_row(conn, "p", "a");
}

fn read(conn: &Connection, id: &str) -> Session {
    sessions::query(conn, "id = ?", [id]).unwrap().remove(0)
}

#[test]
fn an_inserted_session_reads_back_as_written_with_the_defaults_the_ts_insert_applies() {
    let conn = mem();
    parent(&conn);
    let mut full = sample_session("full");
    full.title = Some("t".into());
    full.role = Some("worker".into());
    full.skills = Some(vec!["a".into(), "b".into()]);
    full.connections = vec!["c1".into()];
    full.capabilities = vec![json!({"id": "x"})];
    full.harness = Some("codex".into());
    full.codex_provider = Some(CodexProvider { id: "pin".into(), base_url: None, connection_id: Some("c1".into()) });
    full.gen = 3;
    full.browser_testing = true;
    full.scheduled_spawn = true;
    full.forced_plain = Some(false);
    full.ctx_input_tokens = Some(5);
    insert_session(&conn, &full).unwrap();
    assert_eq!(serde_json::to_value(read(&conn, "full")).unwrap(), serde_json::to_value(&full).unwrap());

    let mut plain = sample_session("plain");
    plain.skills = Some(vec![]);
    insert_session(&conn, &plain).unwrap();
    assert_eq!(session_column(&conn, "plain", "skills"), None, "an empty subset is stored as NULL, never as []");
    assert_eq!(session_column(&conn, "plain", "connections").as_deref(), Some("[]"));
    assert_eq!(session_column(&conn, "plain", "capabilities").as_deref(), Some("[]"));
    assert_eq!(read(&conn, "plain").skills, None);
}

#[test]
fn forced_plain_binds_as_a_tri_state() {
    let conn = mem();
    parent(&conn);
    for (id, value, stored) in [("n", None, None), ("f", Some(false), Some("0")), ("t", Some(true), Some("1"))] {
        let mut s = sample_session(id);
        s.forced_plain = value;
        insert_session(&conn, &s).unwrap();
        assert_eq!(session_column(&conn, id, "forced_plain").as_deref(), stored, "{id}");
        assert_eq!(read(&conn, id).forced_plain, value);
    }
}

fn agent_with_profile_provider(conn: &Connection, provider: Option<&str>) {
    crate::testing::insert_project(conn, "p");
    let mut profile = vec![("id", "prof"), ("name", "prof")];
    if let Some(p) = provider {
        profile.push(("codex_provider", p));
    }
    insert_row(conn, "profiles", &profile);
    insert_row(conn, "agents", &[("id", "a"), ("project_id", "p"), ("name", "a"), ("profile_id", "prof")]);
}

#[test]
fn a_codex_session_pins_its_agents_profile_endpoint_and_nothing_else_does() {
    let conn = mem();
    agent_with_profile_provider(&conn, Some(r#"{"id":"prof-pin"}"#));
    let provider = |id: &str, harness: Option<&str>, explicit: Option<&str>| {
        let mut s = sample_session(id);
        s.harness = harness.map(String::from);
        s.codex_provider = explicit.map(|e| CodexProvider { id: e.into(), base_url: None, connection_id: None });
        insert_session(&conn, &s).unwrap();
        read(&conn, id).codex_provider.map(|p| p.id)
    };
    assert_eq!(provider("codex", Some("codex"), None).as_deref(), Some("prof-pin"));
    assert_eq!(provider("explicit", Some("codex"), Some("carried")).as_deref(), Some("carried"));
    assert_eq!(provider("claude", Some("claude"), None), None, "a non-codex row never pins the profile's endpoint");
    assert_eq!(provider("unset", None, None), None);
}

#[test]
fn an_unresolvable_profile_pins_nothing_instead_of_failing_the_insert() {
    let conn = mem();
    agent_with_profile_provider(&conn, None);
    let mut s = sample_session("s");
    s.harness = Some("codex".into());
    insert_session(&conn, &s).unwrap();
    assert_eq!(read(&conn, "s").codex_provider, None);
    conn.execute("UPDATE agents SET profile_id = NULL", []).unwrap();
    let mut s = sample_session("s2");
    s.harness = Some("codex".into());
    insert_session(&conn, &s).unwrap();
    assert_eq!(read(&conn, "s2").codex_provider, None);
}

fn with_children(conn: &Connection, id: &str) {
    seed_session(conn, id, &[]);
    insert_row(conn, "wakes", &[("id", &format!("w-{id}")), ("session_id", id)]);
    insert_row(conn, "mcp_call_log", &[("session_id", id)]);
    insert_row(conn, "questions", &[("id", &format!("q-{id}")), ("session_id", id), ("project_id", "p")]);
    insert_row(conn, "app_meta", &[("key", &format!("board_read:{id}:x")), ("value", "v")]);
}

fn children(conn: &Connection, id: &str) -> i64 {
    ["wakes", "mcp_call_log", "questions"]
        .iter()
        .map(|t| count(conn, &format!("SELECT count(*) FROM {t} WHERE session_id = '{id}'")))
        .sum::<i64>()
        + count(conn, &format!("SELECT count(*) FROM app_meta WHERE key LIKE 'board_read:{id}:%'"))
}

#[test]
fn deleting_a_session_removes_it_with_its_whole_cascade_and_leaves_the_others() {
    let conn = mem();
    with_children(&conn, "gone");
    with_children(&conn, "kept");
    let out = delete_session(&conn, "gone").unwrap();
    assert_eq!(out, SessionDeleted { deleted: true, questions_deleted: true });
    assert_eq!((count(&conn, "SELECT count(*) FROM sessions WHERE id = 'gone'"), children(&conn, "gone")), (0, 0));
    assert_eq!((count(&conn, "SELECT count(*) FROM sessions WHERE id = 'kept'"), children(&conn, "kept")), (1, 4));
    assert_eq!(delete_session(&conn, "gone").unwrap(), SessionDeleted { deleted: false, questions_deleted: false });
}

#[test]
fn a_failed_session_delete_rolls_the_cascade_back() {
    let conn = mem();
    with_children(&conn, "s");
    conn.execute_batch("CREATE TRIGGER no_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(delete_session(&conn, "s").is_err());
    assert_eq!((count(&conn, "SELECT count(*) FROM sessions"), children(&conn, "s")), (1, 4), "no cascade row went without the session");
}

#[test]
fn the_first_ready_stamp_is_kept_by_every_later_call() {
    let conn = mem();
    seed_session(&conn, "s", &[("reached_ready_at", "first")]);
    seed_session(&conn, "fresh", &[]);
    assert!(!set_reached_ready(&conn, "s").unwrap());
    assert_eq!(session_column(&conn, "s", "reached_ready_at").as_deref(), Some("first"));
    assert!(set_reached_ready(&conn, "fresh").unwrap());
    assert!(!set_reached_ready(&conn, "fresh").unwrap());
    assert!(!set_reached_ready(&conn, "nope").unwrap());
}

#[tokio::test]
async fn of_several_simultaneous_ready_calls_exactly_one_stamps() {
    const CALLS: usize = 6;
    let (store, _home) = booted("ready-first").await;
    store
        .call(|c| {
            seed_session(c, "s", &[]);
            Ok(())
        })
        .await
        .unwrap();
    let gate = barrier(CALLS);
    let tasks: Vec<_> = (0..CALLS)
        .map(|_| {
            let (store, gate) = (store.clone(), gate.clone());
            tokio::spawn(async move {
                gate.wait().await;
                store.session_set_reached_ready("s".into()).await.unwrap()
            })
        })
        .collect();
    let mut stamped = 0;
    for t in tasks {
        stamped += usize::from(t.await.unwrap());
    }
    assert_eq!(stamped, 1);
}

#[test]
fn a_state_write_reports_the_inbox_changing_only_when_the_value_moved() {
    let conn = mem();
    seed_session(&conn, "s", &[("process_state", "exited"), ("resumability", "unknown")]);
    let moved = LifecycleWrite { row_found: true, inbox_changed: true };
    let same = LifecycleWrite { row_found: true, inbox_changed: false };
    assert_eq!(set_process_state(&conn, "s", "live").unwrap(), moved);
    assert_eq!(set_process_state(&conn, "s", "live").unwrap(), same);
    assert_eq!(set_resumability(&conn, "s", "dead").unwrap(), moved);
    assert_eq!(set_resumability(&conn, "s", "dead").unwrap(), same);
    assert_eq!(set_engine_session_id(&conn, "s", "e1").unwrap(), moved);
    assert_eq!(set_engine_session_id(&conn, "s", "e2").unwrap(), same, "already resumable");
    assert_eq!(session_column(&conn, "s", "engine_session_id").as_deref(), Some("e2"));
    let missing = LifecycleWrite { row_found: false, inbox_changed: false };
    assert_eq!(set_process_state(&conn, "nope", "live").unwrap(), missing);
    assert_eq!(set_resumability(&conn, "nope", "dead").unwrap(), missing);
    assert_eq!(set_engine_session_id(&conn, "nope", "e").unwrap(), missing);
}

#[tokio::test]
async fn of_several_simultaneous_state_writes_exactly_one_sees_the_value_move() {
    const CALLS: usize = 6;
    let (store, _home) = booted("state-prior").await;
    store
        .call(|c| {
            seed_session(c, "s", &[("process_state", "exited")]);
            Ok(())
        })
        .await
        .unwrap();
    let gate = barrier(CALLS);
    let tasks: Vec<_> = (0..CALLS)
        .map(|_| {
            let (store, gate) = (store.clone(), gate.clone());
            tokio::spawn(async move {
                gate.wait().await;
                store.session_set_process_state("s".into(), "live".into()).await.unwrap().inbox_changed
            })
        })
        .collect();
    let mut moved = 0;
    for t in tasks {
        moved += usize::from(t.await.unwrap());
    }
    assert_eq!(moved, 1, "the prior read and the write are one closure, so only the first sees exited");
}

#[test]
fn a_state_write_that_fails_reports_nothing_and_changes_nothing() {
    let conn = mem();
    seed_session(&conn, "s", &[("process_state", "exited")]);
    conn.execute_batch(NO_WRITE).unwrap();
    assert!(set_process_state(&conn, "s", "live").is_err());
    assert!(set_resumability(&conn, "s", "dead").is_err());
    assert_eq!(session_column(&conn, "s", "process_state").as_deref(), Some("exited"));
    assert!(conn.is_autocommit(), "the transaction is closed on the error path");
}

#[test]
fn restoring_live_is_a_process_state_write_and_clearing_the_engine_id_resets_resumability() {
    let conn = mem();
    seed_session(&conn, "s", &[("process_state", "exited"), ("engine_session_id", "e"), ("resumability", "resumable")]);
    assert!(clear_engine_session_id(&conn, "s").unwrap());
    assert_eq!(
        (session_column(&conn, "s", "engine_session_id"), session_column(&conn, "s", "resumability").as_deref()),
        (None, Some("unknown"))
    );
    assert!(!clear_engine_session_id(&conn, "nope").unwrap());
}

#[test]
fn a_harness_change_drops_the_engine_id_of_the_old_harness() {
    let conn = mem();
    seed_session(&conn, "s", &[("harness", "codex"), ("engine_session_id", "e")]);
    assert!(set_session_harness(&conn, "s", Some("claude")).unwrap());
    assert_eq!((session_column(&conn, "s", "harness").as_deref(), session_column(&conn, "s", "engine_session_id")), (Some("claude"), None));
    assert!(set_session_harness(&conn, "s", None).unwrap());
    assert_eq!(session_column(&conn, "s", "harness"), None);
}

fn restamp() -> CutBaseRestamp {
    CutBaseRestamp {
        task_id: Some("t".into()),
        project_id: "p".into(),
        repo_key: "primary".into(),
        branch: "loom/x".into(),
        old_cut_base_sha: None,
        branch_extra_count: 2,
    }
}

#[test]
fn a_cut_base_restamp_writes_the_sha_and_its_audit_event_together() {
    let conn = mem();
    seed_session(&conn, "s", &[("cut_base_sha", "old")]);
    assert!(set_session_cut_base_sha(&conn, "s", "new", "actor", &restamp()).unwrap());
    assert_eq!(session_column(&conn, "s", "cut_base_sha").as_deref(), Some("new"));
    let events = crate::events::recorded(&conn);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "actor");
    assert_eq!(
        serde_json::to_string(&events[0].1).unwrap(),
        r#"{"sessionId":"s","newCutBaseSha":"new","taskId":"t","projectId":"p","repoKey":"primary","branch":"loom/x","oldCutBaseSha":null,"branchExtraCount":2}"#
    );
    assert!(!set_session_cut_base_sha(&conn, "nope", "new", "actor", &restamp()).unwrap());
    assert_eq!(crate::events::recorded(&conn).len(), 1, "no row, no audit event");
}

#[test]
fn a_cut_base_restamp_whose_event_fails_leaves_the_old_sha() {
    let conn = mem();
    seed_session(&conn, "s", &[("cut_base_sha", "old")]);
    conn.execute_batch("CREATE TRIGGER no_events BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(set_session_cut_base_sha(&conn, "s", "new", "actor", &restamp()).is_err());
    assert_eq!(session_column(&conn, "s", "cut_base_sha").as_deref(), Some("old"));
}

fn retirement() -> RetirementEvent {
    RetirementEvent {
        manager_session_id: "mgr".into(),
        worker_session_id: "s".into(),
        kind: "recycle_successor_retired".into(),
        detail: json!({"sessionId": "s"}),
    }
}

#[test]
fn a_retired_recycle_successor_is_archived_dead_and_marked_at_once() {
    let conn = mem();
    seed_session(&conn, "s", &[("resumability", "resumable")]);
    insert_row(&conn, "app_meta", &[("key", "board_read:s:1"), ("value", "v")]);
    assert!(!crate::events::has_worker_event_kind(&conn, "s", "recycle_successor_retired").unwrap());
    assert_eq!(archive_dead_recycle_successor(&conn, "s", &retirement()).unwrap(), Retirement { archived: true, inbox_changed: true });
    assert!(session_column(&conn, "s", "archived_at").is_some());
    assert_eq!(session_column(&conn, "s", "resumability").as_deref(), Some("dead"));
    assert_eq!(count(&conn, "SELECT count(*) FROM app_meta WHERE key LIKE 'board_read:s:%'"), 0);
    assert_eq!(crate::events::recorded(&conn), [("mgr".to_owned(), json!({"sessionId": "s"}))]);
    assert!(
        crate::events::has_worker_event_kind(&conn, "s", "recycle_successor_retired").unwrap(),
        "the marker is findable by kind and successor id, which is how resume refuses a retired successor"
    );
    assert!(!crate::events::has_worker_event_kind(&conn, "other", "recycle_successor_retired").unwrap());
    assert!(!crate::events::has_worker_event_kind(&conn, "s", "another_kind").unwrap());
    assert_eq!(
        archive_dead_recycle_successor(&conn, "s", &retirement()).unwrap(),
        Retirement { archived: true, inbox_changed: false },
        "a successor already dead does not move the inbox"
    );
    assert_eq!(archive_dead_recycle_successor(&conn, "nope", &retirement()).unwrap(), Retirement { archived: false, inbox_changed: false });
}

#[test]
fn a_retirement_whose_marker_fails_leaves_the_session_live_on_the_rail() {
    let conn = mem();
    seed_session(&conn, "s", &[("resumability", "resumable")]);
    conn.execute_batch("CREATE TRIGGER no_events BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(archive_dead_recycle_successor(&conn, "s", &retirement()).is_err());
    assert_eq!(
        (session_column(&conn, "s", "archived_at"), session_column(&conn, "s", "resumability").as_deref()),
        (None, Some("resumable"))
    );
}
