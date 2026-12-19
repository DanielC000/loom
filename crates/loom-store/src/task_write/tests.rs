use std::future::Future;

use loom_contract::task_write::{BackfilledStamp, StampSource};
use serde_json::json;

use super::*;
use crate::testing::{
    booted, card_column, count, insert_agent_row, insert_project, insert_row, insert_session_row, mem, released_together, seed_card,
    seed_session,
};

const SEEDED_AT: &str = "2026-01-01T00:00:00.000Z";

fn seeded() -> Connection {
    let conn = mem();
    seed_card(&conn, "p", "c1", &[]);
    conn
}

fn card(conn: &Connection, id: &str) -> Task {
    get_task(conn, id).unwrap().unwrap()
}

fn titled(title: &str) -> TaskPatch {
    TaskPatch { title: Some(title.into()), ..TaskPatch::default() }
}

fn landed(sha: &str) -> TaskPatch {
    TaskPatch { merged_sha: Maybe::Value(sha.into()), ..TaskPatch::default() }
}

fn backfilled(source: StampSource) -> StampRewrite {
    StampRewrite::Backfilled(BackfilledStamp {
        merged_sha: Some("abc".into()),
        merged_repo_key: Some("r".into()),
        merged_date: Some("2026-02-02T00:00:00.000Z".into()),
        merged_verification: Some("content".into()),
        source,
    })
}

fn new_card(id: &str, alias: Option<Value>) -> Task {
    Task {
        id: id.into(),
        project_id: "p".into(),
        title: "t".into(),
        body: String::new(),
        column_key: "a".into(),
        position: JsNumber(1.0),
        priority: "p2".into(),
        held: false,
        deferred: false,
        deferred_until_task_id: alias,
        parent_id: None,
        deferred_stuck: false,
        deferred_at: None,
        deferred_reason: None,
        deferred_items: Vec::new(),
        deferred_until_event: None,
        held_by: None,
        held_request_id: None,
        repo_key: None,
        merged_sha: None,
        merged_repo_key: None,
        merged_date: None,
        merged_verification: None,
        merged_stamp_source: None,
        created_at: SEEDED_AT.into(),
        updated_at: SEEDED_AT.into(),
        version: 1,
    }
}

#[test]
fn a_new_card_with_blockers_writes_the_alias_edges_and_reads_back_a_bare_id_or_an_array() {
    let conn = mem();
    for id in ["b", "c"] {
        seed_card(&conn, "p", id, &[]);
    }
    insert_task(&conn, &new_card("one", Some(json!("b")))).unwrap();
    insert_task(&conn, &new_card("two", Some(json!(["b", "c"])))).unwrap();
    insert_task(&conn, &new_card("none", None)).unwrap();
    assert_eq!(card(&conn, "one").deferred_until_task_id, Some(json!("b")));
    assert_eq!(card(&conn, "two").deferred_until_task_id, Some(json!(["b", "c"])));
    assert_eq!(card(&conn, "none").deferred_until_task_id, None);
    assert_eq!(list_tasks(&conn, "p").unwrap().iter().filter(|t| t.deferred_until_task_id.is_some()).count(), 2);
}

#[test]
fn a_field_only_patch_moves_the_update_time_and_keeps_the_version() {
    let conn = seeded();
    let patch = TaskPatch { priority: Some("p1".into()), column_key: Some("b".into()), held: Some(true), ..TaskPatch::default() };
    assert_eq!(update_task(&conn, "c1", &patch).unwrap(), Some(false), "the column changed but no request names the card");
    let c = card(&conn, "c1");
    assert_eq!((c.priority.as_str(), c.column_key.as_str(), c.held, c.version), ("p1", "b", true, 1));
    assert_ne!(c.updated_at, SEEDED_AT);
}

#[test]
fn a_title_or_body_patch_advances_the_version_by_one_and_strips_control_bytes() {
    let conn = seeded();
    update_task(&conn, "c1", &TaskPatch { title: Some("new\u{1b}[31m".into()), body: Some("a\u{0}b".into()), ..TaskPatch::default() })
        .unwrap();
    let c = card(&conn, "c1");
    assert_eq!((c.version, c.title.as_str(), c.body.as_str()), (2, "new[31m", "ab"));
    update_task(&conn, "c1", &TaskPatch { body: Some("only the body".into()), ..TaskPatch::default() }).unwrap();
    assert_eq!(card(&conn, "c1").version, 3);
}

#[test]
fn a_patch_field_that_is_absent_keeps_null_clears_and_a_value_replaces() {
    let conn = seeded();
    update_task(&conn, "c1", &TaskPatch { held_by: Maybe::Value("owner".into()), ..TaskPatch::default() }).unwrap();
    update_task(&conn, "c1", &titled("x")).unwrap();
    assert_eq!(card(&conn, "c1").held_by.as_deref(), Some("owner"));
    update_task(&conn, "c1", &TaskPatch { held_by: Maybe::Null, ..TaskPatch::default() }).unwrap();
    assert_eq!(card(&conn, "c1").held_by, None);
}

