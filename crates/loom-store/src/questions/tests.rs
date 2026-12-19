use super::*;
use crate::testing::mem;

fn ids(rows: &[QuestionRow]) -> Vec<&str> {
    rows.iter().map(|q| q.id.as_str()).collect()
}

#[test]
fn a_null_binding_state_reads_as_none_and_an_unknown_id_as_absent() {
    let conn = mem();
    seed(&conn, "q", &[]);
    conn.execute("UPDATE questions SET provision_binding_state = NULL WHERE id = 'q'", []).unwrap();
    assert_eq!(get(&conn, "q").unwrap().unwrap().provision_binding_state, "none");
    assert_eq!(get(&conn, "nope").unwrap(), None);
}

#[test]
fn the_credential_size_exists_only_for_a_credential_row_with_a_blob_and_a_readable_structure() {
    let conn = mem();
    seed(&conn, "cred", &[("type", "credential"), ("secret_blob", "v1:a:b:c")]);
    seed(&conn, "empty", &[("type", "credential"), ("secret_blob", "")]);
    seed(&conn, "none", &[("type", "credential")]);
    seed(&conn, "decision", &[("secret_blob", "v1:a:b:c")]);
    let size = |id: &str| get(&conn, id).unwrap().unwrap().credential_byte_length(|_| Some(7));
    assert_eq!((size("cred"), size("empty"), size("none"), size("decision")), (Some(7), None, None, None));
    assert_eq!(get(&conn, "cred").unwrap().unwrap().credential_byte_length(|_| None), None, "a malformed blob reads as unknown");
}

#[test]
fn the_row_prints_no_blob() {
    let conn = mem();
    seed(&conn, "q", &[("type", "credential"), ("secret_blob", "v1:LEAK:LEAK:LEAK")]);
    assert!(!format!("{:?}", get(&conn, "q").unwrap().unwrap()).contains("LEAK"));
}

#[test]
fn the_session_read_is_newest_first_and_the_task_read_oldest_first() {
    let conn = mem();
    seed(&conn, "old", &[("created_at", "2026-01-01T00:00:00.000Z"), ("task_id", "t")]);
    seed(&conn, "new", &[("created_at", "2026-01-02T00:00:00.000Z"), ("task_id", "t")]);
    assert_eq!(ids(&for_session(&conn, "s").unwrap()), ["new", "old"]);
    assert_eq!(ids(&for_task(&conn, "p", "t").unwrap()), ["old", "new"]);
    assert!(for_task(&conn, "other-project", "t").unwrap().is_empty(), "a foreign project's question never surfaces");
}

#[test]
fn a_legacy_eight_char_task_link_matches_its_full_id_on_a_block_boundary_only() {
    let conn = mem();
    seed(&conn, "prefix", &[("task_id", "abcdef12")]);
    seed(&conn, "empty", &[("task_id", "")]);
    seed(&conn, "short", &[("task_id", "abc")]);
    seed(&conn, "near", &[("task_id", "abcdef1")]);
    seed(&conn, "long-boundary", &[("task_id", "abcdef12-0000")]);
    assert_eq!(ids(&for_task(&conn, "p", "abcdef12-0000-4000-8000-000000000000").unwrap()), ["prefix"]);
    assert_eq!(ids(&for_task(&conn, "p", "abcdef12").unwrap()), ["prefix"]);
}

#[test]
fn the_ssh_hold_lookups_compare_the_action_exactly_and_the_prefix_literally() {
    let conn = mem();
    seed(
        &conn,
        "a",
        &[("type", "permission"), ("permission_action", "ssh_exec connection=c ls"), ("created_at", "2026-01-02T00:00:00.000Z")],
    );
    seed(
        &conn,
        "b",
        &[("type", "permission"), ("permission_action", "ssh_exec connection=c ls"), ("created_at", "2026-01-01T00:00:00.000Z")],
    );
    seed(&conn, "answered", &[("type", "permission"), ("permission_action", "ssh_exec connection=c rm"), ("state", "answered")]);
    seed(&conn, "wild", &[("type", "permission"), ("permission_action", "ssh_exec connectionXc ls")]);
    assert_eq!(ids(&permission_by_action(&conn, "p", "ssh_exec connection=c ls").unwrap()), ["a", "b"]);
    assert_eq!(ids(&pending_permission_by_prefix(&conn, "p", "ssh_exec connection=c").unwrap()), ["b", "a"]);
    assert_eq!(ids(&pending_permission_by_prefix(&conn, "p", "ssh_exec connection%").unwrap()), Vec::<&str>::new());
}

#[test]
fn the_pending_task_reads_list_each_pending_link() {
    let conn = mem();
    seed(&conn, "a", &[("task_id", "t1")]);
    seed(&conn, "b", &[("task_id", "t1")]);
    seed(&conn, "c", &[("task_id", "t2"), ("state", "answered")]);
    seed(&conn, "d", &[]);
    assert_eq!(pending_task_ids(&conn, "p").unwrap(), ["t1"]);
    let mut with = pending_with_task_id(&conn, "p").unwrap();
    with.sort();
    assert_eq!(with, [("a".into(), "t1".into()), ("b".into(), "t1".into())]);
    assert!(has_pending_for_session(&conn, "s").unwrap());
    assert!(!has_pending_for_session(&conn, "nobody").unwrap());
}

