//! The skill scan's durable warning event and its dedupe baselines, against a real store.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};

use loom::spawn::skill_scan::{Finding, IncompleteEntry, ScanResult, Truncation};
use loom::spawn::skill_warning::{file_skill_warning, WarnedSession};
use loom_contract::enums::SessionRole;
use loom_store::Store;
use serde_json::{json, Value};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

async fn booted(tag: &str) -> TestResult<(Store, Home)> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("sk-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    Ok((Store::boot(&home.0).await?, home))
}

fn finding(name: &str, hash: &str) -> Finding {
    Finding { name: name.to_owned(), fields: vec!["allowed-tools"], content_hash: hash.to_owned() }
}

fn session<'a>(role: &'a SessionRole, cwd: &'a str) -> WarnedSession<'a> {
    WarnedSession { id: "s1", parent_session_id: Some("m1"), task_id: Some("t1"), cwd, role: Some(role) }
}

async fn events(store: &Store) -> TestResult<Vec<Value>> {
    let rows = store.events_since(0, 100).await?;
    Ok(rows.into_iter().filter(|row| row.event.kind == "skill_permission_frontmatter_warning").filter_map(|row| row.event.detail).collect())
}

#[tokio::test]
async fn a_worker_finding_files_one_event_naming_the_session_task_and_manager_and_no_dedupe_state() -> TestResult {
    let (store, _home) = booted("worker").await?;
    let scan = ScanResult { findings: vec![finding("wide", "h1")], ..ScanResult::default() };
    file_skill_warning(&store, &session(&SessionRole::Worker, "/repo"), &scan).await?;
    let rows = store.events_since(0, 100).await?;
    let event = &rows.iter().find(|row| row.event.kind == "skill_permission_frontmatter_warning").ok_or("no event")?.event;
    assert_eq!(
        (event.manager_session_id.as_str(), event.worker_session_id.as_deref(), event.task_id.as_deref()),
        ("m1", Some("s1"), Some("t1"))
    );
    assert_eq!(
        event.detail,
        Some(json!({ "role": "worker", "scope": "<cwd>/.claude/skills", "findings": [{ "name": "wide", "fields": ["allowed-tools"] }] })),
        "the content hash is the dedupe key's input and is never persisted; a worker has no isRepeat"
    );
    assert!(store.meta_list_by_prefix("skill-perm-".to_owned()).await?.is_empty());
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_clean_scan_files_nothing_for_a_worker() -> TestResult {
    let (store, _home) = booted("clean").await?;
    file_skill_warning(&store, &session(&SessionRole::Worker, "/repo"), &ScanResult::default()).await?;
    assert!(events(&store).await?.is_empty());
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_incomplete_entry_is_stored_with_its_errno_as_text_or_null() -> TestResult {
    let (store, _home) = booted("incomplete").await?;
    let scan = ScanResult {
        incomplete_entries: vec![
            IncompleteEntry { name: Some("odd".to_owned()), errno: Some("13".to_owned()) },
            IncompleteEntry { name: None, errno: None },
        ],
        ..ScanResult::default()
    };
    file_skill_warning(&store, &session(&SessionRole::Worker, "/repo"), &scan).await?;
    let detail = events(&store).await?.pop().ok_or("no event")?;
    assert_eq!(detail["incomplete"], json!(true));
    assert_eq!(detail["incompleteEntries"], json!([{ "name": "odd", "errno": "13" }, { "name": null, "errno": null }]));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_assistant_repeat_is_marked_and_a_changed_finding_is_not() -> TestResult {
    let (store, _home) = booted("assistant").await?;
    let role = SessionRole::Assistant;
    let scan = ScanResult { findings: vec![finding("wide", "h1")], ..ScanResult::default() };
    for _ in 0..2 {
        file_skill_warning(&store, &session(&role, "/repo"), &scan).await?;
    }
    let changed = ScanResult { findings: vec![finding("wide", "h2")], ..ScanResult::default() };
    file_skill_warning(&store, &session(&role, "/repo"), &changed).await?;
    let repeats: Vec<Value> = events(&store).await?.into_iter().map(|detail| detail["isRepeat"].clone()).collect();
    assert_eq!(repeats, [json!(false), json!(true), json!(false)]);
    assert_eq!(
        store.meta_get("skill-perm-warn-last:/repo".to_owned()).await?.as_deref().map(|key| key.replace("h2", "H")),
        Some(r#"{"findings":[{"name":"wide","hash":"H"}],"truncated":[]}"#.to_owned())
    );
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_clean_assistant_scan_files_no_event_and_clears_both_baselines_so_the_same_finding_alerts_again() -> TestResult {
    let (store, _home) = booted("assistant-clean").await?;
    let role = SessionRole::Assistant;
    let scan = ScanResult { findings: vec![finding("wide", "h1")], ..ScanResult::default() };
    file_skill_warning(&store, &session(&role, "/repo"), &scan).await?;
    file_skill_warning(&store, &session(&role, "/repo"), &ScanResult::default()).await?;
    assert!(store.meta_list_by_prefix("skill-perm-".to_owned()).await?.is_empty(), "both baselines are cleared");
    file_skill_warning(&store, &session(&role, "/repo"), &scan).await?;
    let repeats: Vec<Value> = events(&store).await?.into_iter().map(|detail| detail["isRepeat"].clone()).collect();
    assert_eq!(repeats, [json!(false), json!(false)], "two events, neither a repeat: the clean scan in between forgot the first");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_incomplete_assistant_scan_dedupes_on_its_own_key_unless_it_also_found_something_new() -> TestResult {
    let (store, _home) = booted("assistant-incomplete").await?;
    let role = SessionRole::Assistant;
    let gap = vec![IncompleteEntry { name: Some("odd".to_owned()), errno: Some("13".to_owned()) }];
    let only_gap = ScanResult { incomplete_entries: gap.clone(), ..ScanResult::default() };
    let gap_and_finding = ScanResult { incomplete_entries: gap, findings: vec![finding("wide", "h1")], ..ScanResult::default() };
    for scan in [&only_gap, &only_gap, &gap_and_finding] {
        file_skill_warning(&store, &session(&role, "/repo"), scan).await?;
    }
    let repeats: Vec<Value> = events(&store).await?.into_iter().map(|detail| detail["isRepeat"].clone()).collect();
    assert_eq!(repeats, [json!(false), json!(true), json!(false)]);
    assert_eq!(store.meta_get("skill-perm-incomplete-last:/repo".to_owned()).await?.as_deref(), Some(r#"[{"name":"odd","errno":"13"}]"#));
    assert_eq!(
        store.meta_get("skill-perm-warn-last:/repo".to_owned()).await?,
        None,
        "an incomplete scan never touches the findings baseline"
    );
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_read_bytes_truncation_keeps_its_mtime_a_float_in_the_event_and_in_the_key_as_javascript_prints_it() -> TestResult {
    let (store, _home) = booted("mtime").await?;
    let role = SessionRole::Assistant;
    for (mtime, printed) in [(1_700_000_000_123.5_f64, "1700000000123.5"), (1_700_000_000_000.0, "1700000000000")] {
        let scan = ScanResult {
            truncated: vec![Truncation::ReadBytes { name: "big".to_owned(), size: 9000, mtime_ms: Some(mtime) }],
            ..ScanResult::default()
        };
        file_skill_warning(&store, &session(&role, "/repo"), &scan).await?;
        let key = store.meta_get("skill-perm-warn-last:/repo".to_owned()).await?.ok_or("no baseline")?;
        assert_eq!(
            key,
            format!(
                r#"{{"findings":[],"truncated":[{{"cap":"readBytes","names":["big"],"skippedCount":null,"size":9000,"mtimeMs":{printed}}}]}}"#
            )
        );
    }
    let detail = events(&store).await?.remove(0);
    assert_eq!(detail["truncated"], json!([{ "cap": "readBytes", "names": ["big"], "size": 9000, "mtimeMs": 1_700_000_000_123.5 }]));
    store.close().await;
    Ok(())
}
