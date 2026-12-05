use serde_json::{json, Value};

use super::*;
use crate::commondir::tests::barrier;
use crate::events::recorded as events;
use crate::testing::{booted, insert_project, mem, race};

const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C: &str = "cccccccccccccccccccccccccccccccccccccccc";

fn wm(branch: &str, sha: &str) -> Watermark {
    Watermark { branch: branch.into(), sha: sha.into() }
}

/// `record_landed_commit` split into "insert the row" and "seed the boundary" (explicit phases, one connection): a rebind
/// purging the scope between them leaves the stale seed writing the OLD repo's base into the new scope, and the
/// boundary is write-once, so nothing corrects it.
#[test]
fn a_landing_split_into_row_then_seed_seeds_a_purged_scope_with_a_stale_base() {
    let conn = project_conn();
    let key = scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary");
    let had_prior = conn
        .query_row("SELECT 1 FROM mainline_landed_commits WHERE project_id = 'p' AND repo_key = 'primary' LIMIT 1", [], |_| Ok(()))
        .optional()
        .unwrap()
        .is_some();
    conn.execute("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('p','primary','main','a1','old-base','x')", [])
        .unwrap();
    conn.execute("DELETE FROM mainline_landed_commits", []).unwrap();
    meta::delete(&conn, &key).unwrap();
    if !had_prior && meta::get(&conn, &key).unwrap().is_none() {
        meta::set(&conn, &key, "old-base").unwrap();
    }
    assert_eq!(meta::get(&conn, &key).unwrap().as_deref(), Some("old-base"), "the split seed outlived the purge that removed its row");
    assert_eq!(
        crate::testing::count(&conn, "SELECT count(*) FROM mainline_landed_commits"),
        0,
        "with no landing in the new scope to own it"
    );
    land(&conn, "main", "n1", "new-base", None);
    assert_eq!(meta::get(&conn, &key).unwrap().as_deref(), Some("old-base"), "write-once: the new scope's first landing cannot correct it");
}

/// The one-closure path: a landing before the purge is purged with the scope, one after it is a new-scope landing that
/// seeds its own base.
#[test]
fn a_landing_in_one_closure_is_purged_with_its_scope_or_seeds_the_new_one() {
    let conn = project_conn();
    let key = scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary");
    land(&conn, "main", "a1", "old-base", None);
    conn.execute("DELETE FROM mainline_landed_commits", []).unwrap();
    meta::delete(&conn, &key).unwrap();
    assert_eq!(meta::get(&conn, &key).unwrap(), None, "the landing before the purge left nothing behind");
    land(&conn, "main", "n1", "new-base", None);
    assert_eq!(meta::get(&conn, &key).unwrap().as_deref(), Some("new-base"));
}

fn project_conn() -> Connection {
    let conn = mem();
    insert_project(&conn, "p");
    conn
}

fn seed_alert(conn: &Connection, marker: &str) {
    meta::set(conn, &scoped_key(WATERMARK_PREFIX, "p", "primary"), &wm("main", SHA_A).to_json().to_string()).unwrap();
    meta::set(conn, &scoped_key(BOOT_ALERT_PREFIX, "p", "primary"), marker).unwrap();
    for prefix in [DIVERT_EPISODE_PREFIX, DEFER_STREAK_PREFIX, FINALIZE_SKIP_PREFIX] {
        meta::set(conn, &scoped_key(prefix, "p", "primary"), "x").unwrap();
    }
}

fn land(conn: &Connection, branch: &str, tip: &str, base: &str, worker: Option<(&str, &str)>) {
    record_landed_commit(
        conn,
        &LandedCommit {
            project_id: "p",
            repo_key: "primary",
            branch,
            tip,
            base,
            worker_landed_tip: worker.map(|w| w.1),
            worker_branch: worker.map(|w| w.0),
        },
    )
    .unwrap();
}

#[test]
fn reset_with_nothing_stored_and_nothing_adopted_files_no_event() {
    let conn = project_conn();
    assert!(!reset(&conn, "p", "primary", None).unwrap());
    assert!(events(&conn).is_empty());
}