#[test]
fn an_unknown_card_is_not_updated() {
    let conn = seeded();
    assert_eq!(update_task(&conn, "missing", &titled("x")).unwrap(), None);
}

#[test]
fn the_update_signals_the_inbox_only_when_the_title_or_column_changed_and_a_request_names_the_card() {
    let conn = seeded();
    let moved = |p: TaskPatch| update_task(&conn, "c1", &p).unwrap();
    assert_eq!(moved(titled("other")), Some(false), "no request names the card");
    name_in_a_request(&conn, "c1");
    assert_eq!(moved(TaskPatch { priority: Some("p0".into()), ..TaskPatch::default() }), Some(false));
    assert_eq!(moved(titled("other")), Some(false), "the same title is no change");
    assert_eq!(moved(titled("another")), Some(true));
    assert_eq!(moved(TaskPatch { column_key: Some("z".into()), ..TaskPatch::default() }), Some(true));
}

fn name_in_a_request(conn: &Connection, task_id: &str) {
    insert_agent_row(conn, "p", "a");
    insert_session_row(conn, "p", "a", "s1");
    insert_row(conn, "questions", &[("id", "qq"), ("session_id", "s1"), ("project_id", "p"), ("task_id", task_id)]);
}

#[test]
fn a_patch_naming_the_deferral_blockers_replaces_them_and_an_absent_one_leaves_them() {
    let conn = mem();
    for id in ["c1", "b", "c"] {
        seed_card(&conn, "p", id, &[]);
    }
    let alias = |ids: Maybe<Vec<String>>| TaskPatch { deferred_until_task_id: ids, ..TaskPatch::default() };
    update_task(&conn, "c1", &alias(Maybe::Value(vec!["b".into(), "c".into()]))).unwrap();
    assert_eq!(card(&conn, "c1").deferred_until_task_id, Some(json!(["b", "c"])));
    update_task(&conn, "c1", &titled("later")).unwrap();
    assert_eq!(card(&conn, "c1").deferred_until_task_id, Some(json!(["b", "c"])), "a patch that does not name them leaves them");
    update_task(&conn, "c1", &alias(Maybe::Value(vec!["c".into()]))).unwrap();
    assert_eq!(card(&conn, "c1").deferred_until_task_id, Some(json!("c")));
    update_task(&conn, "c1", &alias(Maybe::Null)).unwrap();
    assert_eq!(card(&conn, "c1").deferred_until_task_id, None);
}

#[test]
fn a_real_landing_write_after_a_backfill_clears_the_marker() {
    let conn = seeded();
    rewrite_merged_stamp_blind(&conn, "c1", &backfilled(StampSource::Backfill)).unwrap();
    update_task(&conn, "c1", &landed("real")).unwrap();
    let c = card(&conn, "c1");
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source), (Some("real"), None));
}

#[test]
fn a_patch_that_does_not_name_the_sha_carries_the_marker_forward() {
    let conn = seeded();
    rewrite_merged_stamp_blind(&conn, "c1", &backfilled(StampSource::BackfillVerification)).unwrap();
    update_task(
        &conn,
        "c1",
        &TaskPatch { merged_verification: Maybe::Value("pathset".into()), column_key: Some("done".into()), ..TaskPatch::default() },
    )
    .unwrap();
    assert_eq!(card(&conn, "c1").merged_stamp_source.as_deref(), Some("backfill-verification"));
}

#[test]
fn naming_the_sha_as_null_is_still_a_landing_write_and_clears_the_marker() {
    let conn = seeded();
    rewrite_merged_stamp_blind(&conn, "c1", &backfilled(StampSource::Backfill)).unwrap();
    update_task(&conn, "c1", &TaskPatch { merged_sha: Maybe::Null, ..TaskPatch::default() }).unwrap();
    let c = card(&conn, "c1");
    assert_eq!((c.merged_sha, c.merged_stamp_source), (None, None));
}

#[test]
fn a_backfilled_stamp_is_written_with_its_marker_and_touches_neither_the_update_time_nor_the_version() {
    let conn = seeded();
    assert!(rewrite_merged_stamp_blind(&conn, "c1", &backfilled(StampSource::Backfill)).unwrap());
    let c = card(&conn, "c1");
    assert_eq!(
        (c.merged_sha.as_deref(), c.merged_repo_key.as_deref(), c.merged_verification.as_deref()),
        (Some("abc"), Some("r"), Some("content"))
    );
    assert_eq!((c.merged_stamp_source.as_deref(), c.updated_at.as_str(), c.version), (Some("backfill"), SEEDED_AT, 1));
    assert!(!rewrite_merged_stamp_blind(&conn, "missing", &backfilled(StampSource::Backfill)).unwrap());
}

#[test]
fn the_marker_is_never_a_verification_tier() {
    let conn = seeded();
    for source in [StampSource::Backfill, StampSource::BackfillVerification] {
        rewrite_merged_stamp_blind(&conn, "c1", &backfilled(source)).unwrap();
        assert_eq!(card_column(&conn, "c1", "merged_verification").as_deref(), Some("content"));
    }
}

