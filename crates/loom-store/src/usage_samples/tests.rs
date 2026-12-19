use super::*;
use crate::testing::{count, mem, sample_usage as sample};

#[test]
fn a_sample_round_trips_into_its_columns() {
    let conn = mem();
    let s = UsageSample { agent_id: None, model: None, task_id: Some("t".into()), ..sample("x", "s", "2026-01-01T00:00:00.000Z") };
    insert_usage_sample(&conn, &s).unwrap();
    let matching = count(
        &conn,
        "SELECT count(*) FROM session_usage_samples WHERE id = 'x' AND session_id = 's' AND project_id = 'p' AND agent_id IS NULL AND model IS NULL
           AND ts = '2026-01-01T00:00:00.000Z' AND input_tokens = 1 AND output_tokens = 2 AND cache_creation_tokens = 3 AND cache_read_tokens = 4
           AND cost_usd = 0.5 AND task_id = 't'",
    );
    assert_eq!(matching, 1);
}

#[test]
fn pruning_removes_the_samples_strictly_before_the_cutoff_and_counts_them() {
    let conn = mem();
    for (id, ts) in [("a", "2026-01-01T00:00:00.000Z"), ("b", "2026-01-02T00:00:00.000Z"), ("c", "2026-01-03T00:00:00.000Z")] {
        insert_usage_sample(&conn, &sample(id, "s", ts)).unwrap();
    }
    assert_eq!(prune_usage_samples(&conn, "2026-01-02T00:00:00.000Z").unwrap(), 1, "a sample AT the cutoff stays");
    assert_eq!(count(&conn, "SELECT count(*) FROM session_usage_samples"), 2);
    assert_eq!(prune_usage_samples(&conn, "2026-01-01T00:00:00.000Z").unwrap(), 0);
}

#[test]
fn activity_is_none_without_a_sample_and_the_sum_of_every_token_kind_with_one() {
    let conn = mem();
    assert_eq!(get_usage_activity_since(&conn, "s", "2026-01-01T00:00:00.000Z").unwrap(), None);
    insert_usage_sample(&conn, &sample("a", "s", "2026-01-01T00:00:00.000Z")).unwrap();
    insert_usage_sample(&conn, &sample("b", "s", "2026-01-02T00:00:00.000Z")).unwrap();
    insert_usage_sample(&conn, &sample("c", "other", "2026-01-02T00:00:00.000Z")).unwrap();
    assert_eq!(
        get_usage_activity_since(&conn, "s", "2026-01-01T00:00:00.000Z").unwrap(),
        Some(UsageActivity { total_tokens: 20, sample_count: 2 })
    );
    assert_eq!(
        get_usage_activity_since(&conn, "s", "2026-01-02T00:00:00.000Z").unwrap(),
        Some(UsageActivity { total_tokens: 10, sample_count: 1 })
    );
    assert_eq!(get_usage_activity_since(&conn, "s", "2026-01-03T00:00:00.000Z").unwrap(), None);
}

#[test]
fn a_sample_with_every_token_count_zero_is_activity_of_zero_and_not_none() {
    let conn = mem();
    let zero = UsageSample {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        ..sample("z", "s", "2026-01-01T00:00:00.000Z")
    };
    insert_usage_sample(&conn, &zero).unwrap();
    assert_eq!(
        get_usage_activity_since(&conn, "s", "2026-01-01T00:00:00.000Z").unwrap(),
        Some(UsageActivity { total_tokens: 0, sample_count: 1 })
    );
}

#[test]
fn the_persisted_totals_sum_each_sessions_samples() {
    let conn = mem();
    insert_usage_sample(&conn, &sample("a", "s1", "2026-01-01T00:00:00.000Z")).unwrap();
    insert_usage_sample(&conn, &sample("b", "s1", "2026-01-02T00:00:00.000Z")).unwrap();
    insert_usage_sample(&conn, &sample("c", "s2", "2026-01-02T00:00:00.000Z")).unwrap();
    let totals = usage_persisted_totals_by_session(&conn).unwrap();
    assert_eq!(totals.len(), 2);
    assert_eq!(totals["s1"], TokenTotals { input_tokens: 2, output_tokens: 4, cache_creation_tokens: 6, cache_read_tokens: 8 });
    assert_eq!(totals["s2"], TokenTotals { input_tokens: 1, output_tokens: 2, cache_creation_tokens: 3, cache_read_tokens: 4 });
    assert!(usage_persisted_totals_by_session(&mem()).unwrap().is_empty());
}

#[test]
fn clearing_empties_the_table_and_counts_the_rows() {
    let conn = mem();
    for id in ["a", "b", "c"] {
        insert_usage_sample(&conn, &sample(id, "s", "2026-01-01T00:00:00.000Z")).unwrap();
    }
    assert_eq!(clear_usage_samples(&conn).unwrap(), 3);
    assert_eq!(clear_usage_samples(&conn).unwrap(), 0);
}

#[test]
fn the_window_filter_scopes_one_project_and_treats_none_and_all_as_every_project() {
    let w = |project: Option<&str>| UsageWindow { since_iso: "t".into(), project_id: project.map(Into::into) };
    assert_eq!(w(None).filter("s.ts", "s.project_id"), ("s.ts >= ?1".to_owned(), vec!["t".to_owned()]));
    assert_eq!(w(Some("all")).filter("s.ts", "s.project_id").1.len(), 1);
    assert_eq!(
        w(Some("p")).filter("s.ts", "s.project_id"),
        ("s.ts >= ?1 AND s.project_id = ?2".to_owned(), vec!["t".to_owned(), "p".to_owned()])
    );
}
