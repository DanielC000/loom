use serde_json::json;

use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, mem, race, seed_session, session_column};

fn counters(tokens: i64, model: Option<&str>) -> ContextCounters {
    ContextCounters { input_tokens: tokens, turns: 1, model: model.map(String::from) }
}

#[test]
fn a_setter_reports_whether_a_row_changed_and_bumps_last_activity() {
    let conn = mem();
    seed_session(&conn, "s", &[("last_activity", "old")]);
    assert!(set_last_error(&conn, "s", Some("boom")).unwrap());
    assert_eq!(session_column(&conn, "s", "last_error").as_deref(), Some("boom"));
    assert_ne!(session_column(&conn, "s", "last_activity").as_deref(), Some("old"));
    assert!(set_busy(&conn, "s", true).unwrap());
    assert_eq!(session_column(&conn, "s", "busy").as_deref(), Some("1"));
    assert!(set_restricted_tools(&conn, "s", true).unwrap());
    assert!(set_companion_lead_mode(&conn, "s", true).unwrap());
    assert_eq!(session_column(&conn, "s", "companion_lead_mode").as_deref(), Some("1"));
    for missing in [set_last_error(&conn, "nope", None), set_busy(&conn, "nope", false), increment_turn_seq(&conn, "nope")] {
        assert!(!missing.unwrap());
    }
}

#[test]
fn the_memory_digests_never_touch_last_activity_and_a_missing_session_reads_as_never_delivered() {
    let conn = mem();
    seed_session(&conn, "s", &[("last_activity", "old")]);
    set_digest(&conn, "s", false, Some("project")).unwrap();
    set_digest(&conn, "s", true, Some("companion")).unwrap();
    assert_eq!(digest(&conn, "s", false).unwrap().as_deref(), Some("project"));
    assert_eq!(digest(&conn, "s", true).unwrap().as_deref(), Some("companion"));
    assert_eq!(session_column(&conn, "s", "last_activity").as_deref(), Some("old"));
    assert_eq!(digest(&conn, "nope", false).unwrap(), None);
}

