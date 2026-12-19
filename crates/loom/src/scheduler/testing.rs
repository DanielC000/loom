//! What the scheduler's tests share: a booted store in a temp home holding project `p` and agent `a`, and the rows a schedule test starts from.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use loom_contract::event::OrchestrationEvent;
use loom_store::{iso_from_millis, millis_from_iso, ScheduleRow, Store};

pub(super) const NOW: &str = "2026-12-02T12:00:00.000Z";
pub(super) const PAST: &str = "2026-12-02T11:00:00.000Z";
pub(super) const FUTURE: &str = "2026-12-02T13:00:00.000Z";

static HOMES: AtomicUsize = AtomicUsize::new(0);

pub(super) struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

pub(super) fn now_ms() -> i64 {
    millis_from_iso(NOW).expect("a canonical instant")
}

pub(super) async fn world(tag: &str) -> (Store, Home) {
    let dir = std::env::temp_dir().join(format!("ls-{tag}-{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::SeqCst)));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir).unwrap();
    let home = Home(dir);
    let store = Store::boot(&home.0).await.unwrap();
    sql(
        &store,
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
         INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
         INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, created_at, last_activity)
         VALUES ('m1', 'p', 'a', '/w', 'exited', 'resumable', 'manager', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
    )
    .await;
    (store, home)
}

pub(super) async fn sql(store: &Store, text: impl Into<String>) {
    let text = text.into();
    store.call(move |conn| Ok(conn.execute_batch(&text)?)).await.unwrap();
}

/// An enabled manager schedule of agent `a`, due since `PAST`, with no deferral and no provenance (a legacy row).
pub(super) fn schedule(id: &str, cron: &str) -> ScheduleRow {
    ScheduleRow {
        id: id.to_owned(),
        name: id.to_owned(),
        agent_id: "a".to_owned(),
        cron: cron.to_owned(),
        enabled: true,
        next_fire_at: PAST.to_owned(),
        last_fired_at: None,
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        kind: "manager".to_owned(),
        prompt: None,
        last_deferred_at: None,
        last_deferred_reason: None,
        created_by: None,
    }
}

/// An hour before the host clock: a slot a real runner finds due at any load, which a fixed date or a margin ahead of now cannot promise.
pub(super) fn past_iso() -> String {
    iso_from_millis(super::system_now_ms() - 3_600_000)
}

/// A yearly schedule already due, for a started runner's boot reconcile to move on. Its `schedule_fire_missed` event proves the reconcile has read the
/// list of schedules, so a row made due after it is never mistaken for a slot missed while the daemon was down.
pub(super) async fn insert_canary(store: &Store) {
    insert(store, ScheduleRow { next_fire_at: past_iso(), ..schedule("canary", "0 0 1 1 *") }).await;
}

/// Waits for the canary's reconcile, then makes `ids` due; returns their slot.
pub(super) async fn make_due_after_reconcile(store: &Store, ids: &[&str]) -> String {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    while events(store, "schedule_fire_missed").await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline, "the runner's boot reconcile never ran");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let due = past_iso();
    let list = ids.iter().map(|id| format!("'{id}'")).collect::<Vec<_>>().join(", ");
    sql(store, format!("UPDATE schedules SET next_fire_at = '{due}' WHERE id IN ({list});")).await;
    due
}

pub(super) async fn insert(store: &Store, row: ScheduleRow) -> ScheduleRow {
    store.schedule_insert(row.clone()).await.unwrap();
    row
}

pub(super) async fn row(store: &Store, id: &str) -> ScheduleRow {
    store.schedule_get(id.to_owned()).await.unwrap().expect("the schedule row")
}

pub(super) async fn events(store: &Store, kind: &str) -> Vec<OrchestrationEvent> {
    store.events_since(0, 1000).await.unwrap().into_iter().map(|row| row.event).filter(|event| event.kind == kind).collect()
}
