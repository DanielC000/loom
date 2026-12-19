use super::*;
use crate::testing::{booted, card_column, count, mem, released_together, seed_card};

type Bits = (String, String, String, bool, bool, bool);

fn seeded() -> Connection {
    let conn = mem();
    for id in ["a", "b", "c", "t"] {
        seed_card(&conn, "p", id, &[]);
    }
    conn
}

fn edges(conn: &Connection) -> Vec<Bits> {
    query_all(
        conn,
        "SELECT from_task_id, to_task_id, type, declared, gates_deferral, released FROM task_relations ORDER BY from_task_id, to_task_id, type",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? == 1, r.get::<_, i64>(4)? == 1, r.get::<_, i64>(5)? == 1)),
    )
    .unwrap()
}

fn blocks(from: &str, to: &str, declared: bool, gates: bool, released: bool) -> Bits {
    (from.into(), to.into(), "blocks".into(), declared, gates, released)
}

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

fn patch(task: &str, blocked_by: Option<&[&str]>, blocks: Option<&[&str]>, deferral: Option<&[&str]>) -> EdgePatch {
    EdgePatch { task_id: task.into(), blocked_by: blocked_by.map(ids), blocks: blocks.map(ids), deferral: deferral.map(ids) }
}

fn apply(conn: &Connection, project: &str, p: &EdgePatch) {
    in_tx(conn, |tx| apply_blocks_patch(tx, project, p)).unwrap();
}

#[test]
fn the_relation_key_is_the_pair_and_the_type() {
    let conn = seeded();
    assert!(insert_relation(&conn, "p", "a", "b", EdgeKind::Related).unwrap());
    assert!(insert_relation(&conn, "p", "a", "b", EdgeKind::DiscoveredFrom).unwrap(), "the same pair under another type is another edge");
    assert!(!insert_relation(&conn, "p", "a", "b", EdgeKind::Related).unwrap(), "the same pair and type is ignored");
    assert!(conn
        .execute(
            "INSERT INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, created_at) VALUES ('dup', 'p', 'a', 'b', 'related', 1, 'x')",
            [],
        )
        .is_err());
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations"), 2);
}

#[test]
fn a_blocks_edge_is_never_written_as_a_loose_relation() {
    let conn = seeded();
    assert!(matches!(insert_relation(&conn, "p", "a", "b", EdgeKind::Blocks), Err(StoreError::Invariant(_))));
    assert!(matches!(delete_relation(&conn, "a", "b", EdgeKind::Blocks), Err(StoreError::Invariant(_))));
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations"), 0);
}

#[test]
fn a_removed_relation_reports_whether_it_removed_one() {
    let conn = seeded();
    insert_relation(&conn, "p", "a", "b", EdgeKind::Related).unwrap();
    assert!(delete_relation(&conn, "a", "b", EdgeKind::Related).unwrap());
    assert!(!delete_relation(&conn, "a", "b", EdgeKind::Related).unwrap());
}

#[test]
fn a_blocked_by_patch_writes_a_declared_edge_stamped_with_the_target_project() {
    let conn = seeded();
    apply(&conn, "proj", &patch("t", Some(&["a"]), None, None));
    assert_eq!(edges(&conn), vec![blocks("a", "t", true, false, false)]);
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations WHERE project_id = 'proj'"), 1);
}

#[test]
fn replacing_the_declared_set_drops_the_old_edge_and_keeps_one_the_alias_still_gates() {
    let conn = seeded();
    apply(&conn, "p", &patch("t", Some(&["a", "b"]), None, Some(&["b"])));
    apply(&conn, "p", &patch("t", Some(&["c"]), None, None));
    assert_eq!(edges(&conn), vec![blocks("b", "t", false, true, false), blocks("c", "t", true, false, false)]);
}

#[test]
fn clearing_the_alias_keeps_a_declared_edge_and_deletes_one_nothing_declared() {
    let conn = seeded();
    apply(&conn, "p", &patch("t", Some(&["a"]), None, Some(&["a", "b"])));
    in_tx(&conn, |tx| set_deferral_edges(tx, "t", "p", &[])).unwrap();
    assert_eq!(edges(&conn), vec![blocks("a", "t", true, false, false)]);
}

#[test]
fn the_alias_ignores_empty_repeated_and_self_ids() {
    let conn = seeded();
    in_tx(&conn, |tx| set_deferral_edges(tx, "t", "p", &ids(&["a", "", "t", "a"]))).unwrap();
    assert_eq!(edges(&conn), vec![blocks("a", "t", false, true, false)]);
}

