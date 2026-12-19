use super::*;
use crate::questions::seed;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem, seed_card, seed_session};

const T: &str = "2026-01-01T00:00:";

fn at(second: &str) -> String {
    format!("{T}{second}.000Z")
}

fn inbox_ids(rows: &[QuestionInboxItem]) -> Vec<&str> {
    rows.iter().map(|i| i.row.id.as_str()).collect()
}

fn audit_ids(rows: &[QuestionAudit]) -> Vec<&str> {
    rows.iter().map(|a| a.row.id.as_str()).collect()
}

fn file(conn: &Connection, id: &str, second: &str, set: &[(&str, &str)]) {
    let created = at(second);
    let mut columns = vec![("created_at", created.as_str())];
    columns.extend_from_slice(set);
    seed(conn, id, &columns);
}

/// Project `p` (agents `a`, `b`) and `p2`; sessions `s` (a, live), `s2` (b, exited and dead), `s3` (a, starting), `s4` (b, exited and resumable); a card `t1`.
/// Newest first by `created_at`:
/// `gone` :08 pending, its session and filer hard-deleted, in `p2`, linking a card that does not exist;
/// `n2` :07 dismissed notice; `n1` :06 undismissed notice;
/// `qa` :05 pending, routed to `s`, filed by `s2`, linking `t1`; `qb` :04 answered on `s2`; `qc` :03 pending on `s4`; `qd` :02 pending on `s3`;
/// `qe` :01 consumed; `qf` :00 cancelled.
fn world(conn: &Connection) {
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    seed_session(conn, "s", &[("process_state", "live")]);
    insert_agent_row(conn, "p", "b");
    insert_project(conn, "p2");
    let session = |id: &str, agent: &str, state: &str, resumability: &str| {
        insert_row(
            conn,
            "sessions",
            &[("id", id), ("project_id", "p"), ("agent_id", agent), ("process_state", state), ("resumability", resumability)],
        );
    };
    session("s2", "b", "exited", "dead");
    session("s3", "a", "starting", "unknown");
    session("s4", "b", "exited", "resumable");
    seed_card(conn, "p", "t1", &[("title", "Task One"), ("column_key", "review")]);
    file(
        conn,
        "gone",
        "08",
        &[("session_id", "nobody"), ("filed_by_session_id", "nobody"), ("project_id", "p2"), ("task_id", "no-such-card")],
    );
    file(conn, "n2", "07", &[("type", "notice"), ("state", "notice"), ("dismissed_at", "2026-01-02T00:00:00.000Z")]);
    file(conn, "n1", "06", &[("type", "notice"), ("state", "notice")]);
    file(conn, "qa", "05", &[("filed_by_session_id", "s2"), ("task_id", "t1")]);
    file(conn, "qb", "04", &[("session_id", "s2"), ("filed_by_session_id", "s2"), ("state", "answered")]);
    file(conn, "qc", "03", &[("session_id", "s4"), ("filed_by_session_id", "s4")]);
    file(conn, "qd", "02", &[("session_id", "s3"), ("filed_by_session_id", "s3")]);
    file(conn, "qe", "01", &[("state", "consumed")]);
    file(conn, "qf", "00", &[("state", "cancelled")]);
}

#[test]
fn the_default_inbox_is_what_a_human_can_act_on_newest_first() {
    let conn = mem();
    world(&conn);
    assert_eq!(inbox_ids(&inbox_list(&conn, false).unwrap()), ["gone", "n1", "qa", "qb", "qc", "qd"]);
}

#[test]
fn the_history_inbox_adds_every_terminal_state_and_every_notice() {
    let conn = mem();
    world(&conn);
    assert_eq!(inbox_ids(&inbox_list(&conn, true).unwrap()), ["gone", "n2", "n1", "qa", "qb", "qc", "qd", "qe", "qf"]);
}

#[test]
fn an_inbox_item_carries_the_filers_name_the_routed_seats_liveness_and_the_linked_card() {
    let conn = mem();
    world(&conn);
    let item = |id: &str| {
        let i = inbox_get(&conn, id).unwrap().unwrap();
        (i.agent_name, i.project_name, i.session_live, i.session_orphaned, i.linked_task_column_key, i.linked_task_title)
    };
    let row = |name: &str, project: &str, live: bool, orphaned: bool, card: Option<(&str, &str)>| {
        (
            name.to_owned(),
            project.to_owned(),
            live,
            orphaned,
            card.map(|(column, _)| column.to_owned()),
            card.map(|(_, title)| title.to_owned()),
        )
    };
    assert_eq!(item("qa"), row("b", "p", true, false, Some(("review", "Task One"))), "filed by agent b, routed to a live seat of agent a");
    assert_eq!(item("qb"), row("b", "p", false, true, None), "a seat whose resume proved it dead is orphaned");
    assert_eq!(item("qc"), row("b", "p", false, false, None), "an exited, resumable seat is neither live nor orphaned");
    assert_eq!(item("qd"), row("a", "p", true, false, None), "a starting seat counts as live");
    assert_eq!(
        item("gone"),
        row("?", "p2", false, true, None),
        "a hard-deleted seat and filer still list, with a ? name and a dangling card as none"
    );
}