#[test]
fn a_capability_patch_writes_only_the_columns_it_names() {
    let conn = mem();
    seed_session(&conn, "s", &[("last_activity", "old"), ("no_commit", "1"), ("skills", r#"["a"]"#)]);
    assert!(!set_capability_surface(&conn, "s", &CapabilitySurface::default()).unwrap(), "an empty patch writes nothing");
    assert_eq!(session_column(&conn, "s", "last_activity").as_deref(), Some("old"));

    let patch = CapabilitySurface {
        browser_testing: Some(true),
        connections: Some(vec!["c1".into()]),
        capabilities: Some(vec![json!({"slug": "x"})]),
        skills: Maybe::Null,
        ..Default::default()
    };
    assert!(set_capability_surface(&conn, "s", &patch).unwrap());
    assert_eq!(session_column(&conn, "s", "browser_testing").as_deref(), Some("1"));
    assert_eq!(session_column(&conn, "s", "connections").as_deref(), Some(r#"["c1"]"#));
    assert_eq!(session_column(&conn, "s", "capabilities").as_deref(), Some(r#"[{"slug":"x"}]"#));
    assert_eq!(session_column(&conn, "s", "skills"), None, "Null clears the subset, which reads as deliver all");
    assert_eq!(session_column(&conn, "s", "no_commit").as_deref(), Some("1"), "an unnamed column keeps its value");
    assert_ne!(session_column(&conn, "s", "last_activity").as_deref(), Some("old"));

    set_capability_surface(&conn, "s", &CapabilitySurface { skills: Maybe::Value(vec!["b".into()]), ..Default::default() }).unwrap();
    assert_eq!(session_column(&conn, "s", "skills").as_deref(), Some(r#"["b"]"#));
}

#[test]
fn a_lineage_patch_keeps_absent_fields_and_clears_null_ones() {
    let conn = mem();
    seed_session(&conn, "s", &[("role", "worker"), ("task_id", "t"), ("branch", "b"), ("gen", "2")]);
    let patch = Lineage { task_id: Maybe::Null, worktree_path: Maybe::Value("/w".into()), gen: Some(3), ..Default::default() };
    assert!(set_orchestration(&conn, "s", &patch).unwrap());
    assert_eq!(session_column(&conn, "s", "role").as_deref(), Some("worker"));
    assert_eq!(session_column(&conn, "s", "task_id"), None);
    assert_eq!(session_column(&conn, "s", "worktree_path").as_deref(), Some("/w"));
    assert_eq!(session_column(&conn, "s", "branch").as_deref(), Some("b"));
    assert_eq!(session_column(&conn, "s", "gen").as_deref(), Some("3"));
    assert!(!set_orchestration(&conn, "s", &Lineage::default()).unwrap());
}

#[test]
fn context_counters_keep_the_stored_model_when_a_reading_has_none() {
    let conn = mem();
    seed_session(&conn, "s", &[("model", "m1")]);
    assert!(set_context_counters(&conn, "s", &counters(10, None)).unwrap());
    assert_eq!(session_column(&conn, "s", "model").as_deref(), Some("m1"));
    assert_eq!(session_column(&conn, "s", "ctx_input_tokens").as_deref(), Some("10"));
    set_context_counters(&conn, "s", &counters(20, Some("m2"))).unwrap();
    assert_eq!(session_column(&conn, "s", "model").as_deref(), Some("m2"));
}

#[test]
fn the_sampler_write_needs_a_busy_row_and_an_unchanged_stamp_and_an_unmeasured_row_matches_none() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    assert!(!set_context_counters_if_unchanged(&conn, "s", &counters(1, None), None).unwrap(), "not busy");
    set_busy(&conn, "s", true).unwrap();
    assert!(!set_context_counters_if_unchanged(&conn, "s", &counters(1, None), Some("stale")).unwrap(), "stamp differs");
    assert!(set_context_counters_if_unchanged(&conn, "s", &counters(1, None), None).unwrap(), "NULL is equal to NULL");
    let stamp = session_column(&conn, "s", "ctx_updated_at").unwrap();
    assert!(!set_context_counters_if_unchanged(&conn, "s", &counters(2, None), None).unwrap(), "the first write moved the stamp");
    assert!(set_context_counters_if_unchanged(&conn, "s", &counters(2, None), Some(&stamp)).unwrap());
}

const RACERS: usize = 8;

async fn busy_session(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_session(c, "s", &[("busy", "1")]);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_samplers_holding_one_stamp_have_exactly_one_winner() {
    let (store, _home) = busy_session("cas-race").await;
    let results = race(RACERS, |i| store.session_set_context_counters_if_unchanged("s".into(), counters(i as i64, None), None)).await;
    assert_eq!(results.iter().filter(|r| *r.as_ref().unwrap()).count(), 1);
}

#[tokio::test]
async fn a_sampler_split_into_read_then_write_admits_every_racer() {
    let (store, _home) = busy_session("cas-split").await;
    let store = &store;
    let gate = barrier(RACERS);
    let results = race(RACERS, |i| {
        let gate = gate.clone();
        async move {
            let seen = store.call(|c| Ok(session_column(c, "s", "ctx_updated_at"))).await.unwrap();
            gate.wait().await;
            seen.is_none() && store.session_set_context_counters("s".into(), counters(i as i64, None)).await.unwrap()
        }
    })
    .await;
    assert_eq!(results.iter().filter(|won| **won).count(), RACERS, "every racer saw the stamp unchanged before any wrote");
}

#[tokio::test]
async fn racing_turn_completions_each_count() {
    let (store, _home) = busy_session("turn-race").await;
    race(RACERS, |_| store.session_increment_turn_seq("s".into())).await;
    let turns = store.call(|c| Ok(session_column(c, "s", "turn_seq"))).await.unwrap();
    assert_eq!(turns.as_deref(), Some("8"));
}

#[tokio::test]
async fn a_turn_counter_split_into_read_then_write_loses_every_increment_but_one() {
    let (store, _home) = busy_session("turn-split").await;
    let store = &store;
    let gate = barrier(RACERS);
    race(RACERS, |_| {
        let gate = gate.clone();
        async move {
            let seen: i64 = store.call(|c| Ok(session_column(c, "s", "turn_seq").unwrap().parse().unwrap())).await.unwrap();
            gate.wait().await;
            store.call(move |c| Ok(c.execute("UPDATE sessions SET turn_seq = ? WHERE id = 's'", [seen + 1])?)).await.unwrap();
        }
    })
    .await;
    let turns = store.call(|c| Ok(session_column(c, "s", "turn_seq"))).await.unwrap();
    assert_eq!(turns.as_deref(), Some("1"));
}

fn seed_for_recovery(conn: &Connection) {
    seed_session(conn, "live", &[("process_state", "live"), ("busy", "1")]);
    seed_session(conn, "starting", &[("process_state", "starting")]);
    seed_session(conn, "exited", &[("process_state", "exited")]);
    seed_session(conn, "none", &[]);
}

fn states(conn: &Connection) -> Vec<(String, String)> {
    crate::repo::query_all(conn, "SELECT id, process_state FROM sessions ORDER BY id", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
}

#[test]
fn boot_recovery_returns_the_rows_as_they_were_and_leaves_no_session_live() {
    let conn = mem();
    seed_for_recovery(&conn);
    let stale = recover_stale(&conn).unwrap();
    let mut seen: Vec<_> = stale.iter().map(|s| (s.id.as_str(), s.process_state.as_str(), s.busy)).collect();
    seen.sort();
    assert_eq!(seen, [("live", "live", true), ("starting", "starting", false)]);
    let after: Vec<_> = states(&conn).into_iter().map(|(id, state)| format!("{id}={state}")).collect();
    assert_eq!(after, ["exited=exited", "live=exited", "none=none", "starting=exited"]);
    assert_eq!(session_column(&conn, "live", "busy").as_deref(), Some("0"));
}

#[tokio::test]
async fn recovery_split_into_read_then_flip_flips_a_session_it_never_reported() {
    let (store, _home) = booted("recover-split").await;
    store
        .call(|c| {
            seed_for_recovery(c);
            Ok(())
        })
        .await
        .unwrap();
    let seen = store.call(|c| Ok(crate::sessions::query(c, "process_state IN ('live','starting')", [])?.len())).await.unwrap();
    store.call(|c| Ok(c.execute("UPDATE sessions SET process_state = 'live' WHERE id = 'none'", [])?)).await.unwrap();
    store
        .call(|c| Ok(c.execute("UPDATE sessions SET process_state = 'exited' WHERE process_state IN ('live','starting')", [])?))
        .await
        .unwrap();
    let exited = store.call(|c| Ok(session_column(c, "none", "process_state"))).await.unwrap();
    assert_eq!((seen, exited.as_deref()), (2, Some("exited")), "'none' went live between the read and the flip: flipped, never reported");
}

#[tokio::test]
async fn the_real_recovery_reports_exactly_what_it_flips() {
    let (store, _home) = booted("recover-real").await;
    store
        .call(|c| {
            seed_for_recovery(c);
            Ok(())
        })
        .await
        .unwrap();
    let late = store.call(|c| Ok(c.execute("UPDATE sessions SET process_state = 'live' WHERE id = 'none'", [])?));
    let (late, stale) = tokio::join!(late, store.session_recover_stale());
    late.unwrap();
    let reported: Vec<String> = stale.unwrap().into_iter().map(|s| s.id).collect();
    let flipped = store
        .call(|c| Ok(states(c).into_iter().filter(|(_, state)| state == "exited").map(|(id, _)| id).collect::<Vec<_>>()))
        .await
        .unwrap();
    for id in &reported {
        assert!(flipped.contains(id), "{id} reported but not exited");
    }
    for id in flipped.iter().filter(|id| id.as_str() != "exited") {
        assert!(reported.contains(id), "{id} exited but not reported");
    }
}

#[test]
fn the_worktree_list_and_the_resume_list_filter_as_their_names_say() {
    let conn = mem();
    seed_session(&conn, "wt-live", &[("process_state", "live"), ("worktree_path", "/w")]);
    seed_session(&conn, "no-wt", &[("process_state", "live")]);
    seed_session(&conn, "wt-exited", &[("process_state", "exited"), ("worktree_path", "/w2")]);
    let ids = |rows: Vec<Session>| rows.into_iter().map(|s| s.id).collect::<Vec<_>>();
    assert_eq!(ids(live_worktree_sessions(&conn, "p").unwrap()), ["wt-live"]);
    assert!(live_worktree_sessions(&conn, "other").unwrap().is_empty());

    seed_session(&conn, "resumable", &[("engine_session_id", "e"), ("resumability", "resumable")]);
    seed_session(&conn, "dead", &[("engine_session_id", "e2"), ("resumability", "dead")]);
    assert_eq!(ids(resume_candidates(&conn).unwrap()), ["resumable"]);
}
