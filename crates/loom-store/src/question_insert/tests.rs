use super::*;
use crate::question_attachments::ImageDimensions;
use crate::testing::{insert_agent_row, insert_session_row, mem, seed_session};

fn question(id: &str, session: &str, kind: &str, created_at: &str) -> NewQuestion {
    NewQuestion {
        id: id.into(),
        session_id: session.into(),
        filed_by_session_id: session.into(),
        project_id: "p".into(),
        kind: kind.into(),
        title: "t".into(),
        body: "b".into(),
        options_json: None,
        recommendation: None,
        task_id: None,
        permission_action: None,
        permission_scope: None,
        permission_expires_at: None,
        credential_env_var: None,
        provision_target_json: None,
        fulfillment_target_json: None,
        state: if kind == "notice" { "notice" } else { "pending" }.into(),
        created_at: created_at.into(),
        answered_at: (kind == "notice").then(|| created_at.into()),
        attachments: Vec::new(),
    }
}

#[test]
fn a_filed_request_reads_back_with_its_ask_time_columns_and_empty_answer_columns() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    let mut q = question("q", "s", "permission", "2026-01-01T00:00:00.000Z");
    q.options_json = Some(r#"["a"]"#.into());
    q.permission_action = Some("deploy".into());
    insert(&conn, &q).unwrap();
    let row: (String, String, String, Option<String>, Option<String>, Option<String>, String) = conn
        .query_row(
            "SELECT filed_by_session_id, type, state, options_json, permission_action, answered_at, created_at FROM questions WHERE id = 'q'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .unwrap();
    assert_eq!(
        row,
        (
            "s".into(),
            "permission".into(),
            "pending".into(),
            Some(r#"["a"]"#.into()),
            Some("deploy".into()),
            None,
            "2026-01-01T00:00:00.000Z".into()
        )
    );
}

#[test]
fn a_duplicate_id_is_an_error_and_files_nothing_more() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    insert(&conn, &question("q", "s", "decision", "t")).unwrap();
    let mut again = question("q", "s", "notice", "later");
    again.title = "second".into();
    assert!(insert(&conn, &again).is_err());
    let rows: Vec<(String, String, String)> = conn
        .prepare("SELECT id, title, type FROM questions")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(rows, [("q".to_owned(), "t".to_owned(), "decision".to_owned())], "the first row is untouched and nothing was added");
}

#[test]
fn the_notice_count_is_per_agent_lineage_notices_at_or_after_the_cutoff_in_any_state() {
    let conn = mem();
    seed_session(&conn, "old", &[]);
    seed_session(&conn, "new", &[]);
    insert_agent_row(&conn, "p", "b");
    insert_session_row(&conn, "p", "b", "other");
    let cutoff = "2026-01-01T01:00:00.000Z";
    insert(&conn, &question("before", "old", "notice", "2026-01-01T00:59:59.999Z")).unwrap();
    insert(&conn, &question("at-cutoff", "old", "notice", cutoff)).unwrap();
    insert(&conn, &question("successor", "new", "notice", "2026-01-01T01:30:00.000Z")).unwrap();
    insert(&conn, &question("not-a-notice", "old", "decision", "2026-01-01T01:30:00.000Z")).unwrap();
    insert(&conn, &question("another-agent", "other", "notice", "2026-01-01T01:30:00.000Z")).unwrap();
    conn.execute("UPDATE questions SET state = 'consumed' WHERE id = 'successor'", []).unwrap();
    let agent: String = conn.query_row("SELECT agent_id FROM sessions WHERE id = 'old'", [], |r| r.get(0)).unwrap();
    assert_eq!(
        count_recent_notices(&conn, &agent, cutoff).unwrap(),
        2,
        "the cutoff itself counts, a consumed notice counts, another agent's does not"
    );
}

fn filed_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM questions", [], |r| r.get(0)).unwrap()
}

fn cap(limit: f64) -> NoticeCap {
    NoticeCap { agent_id: "a".into(), since: "2026-01-01T00:00:00.000Z".into(), limit }
}

#[test]
fn a_superseded_asker_is_refused_inside_the_filing_and_nothing_is_filed() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    assert_eq!(file(&conn, &question("q1", "s", "decision", "t"), None).unwrap(), Filing::Filed { carve_out: None });
    seed_session(&conn, "next", &[("recycled_from", "s")]);
    assert_eq!(file(&conn, &question("q2", "s", "decision", "t"), None).unwrap(), Filing::Superseded);
    assert_eq!(filed_count(&conn), 1, "the refused ask was not filed");
}

fn settle_alert(conn: &Connection) {
    conn.execute(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq)
         VALUES ('alert', 't', 's', 'recycle_fleet_unresolved', '{\"deadSuccessorId\":\"next\",\"reason\":\"timeout\"}', 9001)",
        [],
    )
    .unwrap();
}

#[test]
fn a_caller_in_the_unresolved_settle_window_is_admitted_with_its_successor_named_until_that_successor_is_ready() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    seed_session(&conn, "next", &[("recycled_from", "s")]);
    settle_alert(&conn);
    let admitted = file(&conn, &question("q1", "s", "decision", "t"), None).unwrap();
    assert_eq!(admitted, Filing::Filed { carve_out: Some("next".into()) });
    conn.execute("UPDATE sessions SET reached_ready_at = 't' WHERE id = 'next'", []).unwrap();
    assert_eq!(
        file(&conn, &question("q2", "s", "decision", "t"), None).unwrap(),
        Filing::Superseded,
        "a ready successor closes the window"
    );
    assert_eq!(filed_count(&conn), 1);
}

#[test]
fn a_notice_is_refused_in_the_filing_once_the_cap_is_reached_and_not_before() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    let at = "2026-01-01T01:00:00.000Z";
    let filed = Filing::Filed { carve_out: None };
    assert_eq!(file(&conn, &question("n1", "s", "notice", at), Some(&cap(2.0))).unwrap(), filed);
    assert_eq!(file(&conn, &question("n2", "s", "notice", at), Some(&cap(2.0))).unwrap(), filed);
    assert_eq!(file(&conn, &question("n3", "s", "notice", at), Some(&cap(2.0))).unwrap(), Filing::NoticeCapReached { recent: 2 });
    assert_eq!(filed_count(&conn), 2);
}

#[test]
fn attachments_are_stored_as_the_column_text_ts_writes_and_none_stores_null() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    let mut with = question("with", "s", "decision", "t");
    with.attachments = vec![StoredAttachment {
        id: "0".into(),
        label: "a.png".into(),
        kind: "image".into(),
        size_bytes: 12,
        image_dimensions: Some(ImageDimensions { width: 2, height: 3 }),
        stored_filename: "0-a.png".into(),
        original_path: "/x/a.png".into(),
        opened_at: None,
    }];
    insert(&conn, &with).unwrap();
    insert(&conn, &question("without", "s", "decision", "t")).unwrap();
    let column =
        |id: &str| -> Option<String> { conn.query_row("SELECT attachments_json FROM questions WHERE id = ?", [id], |r| r.get(0)).unwrap() };
    assert_eq!(
        column("with").as_deref(),
        Some(
            r#"[{"id":"0","label":"a.png","kind":"image","sizeBytes":12,"imageDimensions":{"width":2,"height":3},"storedFilename":"0-a.png","originalPath":"/x/a.png","openedAt":null}]"#
        )
    );
    assert_eq!(column("without"), None);
    assert_eq!(crate::question_attachments::record(&conn, "with", "0").unwrap().as_ref(), with.attachments.first());
}