#[test]
fn the_inbox_get_answers_any_state_and_none_for_an_unknown_id() {
    let conn = mem();
    world(&conn);
    for id in ["qe", "qf", "n2"] {
        assert_eq!(inbox_get(&conn, id).unwrap().unwrap().row.id, id);
    }
    assert_eq!(inbox_get(&conn, "no-such").unwrap(), None);
    assert_eq!(inbox_get(&conn, "qa").unwrap().unwrap().row, crate::questions::get(&conn, "qa").unwrap().unwrap());
}

#[test]
fn requests_filed_in_the_same_millisecond_all_list() {
    let conn = mem();
    world(&conn);
    file(&conn, "tie1", "09", &[]);
    file(&conn, "tie2", "09", &[]);
    let listed = inbox_ids(&inbox_list(&conn, false).unwrap()).into_iter().map(str::to_owned).collect::<Vec<_>>();
    assert_eq!(listed.len(), 8);
    assert_eq!(listed.iter().filter(|id| id.starts_with("tie")).count(), 2);
    assert!(
        listed[..2].iter().all(|id| id.starts_with("tie")),
        "the tied pair is the newest two; their order between themselves is SQLite's"
    );
}

fn audit_with(conn: &Connection, f: impl FnOnce(&mut AuditFilter)) -> Vec<String> {
    let mut filter = AuditFilter::default();
    f(&mut filter);
    audit(conn, &filter).unwrap().into_iter().map(|a| a.row.id).collect()
}

#[test]
fn an_unfiltered_audit_lists_every_state_newest_first_with_the_routed_seats_agent_and_staleness() {
    let conn = mem();
    world(&conn);
    let rows = audit(&conn, &AuditFilter::default()).unwrap();
    assert_eq!(audit_ids(&rows), ["gone", "n2", "n1", "qa", "qb", "qc", "qd", "qe", "qf"]);
    let seen: Vec<_> = rows.iter().map(|a| (a.row.id.as_str(), a.agent_id.as_deref(), a.stale)).collect();
    assert_eq!(
        seen,
        [
            ("gone", None, true),
            ("n2", Some("a"), false),
            ("n1", Some("a"), false),
            ("qa", Some("a"), false),
            ("qb", Some("b"), false),
            ("qc", Some("b"), true),
            ("qd", Some("a"), false),
            ("qe", Some("a"), false),
            ("qf", Some("a"), false),
        ],
        "stale is a pending Request on a seat that is neither live nor starting; an answered Request on a dead seat is not stale"
    );
}

#[test]
fn each_audit_filter_selects_exactly_its_rows() {
    let conn = mem();
    world(&conn);
    assert_eq!(audit_with(&conn, |f| f.project_id = Some("p2".into())), ["gone"]);
    assert_eq!(audit_with(&conn, |f| f.state = Some("answered".into())), ["qb"]);
    assert_eq!(audit_with(&conn, |f| f.kind = Some("notice".into())), ["n2", "n1"]);
    assert_eq!(audit_with(&conn, |f| f.agent_id = Some("b".into())), ["qb", "qc"]);
    assert_eq!(audit_with(&conn, |f| f.since = Some(at("03"))), ["gone", "n2", "n1", "qa", "qb", "qc"], "since is inclusive");
}

#[test]
fn the_audit_filters_are_anded() {
    let conn = mem();
    world(&conn);
    assert_eq!(
        audit_with(&conn, |f| {
            f.project_id = Some("p".into());
            f.agent_id = Some("b".into());
            f.state = Some("pending".into());
        }),
        ["qc"]
    );
    assert_eq!(
        audit_with(&conn, |f| {
            f.agent_id = Some("b".into());
            f.kind = Some("notice".into());
        }),
        Vec::<String>::new()
    );
}

#[test]
fn excluding_consumed_drops_the_terminal_states_and_dismissed_notices_but_keeps_an_undismissed_notice() {
    let conn = mem();
    world(&conn);
    assert_eq!(audit_with(&conn, |f| f.exclude_consumed = true), ["gone", "n1", "qa", "qb", "qc", "qd"]);
}

#[test]
fn an_explicit_state_wins_over_excluding_consumed() {
    let conn = mem();
    world(&conn);
    assert_eq!(
        audit_with(&conn, |f| {
            f.state = Some("consumed".into());
            f.exclude_consumed = true;
        }),
        ["qe"]
    );
}

/// TS tests each filter for truthiness, so an empty string is no filter: an empty `state` must not suppress `exclude_consumed`.
#[test]
fn an_empty_filter_string_is_no_filter() {
    let conn = mem();
    world(&conn);
    assert_eq!(
        audit_with(&conn, |f| {
            f.state = Some(String::new());
            f.exclude_consumed = true;
        }),
        ["gone", "n1", "qa", "qb", "qc", "qd"]
    );
    let everything = audit_with(&conn, |_| {});
    assert_eq!(everything.len(), 9);
    for set in [
        (|f: &mut AuditFilter| f.project_id = Some(String::new())) as fn(&mut AuditFilter),
        |f| f.state = Some(String::new()),
        |f| f.kind = Some(String::new()),
        |f| f.since = Some(String::new()),
        |f| f.agent_id = Some(String::new()),
    ] {
        assert_eq!(audit_with(&conn, set), everything);
    }
}