#[test]
fn a_project_has_a_pending_request_whether_or_not_a_card_is_linked_and_only_while_it_is_pending() {
    let conn = mem();
    seed(&conn, "answered", &[("state", "answered")]);
    crate::testing::insert_project(&conn, "other");
    seed(&conn, "foreign", &[("project_id", "other")]);
    assert!(!has_pending_for_project(&conn, "p").unwrap(), "an answered request and another project's pending one are not this project's");
    seed(&conn, "unlinked", &[]);
    assert!(has_pending_for_project(&conn, "p").unwrap(), "an unlinked pending request counts: the gate is project-scoped");
    assert!(!has_pending_for_project(&conn, "nobody").unwrap());
}

#[test]
fn the_watchdog_scans_apply_their_own_clocks() {
    let conn = mem();
    seed(&conn, "p-old", &[("created_at", "2026-01-01T00:00:00.000Z")]);
    seed(&conn, "p-new", &[("created_at", "2026-03-01T00:00:00.000Z")]);
    seed(&conn, "p-esc", &[("created_at", "2026-01-01T00:00:00.000Z"), ("escalated_at", "x")]);
    seed(&conn, "a-old", &[("state", "answered"), ("answered_at", "2026-01-02T00:00:00.000Z")]);
    seed(&conn, "a-new", &[("state", "answered"), ("answered_at", "2026-03-02T00:00:00.000Z")]);
    seed(
        &conn,
        "hold",
        &[("state", "answered"), ("answered_at", "2026-01-01T00:00:00.000Z"), ("permission_action", "ssh_exec connection=c x")],
    );
    assert_eq!(ids(&stale_pending(&conn, "2026-02-01T00:00:00.000Z").unwrap()), ["p-old"]);
    assert_eq!(ids(&answered_stuck(&conn, "2026-02-01T00:00:00.000Z").unwrap()), ["a-old"]);
}

#[test]
fn the_attachment_sweep_takes_only_terminal_rows_past_the_cutoff() {
    let conn = mem();
    let cutoff = "2026-02-01T00:00:00.000Z";
    seed(&conn, "consumed", &[("state", "consumed"), ("consumed_at", "2026-01-01T00:00:00.000Z"), ("attachments_json", "[]")]);
    seed(&conn, "cancelled", &[("state", "cancelled"), ("cancelled_at", "2026-01-01T00:00:00.000Z"), ("attachments_json", "[]")]);
    seed(&conn, "dismissed", &[("state", "notice"), ("dismissed_at", "2026-01-01T00:00:00.000Z"), ("attachments_json", "[]")]);
    seed(&conn, "unread-notice", &[("state", "notice"), ("attachments_json", "[]")]);
    seed(&conn, "recent", &[("state", "consumed"), ("consumed_at", "2026-03-01T00:00:00.000Z"), ("attachments_json", "[]")]);
    seed(&conn, "no-attachments", &[("state", "consumed"), ("consumed_at", "2026-01-01T00:00:00.000Z")]);
    seed(&conn, "pending", &[("attachments_json", "[]")]);
    assert_eq!(attachment_gc_candidate_ids(&conn, cutoff).unwrap(), ["cancelled", "consumed", "dismissed"]);
}

#[test]
fn surfacing_is_bookkeeping_and_a_never_surfaced_id_is_absent() {
    let conn = mem();
    seed(&conn, "a", &[]);
    seed(&conn, "b", &[]);
    mark_surfaced(&conn, "a", "sig", "2026-01-05T00:00:00.000Z").unwrap();
    mark_surfaced(&conn, "ghost", "sig", "t").unwrap();
    let wanted = ["a", "b", "ghost"].map(str::to_owned);
    assert_eq!(surfaced_signatures(&conn, &wanted).unwrap(), [("a".to_owned(), "sig".to_owned())]);
    assert!(surfaced_signatures(&conn, &[]).unwrap().is_empty());
    assert_eq!(last_surfaced_at(&conn, "a").unwrap().as_deref(), Some("2026-01-05T00:00:00.000Z"));
    assert_eq!((last_surfaced_at(&conn, "b").unwrap(), last_surfaced_at(&conn, "ghost").unwrap()), (None, None));
    assert_eq!(get(&conn, "a").unwrap().unwrap().state, "pending");
}

#[test]
fn the_pullable_fragment_excludes_exactly_the_ssh_hold_prefix() {
    assert_eq!(
        pullable_answered_where("q"),
        "q.state = 'answered' AND (q.permission_action IS NULL OR substr(q.permission_action, 1, 20) != 'ssh_exec connection=')"
    );
    assert!(pullable_answered_where("").starts_with("state = 'answered' AND (permission_action IS NULL"));
}
