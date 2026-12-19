use serde_json::json;

use super::*;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem};

fn window(project: Option<&str>) -> UsageWindow {
    UsageWindow { since_iso: "2026-01-01T12:00:00.000Z".into(), project_id: project.map(Into::into) }
}

fn run(conn: &Connection, id: &str, project: &str, agent: &str, created_at: &str, usage: Option<serde_json::Value>) {
    let usage = usage.map(|u| u.to_string());
    let mut set = vec![("id", id), ("project_id", project), ("agent_id", agent), ("created_at", created_at)];
    if let Some(u) = &usage {
        set.push(("usage_json", u.as_str()));
    }
    insert_row(conn, "runs", &set);
}

fn fixture() -> Connection {
    let conn = mem();
    for (project, agent) in [("p", "a"), ("q", "b")] {
        insert_project(&conn, project);
        insert_agent_row(&conn, project, agent);
    }
    conn.execute("UPDATE projects SET name = 'Proj' WHERE id = 'p'", []).unwrap();
    conn.execute("UPDATE agents SET name = 'Dev' WHERE id = 'a'", []).unwrap();
    run(
        &conn,
        "r1",
        "p",
        "a",
        "2026-01-02T00:00:00.000Z",
        Some(json!({"inputTokens": 10, "outputTokens": 1, "cacheCreationTokens": 2, "cacheReadTokens": 3, "costUsd": 0.5})),
    );
    run(&conn, "r2", "p", "a", "2026-01-03T00:00:00.000Z", Some(json!({"inputTokens": 32, "costUsd": 0.5})));
    run(&conn, "in-flight", "p", "a", "2026-01-03T00:00:00.000Z", None);
    run(&conn, "old", "p", "a", "2026-01-01T00:00:00.000Z", Some(json!({"inputTokens": 1000, "costUsd": 100})));
    run(&conn, "r5", "q", "b", "2026-01-02T00:00:00.000Z", Some(json!({"inputTokens": 1, "costUsd": 5})));
    conn
}

#[test]
fn the_totals_count_only_runs_with_a_snapshot_inside_the_window() {
    let usage = aggregate_run_usage(&fixture(), &window(None)).unwrap();
    assert_eq!(usage.totals.runs, 3, "the in-flight run and the one before the window are out");
    assert_eq!(usage.totals.input_tokens.0, 43.0);
    assert_eq!(usage.totals.cost_usd.0, 6.0);
    assert_eq!(usage.totals.cache_read_tokens.0, 3.0, "a snapshot without a field counts 0 for it");
}

#[test]
fn one_project_scopes_the_window_and_all_or_none_is_every_project() {
    let conn = fixture();
    let scoped = aggregate_run_usage(&conn, &window(Some("p"))).unwrap();
    assert_eq!((scoped.totals.runs, scoped.by_project.len(), scoped.by_agent.len()), (2, 1, 1));
    let all = aggregate_run_usage(&conn, &window(Some("all"))).unwrap();
    assert_eq!(all, aggregate_run_usage(&conn, &window(None)).unwrap());
    assert_eq!(all.totals.runs, 3);
}

#[test]
fn breakdowns_rank_by_cost_and_carry_the_display_names_with_the_owning_project() {
    let usage = aggregate_run_usage(&fixture(), &window(None)).unwrap();
    let projects: Vec<_> = usage.by_project.iter().map(|p| (p.project_id.as_str(), p.totals.runs)).collect();
    assert_eq!(projects, [("q", 1), ("p", 2)], "the costlier project first");
    assert_eq!(usage.by_project[1].project_name.as_deref(), Some("Proj"));
    let agent = &usage.by_agent[1];
    assert_eq!(
        (agent.agent_id.as_str(), agent.agent_name.as_deref(), agent.project_id.as_deref(), agent.project_name.as_deref()),
        ("a", Some("Dev"), Some("p"), Some("Proj"))
    );
}

#[test]
fn a_whole_sum_serializes_as_an_integer_and_a_row_lists_its_own_members_first() {
    let usage = aggregate_run_usage(&fixture(), &window(Some("p"))).unwrap();
    let text = serde_json::to_string(&usage.by_project[0]).unwrap();
    assert_eq!(
        text,
        r#"{"projectId":"p","projectName":"Proj","runs":2,"inputTokens":42,"outputTokens":1,"cacheCreationTokens":2,"cacheReadTokens":3,"costUsd":1}"#
    );
}

#[test]
fn an_empty_window_is_all_zero_with_no_rows() {
    let usage = aggregate_run_usage(&mem(), &window(None)).unwrap();
    assert_eq!((usage.totals.runs, usage.totals.cost_usd.0), (0, 0.0));
    assert!(usage.by_project.is_empty() && usage.by_agent.is_empty());
}
