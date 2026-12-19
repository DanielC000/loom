use super::*;
use crate::testing::{insert_agent_row, insert_row, insert_session_row, mem, seed_session};

fn question(conn: &Connection, id: &str, session: &str, state: &str, created_at: &str) {
    insert_row(
        conn,
        "questions",
        &[("id", id), ("session_id", session), ("project_id", "p"), ("state", state), ("created_at", created_at)],
    );
}

fn row(conn: &Connection, id: &str) -> (String, Option<String>, Option<String>, Option<String>) {
    conn.query_row("SELECT state, cancelled_reason, cancelled_by, cancelled_at FROM questions WHERE id = ?", [id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    })
    .unwrap()
}

/// Sessions `old` and `new` share agent `a`; `other` belongs to agent `b`.
fn world() -> Connection {
    let conn = mem();
    seed_session(&conn, "old", &[]);
    seed_session(&conn, "new", &[]);
    insert_agent_row(&conn, "p", "b");
    insert_session_row(&conn, "p", "b", "other");
    conn
}

#[test]
fn the_stale_read_takes_only_pending_requests_of_that_session_filed_strictly_after_the_alert() {
    let conn = world();
    question(&conn, "q-before", "old", "pending", "2026-01-01T00:00:00.000Z");
    question(&conn, "q-at", "old", "pending", "2026-01-02T00:00:00.000Z");
    question(&conn, "q-after", "old", "pending", "2026-01-03T00:00:00.000Z");
    question(&conn, "q-newer", "old", "pending", "2026-01-04T00:00:00.000Z");
    question(&conn, "q-answered", "old", "answered", "2026-01-05T00:00:00.000Z");
    question(&conn, "q-elsewhere", "new", "pending", "2026-01-05T00:00:00.000Z");
    assert_eq!(pending_ids_created_after(&conn, "old", "2026-01-02T00:00:00.000Z").unwrap(), ["q-newer", "q-after"]);
}

#[test]
fn a_pending_request_of_the_askers_lineage_is_cancelled_with_a_trimmed_reason_by_the_agent() {
    let conn = world();
    question(&conn, "q", "old", "pending", "2026-01-01T00:00:00.000Z");
    assert_eq!(cancel_for_agent(&conn, "new", "q", Some("  stop it  ")).unwrap(), QuestionCancel::Cancelled);
    let (state, reason, by, at) = row(&conn, "q");
    assert_eq!((state.as_str(), reason.as_deref(), by.as_deref()), ("cancelled", Some("stop it"), Some("agent")));
    assert!(at.is_some_and(|at| at.ends_with('Z')));
}

#[test]
fn the_agent_route_and_the_generic_cancel_land_the_same_row_shape() {
    let conn = world();
    question(&conn, "viaagent", "old", "pending", "2026-01-01T00:00:00.000Z");
    question(&conn, "viageneric", "old", "pending", "2026-01-01T00:00:00.000Z");
    assert_eq!(cancel_for_agent(&conn, "new", "viaagent", Some("moot")).unwrap(), QuestionCancel::Cancelled);
    assert!(matches!(question_answer::cancel(&conn, "viageneric", Some("moot"), CancelledBy::Agent).unwrap(), Transition::Done(_)));
    let (a, b) = (row(&conn, "viaagent"), row(&conn, "viageneric"));
    assert_eq!((&a.0, &a.1, &a.2), (&b.0, &b.1, &b.2));
    assert_eq!((a.0.as_str(), a.2.as_deref()), ("cancelled", Some("agent")));
    assert_eq!((a.3.as_deref().map(str::len), b.3.as_deref().map(str::len)), (Some(24), Some(24)));
}

#[test]
fn the_reason_is_trimmed_as_javascript_trims_it() {
    let conn = world();
    question(&conn, "q", "old", "pending", "2026-01-01T00:00:00.000Z");
    assert_eq!(cancel_for_agent(&conn, "new", "q", Some("\u{feff}\u{a0} stop it \u{2003}")).unwrap(), QuestionCancel::Cancelled);
    assert_eq!(row(&conn, "q").1.as_deref(), Some("stop it"), "U+FEFF and U+00A0 are JS whitespace, which Rust's trim keeps for FEFF");
}

#[test]
fn a_blank_reason_is_stored_as_null() {
    let conn = world();
    question(&conn, "q", "old", "pending", "2026-01-01T00:00:00.000Z");
    cancel_for_agent(&conn, "old", "q", Some("   ")).unwrap();
    assert_eq!(row(&conn, "q").1, None);
}

#[test]
fn every_refusal_names_its_cause_and_writes_nothing() {
    let conn = world();
    question(&conn, "mine", "old", "pending", "2026-01-01T00:00:00.000Z");
    question(&conn, "theirs", "other", "pending", "2026-01-01T00:00:00.000Z");
    question(&conn, "done", "old", "answered", "2026-01-01T00:00:00.000Z");
    question(&conn, "gone", "old", "cancelled", "2026-01-01T00:00:00.000Z");
    let refused = |asker: &str, id: &str| cancel_for_agent(&conn, asker, id, None).unwrap();
    assert_eq!(refused("nobody", "mine"), QuestionCancel::Refused("session not found".into()));
    assert_eq!(refused("old", "nope"), QuestionCancel::Refused("question not found".into()));
    assert_eq!(
        refused("old", "theirs"),
        QuestionCancel::Refused("you may only cancel a request asked by your own agent lineage — not another agent's".into())
    );
    assert_eq!(
        refused("old", "done"),
        QuestionCancel::Refused(
            "cannot cancel — this request was just answered; call question_pull to get the answer instead of discarding it".into()
        )
    );
    assert_eq!(refused("old", "gone"), QuestionCancel::Refused("question is already cancelled".into()));
    assert_eq!(row(&conn, "mine").0, "pending");
    assert_eq!(row(&conn, "theirs").0, "pending");
    assert_eq!(row(&conn, "done").0, "answered");
}