#[test]
fn a_dropped_stamp_loses_everything_and_a_tier_drop_keeps_the_landing() {
    let conn = seeded();
    rewrite_merged_stamp_blind(&conn, "c1", &backfilled(StampSource::BackfillVerification)).unwrap();
    rewrite_merged_stamp_blind(
        &conn,
        "c1",
        &StampRewrite::TierDropped { merged_sha: "abc".into(), merged_repo_key: Some("r".into()), merged_date: None },
    )
    .unwrap();
    let kept = card(&conn, "c1");
    assert_eq!(
        (kept.merged_sha.as_deref(), kept.merged_repo_key.as_deref(), kept.merged_verification, kept.merged_stamp_source),
        (Some("abc"), Some("r"), None, None)
    );
    rewrite_merged_stamp_blind(&conn, "c1", &StampRewrite::Dropped).unwrap();
    let gone = card(&conn, "c1");
    assert_eq!((gone.merged_sha, gone.merged_repo_key, gone.merged_date, gone.merged_stamp_source), (None, None, None, None));
}

#[test]
fn the_checked_update_refuses_a_stale_or_omitted_base_and_applies_the_stored_one() {
    let conn = seeded();
    assert!(matches!(update_task_checked(&conn, "missing", &titled("x"), Some(1)).unwrap(), CheckedUpdate::NotFound));
    assert!(matches!(update_task_checked(&conn, "c1", &titled("x"), Some(7)).unwrap(), CheckedUpdate::Stale(t) if t.version == 1));
    assert!(
        matches!(update_task_checked(&conn, "c1", &titled("x"), None).unwrap(), CheckedUpdate::Stale(_)),
        "no base is refused like a stale one"
    );
    assert_eq!(card(&conn, "c1").title, "c1", "a refusal writes nothing");
    match update_task_checked(&conn, "c1", &titled("fresh"), Some(1)).unwrap() {
        CheckedUpdate::Applied { task, questions_signal } => {
            assert_eq!((task.title.as_str(), task.version, questions_signal), ("fresh", 2, false), "no request names the card")
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_field_only_write_does_not_stale_a_pending_title_edit() {
    let conn = seeded();
    update_task(&conn, "c1", &TaskPatch { priority: Some("p0".into()), ..TaskPatch::default() }).unwrap();
    assert!(matches!(update_task_checked(&conn, "c1", &titled("mine"), Some(1)).unwrap(), CheckedUpdate::Applied { .. }));
}

#[test]
fn a_deferred_item_is_appended_open_without_a_version_bump_and_an_unknown_card_has_none() {
    let conn = seeded();
    let item = append_deferred_item(&conn, "c1", "do it", "other").unwrap().unwrap();
    assert_eq!((item["text"].as_str(), item["toTaskId"].as_str(), item["status"].as_str()), (Some("do it"), Some("other"), Some("open")));
    assert_eq!(item["createdAt"], item["updatedAt"]);
    let c = card(&conn, "c1");
    assert_eq!((c.version, c.deferred_items.len()), (1, 1));
    assert_ne!(c.updated_at, SEEDED_AT);
    assert_eq!(append_deferred_item(&conn, "missing", "x", "y").unwrap(), None);
}

#[test]
fn an_item_status_change_keeps_the_item_s_other_keys_and_reports_the_misses() {
    let conn = seeded();
    conn.execute("UPDATE tasks SET deferred_items = ? WHERE id = 'c1'", [r#"[{"id":"i1","extra":1,"status":"open","updatedAt":"old"}]"#])
        .unwrap();
    let ItemChange::Updated(item) = set_deferred_item_status(&conn, "c1", "i1", DeferredItemStatus::Declined).unwrap() else {
        panic!("updated")
    };
    assert_eq!((item["status"].as_str(), item["extra"].as_i64()), (Some("declined"), Some(1)));
    assert_ne!(item["updatedAt"], json!("old"));
    assert_eq!(card(&conn, "c1").deferred_items, vec![item]);
    assert_eq!(
        set_deferred_item_status(&conn, "c1", "nope", DeferredItemStatus::Open).unwrap(),
        ItemChange::NoSuchItem("no deferred item \"nope\" on task c1".into())
    );
    assert_eq!(set_deferred_item_status(&conn, "missing", "i1", DeferredItemStatus::Open).unwrap(), ItemChange::NoTask);
}

#[test]
fn a_malformed_item_column_reads_as_empty_and_the_next_append_replaces_it() {
    let conn = seeded();
    conn.execute("UPDATE tasks SET deferred_items = 'not json' WHERE id = 'c1'", []).unwrap();
    append_deferred_item(&conn, "c1", "x", "y").unwrap();
    assert_eq!(card(&conn, "c1").deferred_items.len(), 1);
}

fn relocation_fixture() -> Connection {
    let conn = mem();
    seed_relocation(&conn);
    conn
}

fn seed_relocation(conn: &Connection) {
    seed_session(conn, "s1", &[]);
    insert_project(conn, "q");
    for id in ["abcdefgh-1111", "kid", "a", "b", "z"] {
        seed_card(conn, "p", id, &[]);
    }
    conn.execute("UPDATE tasks SET parent_id = 'abcdefgh-1111' WHERE id = 'kid'", []).unwrap();
    conn.execute("UPDATE tasks SET repo_key = 'r' WHERE id = 'abcdefgh-1111'", []).unwrap();
    crate::task_edges::apply_blocks_patch(
        conn,
        "p",
        &loom_contract::edge_state::EdgePatch {
            task_id: "abcdefgh-1111".into(),
            blocked_by: Some(vec!["a".into()]),
            blocks: Some(vec!["z".into()]),
            deferral: Some(vec!["b".into()]),
        },
    )
    .unwrap();
    for (id, task) in [("q-full", "abcdefgh-1111"), ("q-legacy", "abcdefgh"), ("q-other", "z")] {
        insert_row(conn, "questions", &[("id", id), ("session_id", "s1"), ("project_id", "p"), ("task_id", task)]);
    }
}

#[test]
fn a_relocated_card_takes_its_requests_and_alias_edges_and_sheds_its_children_and_other_edges() {
    let conn = relocation_fixture();
    assert!(relocate_task(&conn, "abcdefgh-1111", "q", "done", JsNumber(5.0)).unwrap());
    let moved = card(&conn, "abcdefgh-1111");
    assert_eq!(
        (moved.project_id.as_str(), moved.column_key.as_str(), moved.position.0, moved.repo_key, moved.parent_id),
        ("q", "done", 5.0, None, None)
    );
    assert_eq!(card(&conn, "kid").parent_id, None);
    assert_eq!(
        count(&conn, "SELECT count(*) FROM questions WHERE project_id = 'q' AND id IN ('q-full', 'q-legacy')"),
        2,
        "the legacy 8-character link follows too"
    );
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE project_id = 'p'"), 1);
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations"), 1, "only the alias edge survives");
    assert_eq!(
        count(
            &conn,
            "SELECT count(*) FROM task_relations WHERE from_task_id = 'b' AND declared = 0 AND gates_deferral = 1 AND project_id = 'q'"
        ),
        1
    );
}

#[test]
fn a_relocation_with_no_request_to_move_says_so() {
    let conn = mem();
    seed_card(&conn, "p", "lone", &[]);
    insert_project(&conn, "q");
    assert!(!relocate_task(&conn, "lone", "q", "a", JsNumber(1.0)).unwrap());
}

#[tokio::test]
async fn a_relocation_that_fails_at_its_last_step_leaves_nothing_moved() {
    let (store, _home) = booted("relocate-fault").await;
    store
        .call(|c| {
            seed_relocation(c);
            c.execute_batch("CREATE TRIGGER fault BEFORE UPDATE ON questions BEGIN SELECT RAISE(ABORT, 'injected'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    let refused = store.task_relocate("abcdefgh-1111".into(), "q".into(), "done".into(), JsNumber(5.0)).await;
    assert!(refused.is_err());
    let (kept, kid_parent, edges, declared) = store
        .call(|c| {
            let kept = card(c, "abcdefgh-1111");
            let kept = (kept.project_id, kept.column_key, kept.repo_key);
            let edges = count(c, "SELECT count(*) FROM task_relations");
            let declared = count(c, "SELECT count(*) FROM task_relations WHERE declared = 1");
            Ok((kept, card(c, "kid").parent_id, edges, declared))
        })
        .await
        .unwrap();
    assert_eq!(kept, ("p".to_owned(), "a".to_owned(), Some("r".to_owned())));
    assert_eq!((kid_parent.as_deref(), edges, declared), (Some("abcdefgh-1111"), 3, 2));
}

fn deletion_fixture() -> Connection {
    let conn = mem();
    seed_deletion(&conn);
    conn
}

fn seed_deletion(conn: &Connection) {
    for id in ["gone", "kid", "waits", "after"] {
        seed_card(conn, "p", id, &[]);
    }
    conn.execute("UPDATE tasks SET parent_id = 'gone' WHERE id = 'kid'", []).unwrap();
    let edge = |task: &str, blocked_by: &[&str], deferral: &[&str]| loom_contract::edge_state::EdgePatch {
        task_id: task.into(),
        blocked_by: Some(blocked_by.iter().map(|s| (*s).into()).collect()),
        blocks: None,
        deferral: Some(deferral.iter().map(|s| (*s).into()).collect()),
    };
    crate::task_edges::apply_blocks_patch(conn, "p", &edge("waits", &["gone"], &["gone"])).unwrap();
    crate::task_edges::apply_blocks_patch(conn, "p", &edge("gone", &["after"], &[])).unwrap();
}

#[test]
fn a_deleted_card_frees_its_children_and_edges_but_leaves_the_alias_edge_it_was_blocking_dangling() {
    let conn = deletion_fixture();
    delete_task(&conn, "gone").unwrap();
    assert_eq!(get_task(&conn, "gone").unwrap().map(|t| t.id), None);
    assert_eq!(card(&conn, "kid").parent_id, None);
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations"), 1, "the edge into the deleted card went");
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations WHERE from_task_id = 'gone' AND to_task_id = 'waits' AND declared = 0 AND gates_deferral = 1"), 1);
    assert_eq!(card(&conn, "waits").deferred_until_task_id, Some(json!("gone")), "the deferred card still names its missing blocker");
}

#[tokio::test]
async fn a_deletion_that_fails_at_the_row_delete_leaves_children_and_edges_alone() {
    let (store, _home) = booted("delete-fault").await;
    store
        .call(|c| {
            seed_deletion(c);
            c.execute_batch("CREATE TRIGGER fault BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'injected'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    assert!(store.task_delete("gone".into()).await.is_err());
    let (kid_parent, declared) =
        store.call(|c| Ok((card(c, "kid").parent_id, count(c, "SELECT count(*) FROM task_relations WHERE declared = 1")))).await.unwrap();
    assert_eq!((kid_parent.as_deref(), declared), (Some("gone"), 2));
}

#[test]
fn the_prefix_count_is_one_range_probe_per_prefix_inside_the_project() {
    let conn = mem();
    for id in ["abcd1234-1", "abcd1234-2", "abcd9999-1", "abcd"] {
        seed_card(&conn, "p", id, &[]);
    }
    seed_card(&conn, "other", "abcd1234-3", &[]);
    let counts = count_task_id_prefixes(&conn, "p", &["abcd1234".into(), "abcd9999".into(), "ffff0000".into()]).unwrap();
    assert_eq!((counts.get("abcd1234"), counts.get("abcd9999"), counts.get("ffff0000")), (Some(&2), Some(&1), None));
    assert_eq!(count_tasks(&conn, "p").unwrap(), 4);
}

async fn seeded_store(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_card(c, "p", "c1", &[]);
            insert_project(c, "q");
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_checked_updates_of_one_base_apply_exactly_one_and_the_rest_see_the_winner() {
    let (store, _home) = seeded_store("checked-race").await;
    let answers = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_update_checked("c1".into(), titled(&format!("t{i}")), Some(1)).await.unwrap()
        }
    })
    .await;
    let applied = answers.iter().filter(|a| matches!(a, CheckedUpdate::Applied { .. })).count();
    let stale: Vec<_> = answers.iter().filter_map(|a| if let CheckedUpdate::Stale(t) = a { Some(t.version) } else { None }).collect();
    assert_eq!((applied, stale.len()), (1, 7), "exactly one winner");
    assert!(stale.iter().all(|v| *v == 2), "every loser read the winner's version");
    assert_eq!(store.task_get("c1".into()).await.unwrap().map(|t| t.version), Some(2));
}

#[tokio::test]
async fn the_checked_update_split_into_a_read_then_a_write_lets_every_racer_overwrite_the_others() {
    let (store, _home) = seeded_store("checked-split").await;
    let read_fresh = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let version = store.task_get("c1".into()).await.unwrap().map(|t| t.version);
            gate.wait().await;
            if version == Some(1) {
                store.task_update("c1".into(), titled(&format!("t{i}"))).await.unwrap();
            }
            version == Some(1)
        }
    })
    .await;
    assert!(read_fresh.iter().all(|fresh| *fresh), "every racer saw the base version, so each would have applied");
    assert_eq!(store.task_get("c1".into()).await.unwrap().map(|t| t.version), Some(9), "eight writes landed on one base");
}

#[tokio::test]
async fn racing_appends_to_one_card_all_land() {
    let (store, _home) = seeded_store("append-race").await;
    released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_deferred_item_append("c1".into(), format!("n{i}"), "other".into()).await.unwrap().unwrap();
        }
    })
    .await;
    let items = store.task_get("c1".into()).await.unwrap().unwrap().deferred_items;
    let mut texts: Vec<_> = items.iter().filter_map(|i| i["text"].as_str().map(str::to_owned)).collect();
    texts.sort();
    assert_eq!(texts, (0..8).map(|i| format!("n{i}")).collect::<Vec<_>>());
}

async fn write_items_back(store: &Store, items: Vec<Value>) {
    store
        .call(move |c| {
            c.execute("UPDATE tasks SET deferred_items = ? WHERE id = 'c1'", [serde_json::to_string(&items)?])?;
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn an_append_split_into_a_read_then_a_write_loses_every_item_but_the_last() {
    let (store, _home) = seeded_store("append-split").await;
    released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let mut items = store.task_get("c1".into()).await.unwrap().unwrap().deferred_items;
            gate.wait().await;
            items.push(json!({ "text": format!("n{i}") }));
            write_items_back(&store, items).await;
        }
    })
    .await;
    assert_eq!(store.task_get("c1".into()).await.unwrap().unwrap().deferred_items.len(), 1, "seven appends were overwritten");
}

#[tokio::test]
async fn racing_status_changes_on_different_items_all_survive() {
    let (store, _home) = seeded_store("status-race").await;
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(
            store.task_deferred_item_append("c1".into(), format!("n{i}"), "o".into()).await.unwrap().unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    released_together(8, |i, gate| {
        let store = store.clone();
        let id = ids[i].clone();
        async move {
            gate.wait().await;
            store.task_deferred_item_status("c1".into(), id, DeferredItemStatus::Acknowledged).await.unwrap();
        }
    })
    .await;
    let items = store.task_get("c1".into()).await.unwrap().unwrap().deferred_items;
    assert_eq!(items.iter().filter(|i| i["status"] == json!("acknowledged")).count(), 8);
}

#[tokio::test]
async fn a_status_change_split_into_a_read_then_a_write_keeps_only_the_last_flip() {
    let (store, _home) = seeded_store("status-split").await;
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(
            store.task_deferred_item_append("c1".into(), format!("n{i}"), "o".into()).await.unwrap().unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    released_together(8, |i, gate| {
        let store = store.clone();
        let id = ids[i].clone();
        async move {
            let mut items = store.task_get("c1".into()).await.unwrap().unwrap().deferred_items;
            gate.wait().await;
            if let Some(item) = items.iter_mut().find(|it| it["id"] == json!(id)) {
                item["status"] = json!("acknowledged");
            }
            write_items_back(&store, items).await;
        }
    })
    .await;
    let items = store.task_get("c1".into()).await.unwrap().unwrap().deferred_items;
    assert_eq!(items.iter().filter(|i| i["status"] == json!("acknowledged")).count(), 1);
}

#[tokio::test]
async fn scans_racing_a_landing_never_clobber_it() {
    let (store, _home) = seeded_store("scan-race").await;
    released_together(9, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            if i == 8 {
                // the landing goes in after every scan has sent its first job
                for _ in 0..8 {
                    tokio::task::yield_now().await;
                }
                store.task_update("c1".into(), landed("real")).await.unwrap();
            } else {
                store.task_stamp_scan("c1".into(), StampScan::Found(scan(&format!("s{i}")))).await.unwrap();
            }
        }
    })
    .await;
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source), (Some("real"), None), "the landing is the last word");
}

#[tokio::test]
async fn a_scan_that_decides_on_one_read_and_writes_in_another_clobbers_a_landing_in_between() {
    let (store, _home) = seeded_store("scan-split").await;
    let seen = store.task_get("c1".into()).await.unwrap().unwrap();
    assert!(seen.merged_sha.is_none(), "the scan saw no stamp, so it would write one");
    store.task_update("c1".into(), landed("real")).await.unwrap();
    store.call(|c| rewrite_merged_stamp_blind(c, "c1", &backfilled(StampSource::Backfill))).await.unwrap();
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source.as_deref()), (Some("abc"), Some("backfill")), "the landing was overwritten");
}