#[test]
fn reset_discards_every_watermark_key_family_and_files_one_event_with_the_unread_alert() {
    let conn = project_conn();
    seed_alert(&conn, r#"{"branch":"b","from":"f","to":"t","evidence":["branch-diverted"],"suspectShas":["s"],"extra":1}"#);
    set_branch_trust(&conn, "p", "primary", "main", SHA_B).unwrap();
    assert!(reset(&conn, "p", "primary", None).unwrap());
    for prefix in [WATERMARK_PREFIX, BOOT_ALERT_PREFIX, DIVERT_EPISODE_PREFIX, DEFER_STREAK_PREFIX, FINALIZE_SKIP_PREFIX] {
        assert_eq!(meta::get(&conn, &scoped_key(prefix, "p", "primary")).unwrap(), None, "{prefix}");
    }
    assert_eq!(branch_trust(&conn, "p", "primary", "main").unwrap().as_deref(), Some(SHA_B), "a reset keeps branch trust");
    let evs = events(&conn);
    assert_eq!(evs.len(), 1);
    assert_eq!(evs[0].0, "");
    assert_eq!(
        evs[0].1.to_string(),
        json!({
            "projectId": "p", "repoKey": "primary", "source": "human-reset", "severity": "high", "reset": true,
            "reason": "mainline watermark reset by a human; an unread mainline alert was discarded by the reset",
            "previousWatermark": {"branch": "main", "sha": SHA_A},
            "discardedAlert": {"branch": "b", "from": "f", "to": "t", "evidence": ["branch-diverted"], "suspectShas": ["s"]},
        })
        .to_string()
    );
}

#[test]
fn an_alert_already_nudged_or_unparseable_is_not_unread() {
    for marker in [r#"{"branch":"b","nudgedAt":"2026-01-01T00:00:00.000Z"}"#, "not json", ""] {
        let conn = project_conn();
        seed_alert(&conn, marker);
        assert!(reset(&conn, "p", "primary", None).unwrap());
        let detail = &events(&conn)[0].1;
        assert_eq!(detail["severity"], "low", "{marker}");
        assert!(detail.get("discardedAlert").is_none(), "{marker}");
    }
}

#[test]
fn a_non_object_truthy_marker_counts_as_unread_with_an_empty_discard_and_a_falsy_one_does_not() {
    let conn = project_conn();
    seed_alert(&conn, "5");
    reset(&conn, "p", "primary", None).unwrap();
    let detail = &events(&conn)[0].1;
    assert_eq!(detail["severity"], "high");
    assert_eq!(detail["discardedAlert"], json!({}));
    let conn = project_conn();
    seed_alert(&conn, "0");
    reset(&conn, "p", "primary", None).unwrap();
    assert_eq!(events(&conn)[0].1["severity"], "low");
}

#[test]
fn an_unparseable_stored_watermark_is_carried_as_a_200_unit_excerpt() {
    let conn = project_conn();
    meta::set(&conn, &scoped_key(WATERMARK_PREFIX, "p", "primary"), &"é".repeat(300)).unwrap();
    reset(&conn, "p", "primary", None).unwrap();
    let detail = &events(&conn)[0].1;
    assert_eq!(detail["previousWatermarkRaw"], json!("é".repeat(200)));
    assert!(detail.get("previousWatermark").is_none());
}

#[test]
fn a_watermark_with_a_short_or_uppercase_sha_is_unparseable() {
    for sha in ["abc", &"A".repeat(40), &"a".repeat(65)] {
        assert_eq!(parse_watermark(&json!({"branch": "main", "sha": sha}).to_string()), None, "{sha}");
    }
    assert_eq!(parse_watermark(&json!({"branch": "main", "sha": "a".repeat(64)}).to_string()), Some(wm("main", &"a".repeat(64))));
}

#[test]
fn reset_adopting_a_branch_stamps_its_trust_even_with_nothing_to_discard() {
    let conn = project_conn();
    assert!(reset(&conn, "p", "primary", Some(&wm("trunk", SHA_C))).unwrap());
    assert_eq!(branch_trust(&conn, "p", "primary", "trunk").unwrap().as_deref(), Some(SHA_C));
    assert_eq!(events(&conn)[0].1["adoptedTrust"], json!({"branch": "trunk", "sha": SHA_C}));
}

#[test]
fn repoint_stamps_watermark_and_trust_and_names_the_previous_one() {
    let conn = project_conn();
    meta::set(&conn, &scoped_key(WATERMARK_PREFIX, "p", "primary"), &wm("main", SHA_A).to_json().to_string()).unwrap();
    repoint(&conn, "p", "primary", &wm("dev", SHA_B), "mgr-1").unwrap();
    assert_eq!(
        meta::get(&conn, &scoped_key(WATERMARK_PREFIX, "p", "primary")).unwrap().unwrap(),
        format!(r#"{{"branch":"dev","sha":"{SHA_B}"}}"#)
    );
    assert_eq!(branch_trust(&conn, "p", "primary", "dev").unwrap().as_deref(), Some(SHA_B));
    let evs = events(&conn);
    assert_eq!(evs[0].0, "mgr-1");
    assert_eq!(
        evs[0].1.to_string(),
        json!({
            "projectId": "p", "repoKey": "primary", "source": "manager-checkout", "severity": "low", "reset": true,
            "reason": "mainline watermark re-pointed to \"dev\" by a manager-initiated project_checkout_branch",
            "newWatermark": {"branch": "dev", "sha": SHA_B},
            "previousWatermark": {"branch": "main", "sha": SHA_A},
        })
        .to_string()
    );
}

#[test]
fn branch_trust_reads_only_an_object_id() {
    let conn = project_conn();
    set_branch_trust(&conn, "p", "primary", "m", "not-a-sha").unwrap();
    assert_eq!(branch_trust(&conn, "p", "primary", "m").unwrap(), None);
    assert_eq!(branch_trust(&conn, "p", "primary", "absent").unwrap(), None);
    set_branch_trust(&conn, "p", "primary", "m", SHA_A).unwrap();
    assert_eq!(branch_trust(&conn, "p", "primary", "m").unwrap().as_deref(), Some(SHA_A));
}

#[test]
fn a_failed_event_append_rolls_the_reset_and_the_repoint_back() {
    let conn = project_conn();
    seed_alert(&conn, "{}");
    conn.execute_batch("CREATE TRIGGER no_events BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    reset(&conn, "p", "primary", Some(&wm("x", SHA_C))).unwrap_err();
    repoint(&conn, "p", "primary", &wm("dev", SHA_B), "m").unwrap_err();
    assert!(meta::get(&conn, &scoped_key(WATERMARK_PREFIX, "p", "primary")).unwrap().unwrap().contains(SHA_A));
    assert!(meta::get(&conn, &scoped_key(DEFER_STREAK_PREFIX, "p", "primary")).unwrap().is_some());
    assert_eq!(branch_trust(&conn, "p", "primary", "x").unwrap(), None);
    assert_eq!(branch_trust(&conn, "p", "primary", "dev").unwrap(), None);
}

#[test]
fn the_first_ledger_row_of_a_scope_seeds_the_boundary_once() {
    let conn = project_conn();
    let key = scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary");
    land(&conn, "main", "t1", "b0", None);
    land(&conn, "main", "t2", "t1", None);
    assert_eq!(meta::get(&conn, &key).unwrap().as_deref(), Some("b0"));
    land(&conn, "other", "t3", "t2", None);
    assert_eq!(meta::get(&conn, &key).unwrap().as_deref(), Some("b0"));
    assert_eq!(meta::get(&conn, &scoped_key(GONE_BOUNDARY_PREFIX, "p", "repo2")).unwrap(), None);
}

#[test]
fn a_failed_boundary_seed_takes_the_ledger_row_with_it() {
    let conn = project_conn();
    conn.execute_batch(
        "CREATE TRIGGER no_boundary BEFORE INSERT ON app_meta WHEN NEW.key LIKE 'gone-branch-ledger-boundary:%' BEGIN SELECT RAISE(ABORT, 'no'); END;",
    )
    .unwrap();
    record_landed_commit(
        &conn,
        &LandedCommit {
            project_id: "p",
            repo_key: "primary",
            branch: "main",
            tip: "t",
            base: "b",
            worker_landed_tip: None,
            worker_branch: None,
        },
    )
    .unwrap_err();
    let rows: i64 = conn.query_row("SELECT count(*) FROM mainline_landed_commits", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, 0);
}

#[test]
fn the_boundary_is_seeded_lazily_from_the_oldest_row_when_a_scope_predates_it() {
    let conn = project_conn();
    for (tip, base) in [("t1", "b0"), ("t2", "t1")] {
        conn.execute(
            "INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('p','primary','main',?,?,'x')",
            [tip, base],
        )
        .unwrap();
    }
    assert_eq!(gone_boundary(&conn, "p", "primary").unwrap().as_deref(), Some("b0"));
    conn.execute("DELETE FROM mainline_landed_commits WHERE tip = 't1'", []).unwrap();
    assert_eq!(gone_boundary(&conn, "p", "primary").unwrap().as_deref(), Some("b0"), "fixed once written");
    assert_eq!(gone_boundary(&conn, "p", "none").unwrap(), None);
}

#[test]
fn the_verified_landed_tip_fails_closed_on_disagreement_and_ignores_unstamped_rows() {
    let conn = project_conn();
    land(&conn, "main", "sq", "b", None);
    assert_eq!(verified_landed_tip(&conn, "p", "primary", "sq").unwrap(), None);
    land(&conn, "main", "sq", "b", Some(("w", "w1")));
    assert_eq!(verified_landed_tip(&conn, "p", "primary", "sq").unwrap().as_deref(), Some("w1"));
    land(&conn, "main", "sq", "b", Some(("w", "w1")));
    assert_eq!(verified_landed_tip(&conn, "p", "primary", "sq").unwrap().as_deref(), Some("w1"), "agreeing duplicates are one value");
    land(&conn, "main", "sq", "b", Some(("w", "w2")));
    assert_eq!(verified_landed_tip(&conn, "p", "primary", "sq").unwrap(), None);
}

#[test]
fn a_worker_tip_lookup_needs_the_branch_and_the_tip_together_and_the_two_ledgers_to_agree() {
    let conn = project_conn();
    land(&conn, "main", "sq", "b", Some(("w", "w1")));
    assert_eq!(landed_commit_for_worker_tip(&conn, "p", "primary", "w", "w1").unwrap().as_deref(), Some("sq"));
    assert_eq!(
        landed_commit_for_worker_tip(&conn, "p", "primary", "fork", "w1").unwrap(),
        None,
        "a fork sharing the tip is not the branch"
    );
    record_batch_landed_worker_tip(&conn, "p", "primary", "w", "w1", "other").unwrap();
    assert_eq!(landed_commit_for_worker_tip(&conn, "p", "primary", "w", "w1").unwrap(), None, "disagreement fails closed");
    record_batch_landed_worker_tip(&conn, "p", "primary", "bw", "b1", "bsq").unwrap();
    assert_eq!(landed_commit_for_worker_tip(&conn, "p", "primary", "bw", "b1").unwrap().as_deref(), Some("bsq"));
    let batch_row_is_not_on_the_trust_ledger: i64 =
        conn.query_row("SELECT count(*) FROM mainline_landed_commits WHERE tip = 'bsq'", [], |r| r.get(0)).unwrap();
    assert_eq!(batch_row_is_not_on_the_trust_ledger, 0);
    assert!(has_any_for_branch(&conn, "p", "primary", "bw").unwrap());
    assert!(has_any_for_branch(&conn, "p", "primary", "w").unwrap());
    assert!(!has_any_for_branch(&conn, "p", "primary", "nope").unwrap());
}

#[test]
fn the_branch_only_lookup_takes_the_newest_landing_across_both_ledgers_and_solo_wins_a_tie() {
    let conn = project_conn();
    conn.execute_batch(
        "INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at, worker_landed_tip, worker_branch)
           VALUES ('p','primary','main','solo-old','b','2026-01-01T00:00:00.000Z','w1','w'), ('p','primary','main','solo-new','b','2026-01-03T00:00:00.000Z','w2','w');
         INSERT INTO batch_landed_worker_tips (project_id, repo_key, worker_branch, worker_landed_tip, landed_sha, landed_at)
           VALUES ('p','primary','w','w3','batch-mid','2026-01-02T00:00:00.000Z');",
    )
    .unwrap();
    assert_eq!(landed_commit_by_worker_branch(&conn, "p", "primary", "w").unwrap().as_deref(), Some("solo-new"));
    conn.execute("UPDATE batch_landed_worker_tips SET landed_at = '2026-01-03T00:00:00.000Z'", []).unwrap();
    assert_eq!(landed_commit_by_worker_branch(&conn, "p", "primary", "w").unwrap().as_deref(), Some("solo-new"), "tie goes to solo");
    conn.execute("UPDATE batch_landed_worker_tips SET landed_at = '2026-01-04T00:00:00.000Z'", []).unwrap();
    assert_eq!(landed_commit_by_worker_branch(&conn, "p", "primary", "w").unwrap().as_deref(), Some("batch-mid"));
    assert_eq!(landed_commit_by_worker_branch(&conn, "p", "primary", "none").unwrap(), None);
}

#[test]
fn the_ledger_walk_follows_base_links_per_branch_and_caps_the_hops() {
    let conn = project_conn();
    land(&conn, "main", "t1", "t0", None);
    land(&conn, "main", "t2", "t1", None);
    assert!(ledger_reachable(&conn, "p", "primary", "main", "t2", "t0").unwrap());
    assert!(ledger_reachable(&conn, "p", "primary", "main", "t2", "t2").unwrap());
    assert!(!ledger_reachable(&conn, "p", "primary", "main", "forged", "t0").unwrap());
    assert!(!ledger_reachable(&conn, "p", "primary", "dev", "t2", "t0").unwrap(), "another branch's rows do not count");
    for i in 0..60 {
        land(&conn, "long", &format!("l{}", i + 1), &format!("l{i}"), None);
    }
    assert!(ledger_reachable(&conn, "p", "primary", "long", "l50", "l0").unwrap(), "50 hops is the last that reaches");
    assert!(!ledger_reachable(&conn, "p", "primary", "long", "l51", "l0").unwrap(), "51 hops fails closed");
}

#[test]
fn gone_row_reads_are_scoped_and_an_empty_tip_list_reads_nothing() {
    let conn = project_conn();
    assert_eq!(gone_max_row_id(&conn, "p", "primary").unwrap(), None);
    land(&conn, "main", "t1", "b0", None);
    land(&conn, "dev", "t2", "t1", None);
    assert_eq!(gone_rows_by_tips(&conn, "p", "primary", &[]).unwrap(), vec![]);
    let rows = gone_rows_by_tips(&conn, "p", "primary", &["t1".into(), "t2".into(), "zz".into()]).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(gone_rows_by_tips(&conn, "p", "repo2", &["t1".into()]).unwrap(), vec![]);
    assert_eq!(gone_max_row_id(&conn, "p", "primary").unwrap(), Some(2));
}

fn file(conn: &Connection, ts: &str, detail: Value) {
    conn.execute(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES (?, ?, '', 'mainline_moved_outside_loom', ?, (SELECT COALESCE(MAX(seq),0)+1 FROM orchestration_events))",
        [crate::migrate::new_id(), ts.to_string(), detail.to_string()],
    )
    .unwrap();
}

#[test]
fn the_dedupe_reads_match_their_own_source_scope_and_time_window() {
    let conn = project_conn();
    let base = json!({"projectId": "p", "repoKey": "primary", "branch": "main", "from": "f", "to": "t"});
    let with = |source: &str| {
        let mut d = base.clone();
        d["source"] = json!(source);
        d
    };
    file(&conn, "2026-01-02T00:00:00.000Z", with("manager-checkout-precheck"));
    assert!(has_manager_checkout_refusal(&conn, "p", "primary", "main", "f", "t", None).unwrap());
    assert!(has_manager_checkout_refusal(&conn, "p", "primary", "main", "f", "t", Some("2026-01-02T00:00:00.000Z")).unwrap());
    assert!(!has_manager_checkout_refusal(&conn, "p", "primary", "main", "f", "t", Some("2026-01-03T00:00:00.000Z")).unwrap());
    assert!(!has_manager_checkout_refusal(&conn, "p", "primary", "main", "f", "other-to", None).unwrap());
    assert!(!has_manager_checkout_refusal(&conn, "p", "repo2", "main", "f", "t", None).unwrap());
    assert!(!has_landing_trust_freeze(&conn, "p", "primary", "main", "f", None).unwrap());
    file(&conn, "2026-01-02T00:00:00.000Z", with("landing-trust-freeze"));
    assert!(has_landing_trust_freeze(&conn, "p", "primary", "main", "f", None).unwrap());
    assert_eq!(last_human_reset_ts(&conn, "p", "primary").unwrap(), None);
    file(&conn, "2026-01-05T00:00:00.000Z", with("human-reset"));
    file(&conn, "2026-01-04T00:00:00.000Z", with("human-reset"));
    assert_eq!(
        last_human_reset_ts(&conn, "p", "primary").unwrap().as_deref(),
        Some("2026-01-04T00:00:00.000Z"),
        "the highest seq, not the latest ts"
    );
}

#[test]
fn the_divert_dedupe_needs_branch_diverted_evidence_and_the_same_blocking_occupant() {
    let conn = project_conn();
    let mut d = json!({"projectId": "p", "repoKey": "primary", "from": "f", "to": "t", "branch": "main",
                       "blockedBy": {"from": "bf", "to": "bt"}, "evidence": ["other"]});
    file(&conn, "2026-01-02T00:00:00.000Z", d.clone());
    assert!(!has_divert_event(&conn, "p", "primary", "f", "t", "main", "bf", "bt", None).unwrap());
    d["evidence"] = json!(["x", "branch-diverted"]);
    file(&conn, "2026-01-02T00:00:00.000Z", d);
    assert!(has_divert_event(&conn, "p", "primary", "f", "t", "main", "bf", "bt", None).unwrap());
    assert!(!has_divert_event(&conn, "p", "primary", "f", "t", "main", "bf", "other", None).unwrap());
    assert!(!has_divert_event(&conn, "p", "primary", "f", "t", "main", "bf", "bt", Some("2026-02-01T00:00:00.000Z")).unwrap());
}

#[test]
fn project_has_repo_key_knows_primary_and_the_registry() {
    let mut p = loom_contract::project::Project {
        id: "p".into(),
        name: "p".into(),
        repo_path: "/r".into(),
        vault_path: "/v".into(),
        config: json!({}),
        created_at: "t".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![json!({"key": "docs", "path": "/d"})],
        vault_only: false,
    };
    assert!(project_has_repo_key(&p, "primary") && project_has_repo_key(&p, "docs") && !project_has_repo_key(&p, "x"));
    p.repos.clear();
    assert!(!project_has_repo_key(&p, "docs"));
}

async fn store_with_project() -> (Store, crate::testing::TempDir) {
    let (store, home) = booted("mainline").await;
    store
        .call(|c| {
            insert_project(c, "p");
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

/// Each repoint reports the watermark it replaced. That chain is only intact when the read of the old watermark and the
/// write of the new one are the same closure.
fn chain_is_intact(evs: &[(String, Value)], first_from: Option<&str>) -> bool {
    let mut expected = first_from.map(String::from);
    evs.iter().all(|(_, d)| {
        let got = d.get("previousWatermark").map(|p| p["branch"].as_str().unwrap().to_string());
        let ok = got == expected;
        expected = Some(d["newWatermark"]["branch"].as_str().unwrap().to_string());
        ok
    })
}

#[tokio::test]
async fn concurrent_repoints_each_name_the_watermark_they_replaced() {
    let (store, _home) = store_with_project().await;
    race(8, |i| store.mainline_watermark_repoint("p".into(), "primary".into(), wm(&format!("b{i}"), SHA_A), format!("m{i}"))).await;
    let evs = store.call(|c| Ok(events(c))).await.unwrap();
    assert_eq!(evs.len(), 8);
    assert!(chain_is_intact(&evs, None));
}

#[tokio::test]
async fn a_repoint_split_across_two_calls_breaks_the_chain() {
    let (store, _home) = store_with_project().await;
    let store = &store;
    let gate = barrier(8);
    race(8, |i| {
        let gate = gate.clone();
        async move {
            let found = store.call(|c| read_state(c, "p", "primary").map(|f| f.previous.map(|w| w.branch))).await.unwrap();
            gate.wait().await;
            store
                .call(move |c| {
                    in_tx(c, |tx| {
                        delete_state(tx, "p", "primary")?;
                        meta::set(tx, &scoped_key(WATERMARK_PREFIX, "p", "primary"), &wm(&format!("b{i}"), SHA_A).to_json().to_string())?;
                        let mut detail = json!({"newWatermark": {"branch": format!("b{i}"), "sha": SHA_A}});
                        if let Some(prev) = found {
                            detail["previousWatermark"] = json!({"branch": prev, "sha": SHA_A});
                        }
                        append(tx, &NewEvent { manager_session_id: "", kind: EVENT_KIND, detail, ..Default::default() }).map(|_| ())
                    })
                })
                .await
        }
    })
    .await;
    let evs = store.call(|c| Ok(events(c))).await.unwrap();
    assert!(!chain_is_intact(&evs, None), "the split variant must lose updates, or the test above proves nothing");
}

#[tokio::test]
async fn concurrent_landings_seed_the_boundary_with_the_first_rows_base_and_never_move_it() {
    let (store, _home) = store_with_project().await;
    race(8, |i| {
        store.mainline_record_landed_commit(OwnedLandedCommit {
            project_id: "p".into(),
            repo_key: "primary".into(),
            branch: "main".into(),
            tip: format!("t{i}"),
            base: format!("b{i}"),
            worker_landed_tip: None,
            worker_branch: None,
        })
    })
    .await
    .into_iter()
    .for_each(|r| r.unwrap());
    let (boundary, oldest_base) = store
        .call(|c| {
            let oldest = c.query_row("SELECT base FROM mainline_landed_commits ORDER BY id LIMIT 1", [], |r| r.get::<_, String>(0))?;
            Ok((meta::get(c, &scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary"))?, oldest))
        })
        .await
        .unwrap();
    assert_eq!(boundary, Some(oldest_base));
}

#[tokio::test]
async fn concurrent_lazy_boundary_reads_agree_on_the_oldest_row() {
    let (store, _home) = store_with_project().await;
    store
        .call(|c| {
            for (tip, base) in [("t1", "b0"), ("t2", "t1")] {
                c.execute(
                    "INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('p','primary','main',?,?,'x')",
                    [tip, base],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();
    let got = race(8, |_| store.mainline_gone_boundary("p".into(), "primary".into())).await;
    assert!(got.into_iter().all(|g| g.unwrap().as_deref() == Some("b0")));
}

/// A write-once seed split into "read the oldest base" and "write it" overwrites a newer boundary after a rebind
/// purged the scope and a landing seeded a new one (c013e8a5/c13666c6: written once, never moved). The one-closure
/// `gone_boundary` reads and writes together, so no purge can fall between.
#[tokio::test]
async fn a_boundary_seed_split_across_two_calls_overwrites_a_newer_boundary() {
    let (store, _home) = store_with_project().await;
    store
        .call(|c| {
            c.execute("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('p','primary','main','t1','b0','x')", [])?;
            Ok(())
        })
        .await
        .unwrap();
    let stale = store
        .call(|c| Ok(c.query_row("SELECT base FROM mainline_landed_commits ORDER BY id LIMIT 1", [], |r| r.get::<_, String>(0))?))
        .await
        .unwrap();
    store
        .call(|c| {
            c.execute("DELETE FROM mainline_landed_commits", [])?;
            record_landed_commit(
                c,
                &LandedCommit {
                    project_id: "p",
                    repo_key: "primary",
                    branch: "main",
                    tip: "t9",
                    base: "b9",
                    worker_landed_tip: None,
                    worker_branch: None,
                },
            )
        })
        .await
        .unwrap();
    let key = scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary");
    assert_eq!(
        store
            .call({
                let key = key.clone();
                move |c| meta::get(c, &key)
            })
            .await
            .unwrap()
            .as_deref(),
        Some("b9")
    );
    store
        .call({
            let (key, stale) = (key.clone(), stale.clone());
            move |c| meta::set(c, &key, &stale)
        })
        .await
        .unwrap();
    let after_split = store
        .call({
            let key = key.clone();
            move |c| meta::get(c, &key)
        })
        .await
        .unwrap();
    assert_eq!(after_split.as_deref(), Some("b0"), "the split second half moved a boundary that must never move");
    let whole = store.mainline_gone_boundary("p".into(), "primary".into()).await.unwrap();
    assert_eq!(
        whole.as_deref(),
        Some("b0"),
        "and the one-closure read then reports the stored value, which is why the write must not be split"
    );
}

/// With the whole read-and-seed in one closure the same history ends on the newest scope's own boundary.
#[tokio::test]
async fn the_one_closure_boundary_read_after_a_purge_seeds_the_new_scope() {
    let (store, _home) = store_with_project().await;
    store
        .call(|c| {
            c.execute("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('p','primary','main','t1','b0','x')", [])?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(store.mainline_gone_boundary("p".into(), "primary".into()).await.unwrap().as_deref(), Some("b0"));
    store
        .call(|c| {
            c.execute("DELETE FROM mainline_landed_commits", [])?;
            meta::delete(c, &scoped_key(GONE_BOUNDARY_PREFIX, "p", "primary"))?;
            record_landed_commit(
                c,
                &LandedCommit {
                    project_id: "p",
                    repo_key: "primary",
                    branch: "main",
                    tip: "t9",
                    base: "b9",
                    worker_landed_tip: None,
                    worker_branch: None,
                },
            )
        })
        .await
        .unwrap();
    assert_eq!(store.mainline_gone_boundary("p".into(), "primary".into()).await.unwrap().as_deref(), Some("b9"));
}
