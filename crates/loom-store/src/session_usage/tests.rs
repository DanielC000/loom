use loom_contract::usage::UsageSample;

use super::*;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem, sample_usage, seed_session};
use crate::usage_samples::insert_usage_sample;

fn window(project: Option<&str>) -> UsageWindow {
    UsageWindow { since_iso: "2026-01-01T00:00:00.000Z".into(), project_id: project.map(Into::into) }
}

fn put(conn: &Connection, id: &str, session: &str, ts: &str, task: Option<&str>) {
    insert_usage_sample(conn, &UsageSample { task_id: task.map(Into::into), ..sample_usage(id, session, ts) }).unwrap();
}

/// Sessions `mgr` (manager, task t1), `wk` (worker, t1), `wk2` (worker, t2) and `plain`; tasks t1 and t2.
fn tasked() -> Connection {
    let conn = mem();
    seed_session(&conn, "mgr", &[("role", "manager"), ("task_id", "t1")]);
    seed_session(&conn, "wk", &[("role", "worker"), ("task_id", "t1")]);
    seed_session(&conn, "wk2", &[("role", "worker"), ("task_id", "t2")]);
    seed_session(&conn, "plain", &[]);
    for (id, title) in [("t1", "One"), ("t2", "Two")] {
        insert_row(&conn, "tasks", &[("id", id), ("project_id", "p"), ("title", title), ("column_key", "todo")]);
    }
    conn
}

fn fill_partition(conn: &Connection) {
    put(conn, "s1", "wk", "2026-01-02T00:00:00.000Z", Some("t1"));
    put(conn, "s2", "mgr", "2026-01-02T01:00:00.000Z", Some("t1"));
    put(conn, "s3", "wk2", "2026-01-03T00:00:00.000Z", None);
    put(conn, "s4", "plain", "2026-01-03T01:00:00.000Z", None);
    put(conn, "s5", "gone", "2026-01-03T02:00:00.000Z", None);
    put(conn, "s6", "gone2", "2026-01-03T03:00:00.000Z", Some("t9"));
    put(conn, "old", "wk", "2025-12-31T23:59:59.999Z", Some("t1"));
}

#[test]
fn totals_sum_every_delta_in_the_window_and_carry_their_own_cache_hit_ratio() {
    let conn = tasked();
    fill_partition(&conn);
    let usage = aggregate_session_usage(&conn, &window(None), false).unwrap();
    assert_eq!(usage.totals, SessionUsageTotals::new(6, 6.0, 12.0, 18.0, 24.0, 3.0));
    assert_eq!(usage.totals.cache_hit_ratio.map(|r| r.0), Some(0.5), "24 / (24 + 18 + 6)");
    assert!(usage.by_task.is_none() && usage.orchestration_overhead.is_none() && usage.unattributed.is_none());
}

#[test]
fn the_task_partition_puts_every_sample_in_exactly_one_bucket() {
    let conn = tasked();
    fill_partition(&conn);
    let usage = aggregate_session_usage(&conn, &window(None), true).unwrap();
    let by_task = usage.by_task.unwrap();
    let mut tasks: Vec<_> = by_task.iter().map(|t| (t.task_id.as_str(), t.task_title.as_deref(), t.totals.samples)).collect();
    tasks.sort_unstable();
    assert_eq!(
        tasks,
        [("t1", Some("One"), 1), ("t2", Some("Two"), 1), ("t9", None, 1)],
        "t1 holds the worker's sample only; t9's task row is gone"
    );
    let overhead = usage.orchestration_overhead.unwrap();
    let unattributed = usage.unattributed.unwrap();
    assert_eq!((overhead.samples, unattributed.samples), (1, 2), "the manager's, and the plain and purged sessions' without a task");
    let in_buckets = by_task.iter().map(|t| t.totals.samples).sum::<i64>() + overhead.samples + unattributed.samples;
    assert_eq!(in_buckets, usage.totals.samples);
    let cost = by_task.iter().map(|t| t.totals.cost_usd.0).sum::<f64>() + overhead.cost_usd.0 + unattributed.cost_usd.0;
    assert_eq!(cost, usage.totals.cost_usd.0);
}

#[test]
fn a_platform_session_is_overhead_whatever_task_id_its_sample_carries() {
    let conn = tasked();
    seed_session(&conn, "plat", &[("role", "platform")]);
    put(&conn, "s", "plat", "2026-01-02T00:00:00.000Z", Some("t2"));
    let usage = aggregate_session_usage(&conn, &window(None), true).unwrap();
    assert_eq!(usage.orchestration_overhead.unwrap().samples, 1);
    assert!(usage.by_task.unwrap().is_empty());
}

#[test]
fn days_group_by_the_iso_date_ascending() {
    let conn = tasked();
    fill_partition(&conn);
    let usage = aggregate_session_usage(&conn, &window(None), false).unwrap();
    let days: Vec<_> = usage.by_day.iter().map(|d| (d.day.as_str(), d.totals.samples)).collect();
    assert_eq!(days, [("2026-01-02", 2), ("2026-01-03", 4)]);
}