#[test]
fn a_released_edge_nothing_declared_stays_as_history_and_a_declared_one_stays_live() {
    let conn = seeded();
    apply(&conn, "p", &patch("t", Some(&["a"]), None, Some(&["a", "b"])));
    assert_eq!(release_deferral_edges(&conn, "t").unwrap(), 2);
    assert_eq!(edges(&conn), vec![blocks("a", "t", true, false, false), blocks("b", "t", false, false, true)]);
    assert!(deferral_blocker_ids(&conn, "t").unwrap().is_empty());
}

#[test]
fn a_live_bit_set_on_a_released_edge_makes_it_live_again() {
    let conn = seeded();
    in_tx(&conn, |tx| set_deferral_edges(tx, "t", "p", &ids(&["b"]))).unwrap();
    release_deferral_edges(&conn, "t").unwrap();
    apply(&conn, "p", &patch("t", None, None, Some(&["b"])));
    assert_eq!(edges(&conn), vec![blocks("b", "t", false, true, false)]);
}

#[test]
fn the_alias_blockers_read_back_in_the_order_they_were_written() {
    let conn = seeded();
    in_tx(&conn, |tx| set_deferral_edges(tx, "t", "p", &ids(&["c", "a", "b"]))).unwrap();
    assert_eq!(deferral_blocker_ids(&conn, "t").unwrap(), ids(&["c", "a", "b"]));
    assert_eq!(deferral_ids_by_task(&conn, "p").unwrap()["t"], ids(&["c", "a", "b"]));
}

#[test]
fn the_reachable_read_follows_blocks_forward_across_projects_and_includes_the_card_s_own_rows() {
    let conn = seeded();
    apply(&conn, "p", &patch("b", Some(&["a"]), None, None));
    apply(&conn, "other", &patch("c", Some(&["b"]), None, None));
    apply(&conn, "p", &patch("t", Some(&["c"]), None, None));
    insert_relation(&conn, "p", "a", "t", EdgeKind::Related).unwrap();
    let pairs =
        |rows: Vec<RelationRow>| -> Vec<String> { rows.into_iter().map(|r| format!("{}>{}", r.relation.from, r.relation.to)).collect() };
    assert_eq!(
        pairs(blocks_reachable_from(&conn, &ids(&["b"]), None).unwrap()),
        ["b>c", "c>t"],
        "a related edge and the upstream a>b are not reachable forward"
    );
    assert_eq!(pairs(blocks_reachable_from(&conn, &[], Some("b")).unwrap()), ["a>b", "b>c"], "a card's own rows come even with no seed");
}

#[test]
fn a_parent_change_touches_neither_the_update_time_nor_the_version() {
    let conn = seeded();
    set_task_parent(&conn, "t", Some("a")).unwrap();
    assert_eq!(card_column(&conn, "t", "parent_id").as_deref(), Some("a"));
    assert_eq!(card_column(&conn, "t", "updated_at").as_deref(), Some("2026-01-01T00:00:00.000Z"));
    assert_eq!(card_column(&conn, "t", "version").as_deref(), Some("1"));
    set_task_parent(&conn, "t", None).unwrap();
    assert_eq!(card_column(&conn, "t", "parent_id"), None);
}

#[tokio::test]
async fn a_patch_whose_diff_fails_part_way_leaves_every_edge_as_it_was() {
    let (store, _home) = booted("edge-fault").await;
    store
        .call(|c| {
            for id in ["a", "b", "t"] {
                seed_card(c, "p", id, &[]);
            }
            in_tx(c, |tx| apply_blocks_patch(tx, "p", &patch("t", Some(&["a"]), None, None)))?;
            c.execute_batch("CREATE TRIGGER fault BEFORE INSERT ON task_relations WHEN NEW.from_task_id = 'b' BEGIN SELECT RAISE(ABORT, 'injected'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    let refused = store.task_blocks_apply("p".into(), patch("t", Some(&["b"]), None, None)).await;
    assert!(refused.is_err(), "the insert of b>t hits the injected fault");
    let kept = store.task_relations_list("p".into()).await.unwrap();
    assert_eq!(
        kept.iter().map(|r| (r.relation.from.as_str(), r.relation.declared)).collect::<Vec<_>>(),
        [("a", true)],
        "the delete of a>t rolled back with it"
    );
}

#[tokio::test]
async fn racing_inserts_of_one_relation_write_it_once_and_exactly_one_racer_wrote_it() {
    let (store, _home) = booted("relation-race").await;
    let wrote = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_relation_insert("p".into(), "a".into(), "b".into(), EdgeKind::Related).await.unwrap()
        }
    })
    .await;
    assert_eq!(wrote.iter().filter(|w| **w).count(), 1, "exactly one winner");
    assert_eq!(store.task_relations_list("p".into()).await.unwrap().len(), 1);
}

