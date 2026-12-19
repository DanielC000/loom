use super::*;
use crate::testing::mem;

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

fn row(id: &str, next: &str) -> ScheduleRow {
    ScheduleRow {
        id: id.to_owned(),
        name: format!("name {id}"),
        agent_id: "a".to_owned(),
        cron: "0 9 * * *".to_owned(),
        enabled: true,
        next_fire_at: next.to_owned(),
        last_fired_at: None,
        created_at: format!("2026-12-01T00:00:0{}.000Z", id.len()),
        kind: "manager".to_owned(),
        prompt: None,
        last_deferred_at: None,
        last_deferred_reason: None,
        created_by: Some("human".to_owned()),
    }
}

#[test]
fn a_schedule_round_trips_and_an_unknown_id_reads_nothing() {
    let conn = db();
    let stored =
        ScheduleRow { prompt: Some("  keep spacing  ".to_owned()), kind: "auditor".to_owned(), ..row("s1", "2026-12-02T09:00:00.000Z") };
    insert(&conn, &stored).unwrap();
    assert_eq!(get(&conn, "s1").unwrap(), Some(stored), "a non-blank prompt is stored verbatim, not trimmed");
    assert_eq!(get(&conn, "missing").unwrap(), None);
}

#[test]
fn a_blank_name_derives_the_crons_summary_and_a_blank_prompt_is_no_prompt() {
    let conn = db();
    insert(&conn, &ScheduleRow { name: "   ".into(), prompt: Some(" \n ".into()), ..row("s1", "2026-12-02T09:00:00.000Z") }).unwrap();
    insert(&conn, &ScheduleRow { name: "  padded  ".into(), ..row("s22", "2026-12-02T09:00:00.000Z") }).unwrap();
    let first = get(&conn, "s1").unwrap().unwrap();
    assert_eq!((first.name.as_str(), first.prompt), ("Every day at 9:00 AM", None));
    assert_eq!(get(&conn, "s22").unwrap().unwrap().name, "padded", "a name is stored trimmed");
}

#[test]
fn a_legacy_row_without_a_name_reads_the_crons_summary_and_without_provenance_reads_none() {
    let conn = db();
    conn.execute(
        "INSERT INTO schedules (id, agent_id, cron, enabled, next_fire_at, created_at) VALUES ('old', 'a', '0 17 * * 1-5', 0, 'n', 'c')",
        [],
    )
    .unwrap();
    conn.execute("UPDATE schedules SET name = '   ' WHERE id = 'old'", []).unwrap();
    let old = get(&conn, "old").unwrap().unwrap();
    assert_eq!((old.name.as_str(), old.kind.as_str(), old.enabled, old.created_by), ("Every weekday at 5:00 PM", "manager", false, None));
}

#[test]
fn schedules_list_by_creation_time() {
    let conn = db();
    for id in ["sss", "s", "ss"] {
        insert(&conn, &row(id, "2026-12-02T09:00:00.000Z")).unwrap();
    }
    let ids: Vec<String> = list(&conn).unwrap().into_iter().map(|s| s.id).collect();
    assert_eq!(ids, ["s", "ss", "sss"]);
}

#[test]
fn an_update_writes_only_the_fields_it_sets() {
    let conn = db();
    insert(&conn, &ScheduleRow { prompt: Some("p".into()), ..row("s1", "2026-12-02T09:00:00.000Z") }).unwrap();
    let before = get(&conn, "s1").unwrap().unwrap();
    update(&conn, "s1", SchedulePatch::default()).unwrap();
    assert_eq!(get(&conn, "s1").unwrap().unwrap(), before, "an empty patch writes nothing");
    let patch = SchedulePatch {
        name: Some(" renamed ".into()),
        cron: Some("0 8 * * *".into()),
        enabled: Some(false),
        next_fire_at: Some("2026-12-03T08:00:00.000Z".into()),
        kind: Some("workspace-auditor".into()),
        created_by: Some("agent".into()),
        ..SchedulePatch::default()
    };
    update(&conn, "s1", patch).unwrap();
    let after = get(&conn, "s1").unwrap().unwrap();
    let expected = ScheduleRow {
        name: "renamed".into(),
        cron: "0 8 * * *".into(),
        enabled: false,
        next_fire_at: "2026-12-03T08:00:00.000Z".into(),
        kind: "workspace-auditor".into(),
        created_by: Some("agent".into()),
        ..before
    };
    assert_eq!(after, expected, "the prompt, last-fired and deferral columns were left alone");
}

#[test]
fn a_blank_rename_never_blanks_the_name_and_a_blank_prompt_clears_it() {
    let conn = db();
    insert(&conn, &ScheduleRow { prompt: Some("p".into()), ..row("s1", "n") }).unwrap();
    update(&conn, "s1", SchedulePatch { name: Some("  ".into()), prompt: Maybe::Value("   ".into()), ..SchedulePatch::default() }).unwrap();
    let after = get(&conn, "s1").unwrap().unwrap();
    assert_eq!((after.name.as_str(), after.prompt), ("name s1", None));
}

#[test]
fn null_clears_a_nullable_column_and_absent_keeps_it() {
    let conn = db();
    insert(&conn, &ScheduleRow { prompt: Some("p".into()), last_fired_at: Some("f".into()), ..row("s1", "n") }).unwrap();
    mark_deferred(&conn, "s1", "d", "cap").unwrap();
    update(&conn, "s1", SchedulePatch { last_fired_at: Maybe::Null, prompt: Maybe::Null, ..SchedulePatch::default() }).unwrap();
    let cleared = get(&conn, "s1").unwrap().unwrap();
    assert_eq!((cleared.last_fired_at, cleared.prompt, cleared.last_deferred_at.as_deref()), (None, None, Some("d")));
    let patch = SchedulePatch { last_deferred_at: Maybe::Null, last_deferred_reason: Maybe::Null, ..SchedulePatch::default() };
    update(&conn, "s1", patch).unwrap();
    let ended = get(&conn, "s1").unwrap().unwrap();
    assert_eq!((ended.last_deferred_at, ended.last_deferred_reason), (None, None));
}