#[test]
fn one_project_scopes_every_breakdown_and_breakdown_rows_name_their_agent_project_and_session_role() {
    let conn = tasked();
    insert_project(&conn, "q");
    insert_agent_row(&conn, "q", "b");
    conn.execute("UPDATE projects SET name = 'Proj' WHERE id = 'p'", []).unwrap();
    conn.execute("UPDATE agents SET name = 'Dev' WHERE id = 'a'", []).unwrap();
    put(&conn, "in-p", "wk", "2026-01-02T00:00:00.000Z", None);
    insert_usage_sample(
        &conn,
        &UsageSample { project_id: "q".into(), agent_id: Some("b".into()), ..sample_usage("in-q", "wk", "2026-01-02T00:00:00.000Z") },
    )
    .unwrap();
    let scoped = aggregate_session_usage(&conn, &window(Some("p")), false).unwrap();
    assert_eq!((scoped.totals.samples, scoped.by_project.len(), scoped.by_agent.len(), scoped.by_session.len()), (1, 1, 1, 1));
    assert_eq!(aggregate_session_usage(&conn, &window(Some("all")), false).unwrap().totals.samples, 2);
    let (project, agent, session) = (&scoped.by_project[0], &scoped.by_agent[0], &scoped.by_session[0]);
    assert_eq!(project.project_name.as_deref(), Some("Proj"));
    assert_eq!((agent.agent_name.as_deref(), agent.project_name.as_deref()), (Some("Dev"), Some("Proj")));
    assert_eq!((session.role.as_deref(), session.agent_name.as_deref()), (Some("worker"), Some("Dev")));
}

#[test]
fn by_session_is_ranked_by_cost_and_capped_at_fifty() {
    let conn = tasked();
    for i in 0..51 {
        put(&conn, &format!("s{i:02}"), &format!("session-{i:02}"), "2026-01-02T00:00:00.000Z", None);
    }
    insert_usage_sample(&conn, &UsageSample { cost_usd: 9.0, ..sample_usage("big", "big-session", "2026-01-02T00:00:00.000Z") }).unwrap();
    let usage = aggregate_session_usage(&conn, &window(None), false).unwrap();
    assert_eq!(usage.by_session.len(), SESSION_BREAKDOWN_LIMIT);
    assert_eq!(usage.by_session[0].session_id, "big-session");
    assert_eq!(usage.by_session[0].role, None, "a session with no row still reports by id");
    assert_eq!(usage.totals.samples, 52, "the cap limits the breakdown, not the totals");
}

#[test]
fn an_empty_window_is_all_zero_with_a_null_ratio_and_a_whole_sum_prints_as_an_integer() {
    let conn = tasked();
    let usage = aggregate_session_usage(&conn, &window(None), true).unwrap();
    assert_eq!(usage.totals, SessionUsageTotals::new(0, 0.0, 0.0, 0.0, 0.0, 0.0));
    assert_eq!(usage.totals.cache_hit_ratio, None);
    assert_eq!(usage.unattributed.unwrap().samples, 0);
    put(&conn, "a", "wk", "2026-01-02T00:00:00.000Z", None);
    let text = serde_json::to_string(&aggregate_session_usage(&conn, &window(None), false).unwrap().totals).unwrap();
    assert_eq!(
        text,
        r#"{"samples":1,"inputTokens":1,"outputTokens":2,"cacheCreationTokens":3,"cacheReadTokens":4,"costUsd":0.5,"cacheHitRatio":0.5}"#
    );
}

/// One sample of cost 1.0 under the `light` keys and two of 0.5 under the `heavy` keys (project, agent, task, session): equal cost, so
/// only the samples tiebreak can put the `heavy` row first, whichever key sorts earlier.
fn assert_heavy_ranks_first(light: [&str; 4], heavy: [&str; 4]) {
    let conn = tasked();
    let at = "2026-01-02T00:00:00.000Z";
    let put_keys = |id: &str, keys: [&str; 4], cost_usd: f64| {
        let [project, agent, task, session] = keys;
        let s = UsageSample {
            project_id: project.into(),
            agent_id: Some(agent.into()),
            task_id: Some(task.into()),
            cost_usd,
            ..sample_usage(id, session, at)
        };
        insert_usage_sample(&conn, &s).unwrap();
    };
    put_keys("one", light, 1.0);
    put_keys("two-a", heavy, 0.5);
    put_keys("two-b", heavy, 0.5);
    let usage = aggregate_session_usage(&conn, &window(None), true).unwrap();
    assert_eq!(usage.totals.samples, 3);
    let first = |got: Option<&str>, want: &str, what: &str| assert_eq!(got, Some(want), "{what} with the heavy keys {heavy:?}");
    first(usage.by_project.first().map(|r| r.project_id.as_str()), heavy[0], "byProject");
    first(usage.by_agent.first().and_then(|r| r.agent_id.as_deref()), heavy[1], "byAgent");
    first(usage.by_task.as_ref().and_then(|t| t.first()).map(|r| r.task_id.as_str()), heavy[2], "byTask");
    first(usage.by_session.first().map(|r| r.session_id.as_str()), heavy[3], "bySession");
}

#[test]
fn rows_of_equal_cost_rank_the_one_with_more_samples_first_in_every_breakdown() {
    assert_heavy_ranks_first(["p1", "a1", "t1", "s1"], ["p2", "a2", "t2", "s2"]);
    assert_heavy_ranks_first(["p2", "a2", "t2", "s2"], ["p1", "a1", "t1", "s1"]);
}