#[tokio::test]
async fn racing_blocker_fills_stamp_a_card_once_and_exactly_one_racer_wrote_it() {
    let (store, _home) = seeded_store("fill-race").await;
    let wrote = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_blocker_stamp_fill("c1".into(), scan(&format!("s{i}"))).await.unwrap()
        }
    })
    .await;
    let winners: Vec<_> = wrote.iter().enumerate().filter(|(_, w)| **w).map(|(i, _)| format!("s{i}")).collect();
    assert_eq!(winners.len(), 1, "exactly one winner");
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source.as_deref()), (Some(winners[0].as_str()), Some("backfill")));
}

#[tokio::test]
async fn a_blocker_fill_split_into_a_read_then_a_write_lets_every_racer_believe_it_may_stamp() {
    let (store, _home) = seeded_store("fill-split").await;
    let believed_free = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let free = store.task_get("c1".into()).await.unwrap().is_some_and(|t| t.merged_sha.is_none());
            gate.wait().await;
            if free {
                let stamp = StampRewrite::Backfilled(BackfilledStamp {
                    merged_sha: Some(format!("s{i}")),
                    merged_repo_key: None,
                    merged_date: None,
                    merged_verification: None,
                    source: StampSource::Backfill,
                });
                store.call(move |c| rewrite_merged_stamp_blind(c, "c1", &stamp)).await.unwrap();
            }
            free
        }
    })
    .await;
    assert!(believed_free.iter().all(|free| *free), "every racer saw an unstamped card, so each wrote its own stamp over the last");
}