#[test]
fn only_enabled_schedules_at_or_before_now_are_due_and_they_come_soonest_first() {
    let conn = db();
    insert(&conn, &row("late", "2026-12-03T00:00:00.000Z")).unwrap();
    insert(&conn, &row("b", "2026-12-02T00:00:00.000Z")).unwrap();
    insert(&conn, &row("a", "2026-12-01T00:00:00.000Z")).unwrap();
    insert(&conn, &ScheduleRow { enabled: false, ..row("off", "2026-12-01T00:00:00.000Z") }).unwrap();
    let due: Vec<String> = list_due(&conn, "2026-12-02T00:00:00.000Z").unwrap().into_iter().map(|s| s.id).collect();
    assert_eq!(due, ["a", "b"], "the boundary instant is due; a disabled or later schedule is not");
}

#[test]
fn a_fire_advances_the_slot_and_ends_the_deferral_episode() {
    let conn = db();
    insert(&conn, &row("s1", "2026-12-02T09:00:00.000Z")).unwrap();
    mark_deferred(&conn, "s1", "2026-12-02T09:00:00.000Z", "manager cap (3) reached").unwrap();
    let deferred = get(&conn, "s1").unwrap().unwrap();
    assert_eq!(
        (deferred.last_deferred_at.as_deref(), deferred.last_deferred_reason.as_deref()),
        (Some("2026-12-02T09:00:00.000Z"), Some("manager cap (3) reached"))
    );
    assert!(claim_fire(&conn, "s1", "2026-12-02T09:00:00.000Z", "2026-12-02T09:01:00.000Z", "2026-12-03T09:00:00.000Z").unwrap());
    let fired = get(&conn, "s1").unwrap().unwrap();
    assert_eq!(fired.last_fired_at.as_deref(), Some("2026-12-02T09:01:00.000Z"));
    assert_eq!(fired.next_fire_at, "2026-12-03T09:00:00.000Z");
    assert_eq!((fired.last_deferred_at, fired.last_deferred_reason), (None, None));
}

#[test]
fn a_claim_is_made_once_and_only_on_an_enabled_schedule_still_on_the_slot_that_was_read() {
    let conn = db();
    insert(&conn, &row("s1", "2026-12-02T09:00:00.000Z")).unwrap();
    insert(&conn, &ScheduleRow { enabled: false, ..row("off", "2026-12-02T09:00:00.000Z") }).unwrap();
    let claim = |id: &str, due: &str| claim_fire(&conn, id, due, "f", "2026-12-03T09:00:00.000Z").unwrap();
    assert!(!claim("off", "2026-12-02T09:00:00.000Z"), "a schedule disabled since it was read is not claimed");
    assert!(!claim("gone", "2026-12-02T09:00:00.000Z"), "a deleted schedule is not claimed");
    assert!(!claim("s1", "2026-12-02T08:00:00.000Z"), "a schedule that moved off the slot that was read is not claimed");
    assert!(claim("s1", "2026-12-02T09:00:00.000Z"));
    assert!(!claim("s1", "2026-12-02T09:00:00.000Z"), "a second claim of the same slot loses");
    let untouched = get(&conn, "off").unwrap().unwrap();
    assert_eq!((untouched.last_fired_at, untouched.next_fire_at.as_str()), (None, "2026-12-02T09:00:00.000Z"));
}

#[test]
fn a_delete_removes_only_that_schedule_and_a_second_delete_is_quiet() {
    let conn = db();
    insert(&conn, &row("s1", "n")).unwrap();
    insert(&conn, &row("s22", "n")).unwrap();
    delete(&conn, "s1").unwrap();
    delete(&conn, "s1").unwrap();
    let left: Vec<String> = list(&conn).unwrap().into_iter().map(|s| s.id).collect();
    assert_eq!(left, ["s22"]);
}

#[tokio::test]
async fn the_store_methods_read_what_they_wrote() {
    let (store, _home) = crate::testing::booted("schedules").await;
    crate::testing::seed_store_session(&store, "s").await;
    store.schedule_insert(row("s1", "2026-12-02T09:00:00.000Z")).await.unwrap();
    store.schedule_mark_deferred("s1".into(), "d".into(), "why".into()).await.unwrap();
    store.schedule_update("s1".into(), SchedulePatch { enabled: Some(true), ..SchedulePatch::default() }).await.unwrap();
    assert_eq!(store.schedule_list_due("2026-12-02T09:00:00.000Z".into()).await.unwrap().len(), 1);
    assert!(store
        .schedule_claim_fire("s1".into(), "2026-12-02T09:00:00.000Z".into(), "f".into(), "2026-12-03T09:00:00.000Z".into())
        .await
        .unwrap());
    let fired = store.schedule_get("s1".into()).await.unwrap().unwrap();
    assert_eq!((fired.last_fired_at.as_deref(), fired.last_deferred_at), (Some("f"), None));
    assert_eq!(store.schedule_list().await.unwrap().len(), 1);
    store.schedule_delete("s1".into()).await.unwrap();
    assert_eq!(store.schedule_get("s1".into()).await.unwrap(), None);
}
