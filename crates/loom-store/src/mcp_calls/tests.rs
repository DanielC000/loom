use super::*;
use crate::testing::{count, mem, seed_session};

fn call(session: &str, tool: &str, started_at: f64) -> NewMcpCall {
    NewMcpCall {
        session_id: session.into(),
        router: "tasks".into(),
        tool: tool.into(),
        started_at,
        duration_ms: 3.0,
        outcome: "ok".into(),
        err_class: None,
        attribution: None,
        agent_id: None,
        agent_type: None,
    }
}

fn tools(conn: &Connection, session: &str) -> Vec<String> {
    list_mcp_calls(conn, session, 100).unwrap().into_iter().map(|c| c.tool).collect()
}

#[test]
fn a_batch_is_stored_with_the_ts_number_coercions_and_listed_newest_first() {
    let conn = mem();
    let mut odd = call("s", "a", 1000.9);
    odd.duration_ms = -4.0;
    let mut tracked = call("s", "b", 2000.0);
    tracked.duration_ms = 2.5;
    tracked.err_class = Some("E".into());
    tracked.attribution = Some("by".into());
    tracked.agent_id = Some("ag".into());
    tracked.agent_type = Some("worker".into());
    insert_mcp_calls(&conn, &[odd, tracked], 10).unwrap();
    let rows = list_mcp_calls(&conn, "s", 10).unwrap();
    assert_eq!(rows.iter().map(|r| r.tool.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    assert_eq!((rows[1].started_at, rows[1].duration_ms), (1000, 0), "start truncated, a negative duration floored at zero");
    assert_eq!(rows[0].duration_ms, 3, "2.5 rounds up");
    assert_eq!(rows[0].err_class.as_deref(), Some("E"));
    assert_eq!(
        (rows[0].attribution.as_deref(), rows[0].agent_id.as_deref(), rows[0].agent_type.as_deref()),
        (Some("by"), Some("ag"), Some("worker"))
    );
    assert_eq!((&rows[1].attribution, &rows[1].agent_id, &rows[1].agent_type), (&None, &None, &None));
    assert_eq!(list_mcp_calls(&conn, "s", 1).unwrap().len(), 1);
}

#[test]
fn only_the_sessions_in_a_batch_are_trimmed_to_their_newest_rows() {
    let conn = mem();
    let old: Vec<_> = (0..5).map(|i| call("other", &format!("o{i}"), 0.0)).collect();
    insert_mcp_calls(&conn, &old, 100).unwrap();
    let batch: Vec<_> = (0..5).map(|i| call("s", &format!("t{i}"), 0.0)).collect();
    insert_mcp_calls(&conn, &batch, 3).unwrap();
    assert_eq!(tools(&conn, "s"), ["t4", "t3", "t2"]);
    assert_eq!(tools(&conn, "other").len(), 5, "a session outside the batch is not trimmed");
    insert_mcp_calls(&conn, &[call("s", "t5", 0.0)], 3).unwrap();
    assert_eq!(tools(&conn, "s"), ["t5", "t4", "t3"], "the cap holds across batches");
    insert_mcp_calls(&conn, &[], 0).unwrap();
}

#[test]
fn a_failing_row_or_trim_rolls_the_whole_batch_back() {
    let conn = mem();
    insert_mcp_calls(&conn, &[call("s", "kept", 0.0)], 10).unwrap();
    conn.execute_batch("CREATE TRIGGER no_bad BEFORE INSERT ON mcp_call_log WHEN NEW.tool = 'bad' BEGIN SELECT RAISE(ABORT, 'no'); END;")
        .unwrap();
    let batch = [call("s", "first", 0.0), call("s", "bad", 0.0)];
    assert!(insert_mcp_calls(&conn, &batch, 10).is_err());
    assert_eq!(tools(&conn, "s"), ["kept"], "the row before the failing one is gone too");

    conn.execute_batch("DROP TRIGGER no_bad; CREATE TRIGGER no_trim BEFORE DELETE ON mcp_call_log BEGIN SELECT RAISE(ABORT, 'no'); END;")
        .unwrap();
    assert!(insert_mcp_calls(&conn, &[call("s", "second", 0.0), call("s", "third", 0.0)], 1).is_err());
    assert_eq!(tools(&conn, "s"), ["kept"], "a failed trim takes the inserts with it");
    assert!(conn.is_autocommit());
}

#[test]
fn an_age_prune_drops_only_calls_that_started_before_the_cutoff() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    insert_mcp_calls(&conn, &[call("s", "old", 10.0), call("s", "edge", 20.0), call("s", "new", 30.0)], 10).unwrap();
    assert_eq!(prune_mcp_calls(&conn, 20).unwrap(), 1);
    assert_eq!(tools(&conn, "s"), ["new", "edge"]);
    assert_eq!(count(&conn, "SELECT count(*) FROM mcp_call_log"), 2);
}