/// Holds the DB thread on one job, queues the opening job of `first`, then of `second`, and releases it, so the thread runs `first`'s
/// opening job, then `second`'s, whatever the scheduler does. The current-thread runtime runs a spawned task to its first await at
/// the yield, and a first await of a store call is past its queue send.
async fn queued_behind_a_held_thread<A, B>(
    store: &Store,
    first: impl Future<Output = A> + Send + 'static,
    second: impl Future<Output = B> + Send + 'static,
) -> (A, B)
where
    A: Send + 'static,
    B: Send + 'static,
{
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (parked_tx, parked_rx) = tokio::sync::oneshot::channel::<()>();
    let hold = {
        let store = store.clone();
        tokio::spawn(async move {
            store
                .call(move |_| {
                    let _ = parked_tx.send(());
                    let _ = held.recv();
                    Ok(())
                })
                .await
        })
    };
    parked_rx.await.unwrap();
    let first = tokio::spawn(first);
    tokio::task::yield_now().await;
    let second = tokio::spawn(second);
    tokio::task::yield_now().await;
    release.send(()).unwrap();
    hold.await.unwrap().unwrap();
    (first.await.unwrap(), second.await.unwrap())
}

#[tokio::test(flavor = "current_thread")]
async fn a_scan_queued_before_a_landing_runs_first_and_the_landing_is_the_last_word() {
    let (store, _home) = seeded_store("scan-held").await;
    let (scan_store, landing_store) = (store.clone(), store.clone());
    let (outcome, _) = queued_behind_a_held_thread(
        &store,
        async move { scan_store.task_stamp_scan("c1".into(), StampScan::Found(scan("s"))).await.unwrap() },
        async move { landing_store.task_update("c1".into(), landed("real")).await.unwrap() },
    )
    .await;
    assert!(matches!(outcome, StampOutcome::Written), "the scan ran first, on the unstamped card");
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source), (Some("real"), None), "the landing is the last word");
}