#[tokio::test]
async fn the_relation_claim_split_into_a_read_then_an_insert_lets_every_racer_believe_it_wrote_it() {
    let (store, _home) = booted("relation-split").await;
    let believed_new = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let absent = store.task_relations_list("p".into()).await.unwrap().is_empty();
            gate.wait().await;
            if absent {
                store.task_relation_insert("p".into(), "a".into(), "b".into(), EdgeKind::Related).await.unwrap();
            }
            absent
        }
    })
    .await;
    assert!(believed_new.iter().all(|new| *new), "every racer read an empty table, so each would report the edge as its own");
    assert_eq!(store.task_relations_list("p".into()).await.unwrap().len(), 1, "only the unique key kept it to one");
}

#[tokio::test]
async fn racing_removals_of_one_relation_remove_it_once() {
    let (store, _home) = booted("relation-delete-race").await;
    store.task_relation_insert("p".into(), "a".into(), "b".into(), EdgeKind::Related).await.unwrap();
    let removed = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_relation_delete("a".into(), "b".into(), EdgeKind::Related).await.unwrap()
        }
    })
    .await;
    assert_eq!(removed.iter().filter(|r| **r).count(), 1);
}

#[tokio::test]
async fn racing_patches_on_one_card_end_in_one_serial_result_never_a_mix() {
    let (store, _home) = booted("blocks-race").await;
    released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.task_blocks_apply("p".into(), racer_patch(i)).await.unwrap();
        }
    })
    .await;
    let set = edge_set(&store).await;
    assert!((0..8).any(|k| set == serial_result(k)), "the final edges are not any one patch applied alone: {set:?}");
}

#[tokio::test]
async fn a_patch_split_into_a_read_then_a_diff_write_mixes_every_racer_s_edges() {
    let (store, _home) = booted("blocks-split").await;
    released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let before: Vec<EdgeBits> = store
                .task_relations_list("p".into())
                .await
                .unwrap()
                .into_iter()
                .filter(|r| r.relation.kind == EdgeKind::Blocks)
                .map(|r| EdgeBits {
                    from: r.relation.from,
                    to: r.relation.to,
                    declared: r.relation.declared,
                    gates: r.relation.gates_deferral,
                    released: r.relation.released,
                })
                .collect();
            let after = edges_after_patch(&before, &racer_patch(i));
            gate.wait().await;
            store
                .call(move |c| {
                    for e in &after {
                        c.execute(
                            "INSERT OR IGNORE INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at)
                             VALUES (?, 'p', ?, ?, 'blocks', 1, 0, 0, 'x')",
                            rusqlite::params![new_id(), e.from, e.to],
                        )?;
                    }
                    Ok(())
                })
                .await
                .unwrap();
        }
    })
    .await;
    let set = edge_set(&store).await;
    assert_eq!(set.len(), 16, "every racer's edges survived: the result is the union of eight patches");
    assert!(!(0..8).any(|k| set == serial_result(k)), "and it is no serial result");
}

fn racer_patch(k: usize) -> EdgePatch {
    EdgePatch { task_id: "t".into(), blocked_by: Some(vec![format!("x{k}")]), blocks: Some(vec![format!("y{k}")]), deferral: None }
}

async fn edge_set(store: &Store) -> Vec<(String, String)> {
    let rows = store.task_relations_list("p".into()).await.unwrap();
    let mut set: Vec<_> = rows.into_iter().map(|r| (r.relation.from, r.relation.to)).collect();
    set.sort();
    set
}

fn serial_result(k: usize) -> Vec<(String, String)> {
    vec![("t".into(), format!("y{k}")), (format!("x{k}"), "t".into())]
}

#[tokio::test]
async fn the_store_methods_reach_the_free_functions() {
    let (store, _home) = booted("edge-store").await;
    store.task_blocks_apply("p".into(), patch("t", Some(&["a"]), None, Some(&["b"]))).await.unwrap();
    assert_eq!(store.task_blocks_reachable_from(ids(&["a"]), None).await.unwrap().len(), 1);
    assert_eq!(store.task_deferral_release("t".into()).await.unwrap(), 1);
    store.task_parent_set("t".into(), None).await.unwrap();
}