#[tokio::test(flavor = "current_thread")]
async fn a_scan_split_into_a_read_job_and_a_write_job_clobbers_a_landing_queued_between_them() {
    let (store, _home) = seeded_store("scan-held-split").await;
    let (scan_store, landing_store) = (store.clone(), store.clone());
    queued_behind_a_held_thread(
        &store,
        async move {
            let seen = scan_store.task_get("c1".into()).await.unwrap().unwrap();
            assert!(seen.merged_sha.is_none(), "the read job saw no stamp, so the scan decides to write one");
            scan_store.call(|c| rewrite_merged_stamp_blind(c, "c1", &backfilled(StampSource::Backfill))).await.unwrap();
        },
        async move { landing_store.task_update("c1".into(), landed("real")).await.unwrap() },
    )
    .await;
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source.as_deref()), (Some("abc"), Some("backfill")), "the landing was overwritten");
}

#[tokio::test(flavor = "current_thread")]
async fn a_blocker_fill_queued_before_a_landing_runs_first_and_the_landing_is_the_last_word() {
    let (store, _home) = seeded_store("fill-held").await;
    let (fill_store, landing_store) = (store.clone(), store.clone());
    let (wrote, _) = queued_behind_a_held_thread(
        &store,
        async move { fill_store.task_blocker_stamp_fill("c1".into(), scan("s")).await.unwrap() },
        async move { landing_store.task_update("c1".into(), landed("real")).await.unwrap() },
    )
    .await;
    assert!(wrote, "the fill ran first, on the unstamped card");
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source), (Some("real"), None), "the landing is the last word");
}

#[tokio::test(flavor = "current_thread")]
async fn a_blocker_fill_split_into_a_read_job_and_a_write_job_clobbers_a_landing_queued_between_them() {
    let (store, _home) = seeded_store("fill-held-split").await;
    let (fill_store, landing_store) = (store.clone(), store.clone());
    queued_behind_a_held_thread(
        &store,
        async move {
            let free = fill_store.task_get("c1".into()).await.unwrap().is_some_and(|t| t.merged_sha.is_none());
            assert!(free, "the read job saw an unstamped card, so the fill decides to stamp it");
            fill_store.call(|c| rewrite_merged_stamp_blind(c, "c1", &backfilled(StampSource::Backfill))).await.unwrap();
        },
        async move { landing_store.task_update("c1".into(), landed("real")).await.unwrap() },
    )
    .await;
    let c = store.task_get("c1".into()).await.unwrap().unwrap();
    assert_eq!((c.merged_sha.as_deref(), c.merged_stamp_source.as_deref()), (Some("abc"), Some("backfill")), "the landing was overwritten");
}

fn scan(sha: &str) -> MergedScan {
    MergedScan {
        sha: sha.into(),
        repo_key: Some("r".into()),
        date: "2026-02-02T00:00:00.000Z".into(),
        verification: Some("content".into()),
    }
}

fn stamp_of(conn: &Connection) -> (Option<String>, Option<String>, Option<String>) {
    let c = card(conn, "c1");
    (c.merged_sha, c.merged_verification, c.merged_stamp_source)
}

fn some(sha: &str, verification: Option<&str>, marker: Option<&str>) -> (Option<String>, Option<String>, Option<String>) {
    (Some(sha.into()), verification.map(Into::into), marker.map(Into::into))
}

#[test]
fn a_scan_fills_a_card_with_no_stamp_and_leaves_an_equal_stamp_alone() {
    let conn = seeded();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("s"))).unwrap(), StampOutcome::Written);
    assert_eq!(stamp_of(&conn), some("s", Some("content"), Some("backfill")));
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("s"))).unwrap(), StampOutcome::Unchanged);
    assert_eq!(
        apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("t"))).unwrap(),
        StampOutcome::Written,
        "a backfill stamp is re-derived"
    );
    assert_eq!(stamp_of(&conn), some("t", Some("content"), Some("backfill")));
    assert_eq!(apply_stamp_scan(&conn, "missing", &StampScan::DefinitiveNegative).unwrap(), StampOutcome::NoTask);
}

#[test]
fn a_scan_never_overwrites_a_real_landing_with_a_different_sha() {
    let conn = seeded();
    update_task(&conn, "c1", &landed("real")).unwrap();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("other"))).unwrap(), StampOutcome::Unchanged);
    assert_eq!(stamp_of(&conn), some("real", None, None));
}

#[test]
fn a_scan_of_the_landed_sha_fills_only_the_tier_and_a_later_scan_refreshes_it() {
    let conn = seeded();
    update_task(&conn, "c1", &landed("real")).unwrap();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("real"))).unwrap(), StampOutcome::Written);
    assert_eq!(stamp_of(&conn), some("real", Some("content"), Some("backfill-verification")));
    assert_eq!(card(&conn, "c1").merged_date, None, "the landing's own date and repo stay");
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("real"))).unwrap(), StampOutcome::Unchanged);
    let other_tier = MergedScan { verification: Some("pathset".into()), ..scan("real") };
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::Found(other_tier)).unwrap(), StampOutcome::Written);
    assert_eq!(stamp_of(&conn), some("real", Some("pathset"), Some("backfill-verification")));
}

#[test]
fn a_definitive_negative_drops_a_backfill_whole_and_a_tier_only_stamp_keeps_its_sha() {
    let conn = seeded();
    apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("s"))).unwrap();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::DefinitiveNegative).unwrap(), StampOutcome::Written);
    assert_eq!(stamp_of(&conn), (None, None, None));
    update_task(&conn, "c1", &landed("real")).unwrap();
    apply_stamp_scan(&conn, "c1", &StampScan::Found(scan("real"))).unwrap();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::DefinitiveNegative).unwrap(), StampOutcome::Written);
    assert_eq!(stamp_of(&conn), some("real", None, None), "the landing's sha survives; only the scan's tier goes");
}

#[test]
fn a_definitive_negative_never_drops_a_real_landing_or_touches_an_unstamped_card() {
    let conn = seeded();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::DefinitiveNegative).unwrap(), StampOutcome::Unchanged);
    update_task(&conn, "c1", &landed("real")).unwrap();
    assert_eq!(apply_stamp_scan(&conn, "c1", &StampScan::DefinitiveNegative).unwrap(), StampOutcome::Unchanged);
    assert_eq!(stamp_of(&conn), some("real", None, None));
}

#[test]
fn a_blocker_fill_stamps_only_a_card_with_no_sha_and_says_whether_it_did() {
    let conn = mem();
    for id in ["fresh", "landed"] {
        seed_card(&conn, "p", id, &[]);
    }
    update_task(&conn, "landed", &landed("real")).unwrap();
    assert!(fill_blocker_stamp(&conn, "fresh", &scan("s")).unwrap());
    assert!(!fill_blocker_stamp(&conn, "fresh", &scan("t")).unwrap(), "an earlier fill is kept");
    assert!(!fill_blocker_stamp(&conn, "landed", &scan("s")).unwrap(), "a real landing is kept");
    assert!(!fill_blocker_stamp(&conn, "missing", &scan("s")).unwrap());
    let (fresh, kept) = (card(&conn, "fresh"), card(&conn, "landed"));
    assert_eq!((fresh.merged_sha.as_deref(), fresh.merged_stamp_source.as_deref(), fresh.version), (Some("s"), Some("backfill"), 1));
    assert_eq!((kept.merged_sha.as_deref(), kept.merged_stamp_source), (Some("real"), None));
    assert_eq!(fresh.updated_at, SEEDED_AT, "a fill never moves the update time");
}

#[test]
fn a_delete_says_whether_a_request_names_the_card() {
    let conn = seeded();
    seed_card(&conn, "p", "other", &[]);
    name_in_a_request(&conn, "c1");
    assert!(delete_task(&conn, "c1").unwrap());
    assert!(!delete_task(&conn, "other").unwrap());
}

#[tokio::test]
async fn the_store_methods_reach_the_free_functions() {
    let (store, _home) = seeded_store("task-store").await;
    store.task_insert(new_card("c2", None)).await.unwrap();
    assert_eq!(store.tasks_count("p".into()).await.unwrap(), 2);
    assert_eq!(store.tasks_list("p".into()).await.unwrap().len(), 2);
    assert_eq!(store.task_update("c2".into(), titled("x")).await.unwrap(), Some(false), "no request names the card");
    assert_eq!(store.task_stamp_scan("c2".into(), StampScan::DefinitiveNegative).await.unwrap(), StampOutcome::Unchanged);
    assert!(store.task_blocker_stamp_fill("c2".into(), scan("s")).await.unwrap());
    assert_eq!(
        store.task_stamp_scan("c2".into(), StampScan::Found(scan("t"))).await.unwrap(),
        StampOutcome::Written,
        "a backfill is re-derived"
    );
    assert_eq!(store.task_id_prefix_counts("p".into(), vec!["c2".into()]).await.unwrap().len(), 1);
    assert!(!store.task_relocate("c2".into(), "q".into(), "a".into(), JsNumber(1.0)).await.unwrap());
    assert!(!store.task_delete("c2".into()).await.unwrap());
    assert_eq!(store.task_get("c2".into()).await.unwrap().map(|t| t.id), None);
}
