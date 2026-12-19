//! The schedule runner's manager start over the same real store, registry and prepare step as the fresh-start tests.

use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::time::Duration;

use loom_gateway::StartKind;

use super::deploy_staleness::{first_turn, live};
use super::*;
use crate::deploy_staleness::tests::Fixed;
use crate::deploy_staleness::{StalenessReadFailed, DEPLOY_STALENESS_NOT_MEASURED_NOTICE};
use crate::resume::ScheduledStart;
use crate::scheduler::{ResumeHost, ScheduleHost, SpawnKind, SpawnRequest, AUDITOR_START_NOT_WIRED};

const NOTE: &str = "[loom:test-note] supplied once for the whole tick";
const WORKER_WITH_VAULT_GRANT: &str = "INSERT INTO profiles (id, name, role, vault_write) VALUES ('rig-worker', 'rig', 'worker', 1);
     INSERT INTO agents (id, project_id, name, profile_id) VALUES ('bound', 'p', 'bound', 'rig-worker');";

fn unreadable() -> Arc<Fixed> {
    Arc::new(Fixed::new(Err(StalenessReadFailed("slow".to_owned())), false))
}

async fn session_count(rig: &Rig) -> i64 {
    rig.store.call(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?)).await.unwrap()
}

fn scheduled(schedule_id: &str, prompt: Option<&str>, deploy_note: Option<&str>) -> ScheduledStart {
    ScheduledStart { schedule_id: schedule_id.to_owned(), prompt: prompt.map(str::to_owned), deploy_note: deploy_note.map(str::to_owned) }
}

async fn add_schedule(rig: &Rig, id: &str, agent_id: &str, created_by: Option<&str>) {
    let created_by = created_by.map_or_else(|| "NULL".to_owned(), |by| format!("'{by}'"));
    let text = format!(
        "INSERT INTO schedules (id, agent_id, cron, enabled, next_fire_at, created_at, kind, created_by)
         VALUES ('{id}', '{agent_id}', '* * * * *', 1, '2026-12-02T11:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager', {created_by})"
    );
    rig.store.call(move |conn| Ok(conn.execute_batch(&text)?)).await.unwrap();
}

#[tokio::test]
async fn a_scheduled_start_pins_scheduled_spawn_and_carries_the_schedule_prompt_after_the_manager_block() {
    let source = unreadable();
    let rig = rig_with("scheduled-prompt", &[], false, source.clone()).await;
    let started = rig.svc.start_scheduled("a", scheduled("s1", Some(" do the audit \n"), Some(NOTE))).await.unwrap();
    assert_eq!(
        (started.role.as_deref(), started.process_state.as_str(), get(&rig, &started.id).await.scheduled_spawn),
        (Some("manager"), "live", true)
    );
    let prompt = first_turn(&rig, &started.id).await;
    assert!(prompt.starts_with(&format!("{NOTE}\n\n## Where things live")), "{prompt}");
    assert!(prompt.contains("\n\n---\nScheduled task:\ndo the audit"), "{prompt}");
    assert_eq!(source.reads.load(Ordering::SeqCst), 0, "a supplied notice is used with no second read");
    live(&rig, &started.id);
}

#[tokio::test]
async fn a_scheduled_start_with_no_notice_reads_its_own_and_an_ordinary_manager_start_is_not_scheduled() {
    let source = unreadable();
    let rig = rig_with("scheduled-own-read", &[], false, source.clone()).await;
    let started = rig.svc.start_scheduled("a", scheduled("s1", None, None)).await.unwrap();
    assert_eq!(source.reads.load(Ordering::SeqCst), 1);
    assert!(first_turn(&rig, &started.id).await.starts_with(&format!("{DEPLOY_STALENESS_NOT_MEASURED_NOTICE}\n\n## Where things live")));
    let other = rig_in("scheduled-ordinary", &[], false).await;
    let ordinary = other.svc.start("a", StartKind::Manager).await.unwrap();
    assert!(!get(&other, &ordinary.id).await.scheduled_spawn, "only the scheduler's own start is pinned");
}

#[tokio::test]
async fn only_a_schedule_a_human_created_carries_a_human_set_grant_onto_the_manager_role() {
    let rig = rig("scheduled-authority").await;
    rig.store.call(|conn| Ok(conn.execute_batch(WORKER_WITH_VAULT_GRANT)?)).await.unwrap();
    add_schedule(&rig, "by-agent", "bound", Some("agent")).await;
    add_schedule(&rig, "legacy", "bound", None).await;
    add_schedule(&rig, "by-human", "bound", Some("human")).await;
    for id in ["by-agent", "legacy", "deleted"] {
        let error = rig.svc.start_scheduled("bound", scheduled(id, None, Some(NOTE))).await.expect_err("refused");
        assert!(matches!(error, ResumeError::Resolve(_)), "{id}: {error:?}");
    }
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0));
    let started = rig.svc.start_scheduled("bound", scheduled("by-human", None, Some(NOTE))).await.unwrap();
    assert_eq!(started.role.as_deref(), Some("manager"));
}

#[tokio::test]
async fn a_schedule_rebound_to_an_agent_after_it_fell_due_no_longer_vouches_for_the_human() {
    let rig = rig("scheduled-authority-race").await;
    rig.store.call(|conn| Ok(conn.execute_batch(WORKER_WITH_VAULT_GRANT)?)).await.unwrap();
    add_schedule(&rig, "s1", "bound", Some("human")).await;
    let request = scheduled("s1", None, Some(NOTE));
    rig.svc.start_scheduled("bound", request.clone()).await.expect("a human-created schedule starts");
    rig.store.call(|conn| Ok(conn.execute("UPDATE schedules SET created_by = 'agent' WHERE id = 's1'", [])?)).await.unwrap();
    let error = rig.svc.start_scheduled("bound", request).await.expect_err("the stored provenance now says agent");
    assert!(matches!(error, ResumeError::Resolve(_)), "{error:?}");
    assert_eq!(session_count(&rig).await, 1, "the refused start made no second session");
}

#[tokio::test]
async fn the_host_starts_managers_and_never_falls_back_to_one_for_an_auditor() {
    let rig = rig_with("scheduled-host", &[], false, unreadable()).await;
    let host = ResumeHost::new(rig.svc.clone(), unreadable());
    for kind in [SpawnKind::Auditor, SpawnKind::WorkspaceAuditor] {
        let request = SpawnRequest { agent_id: "a".to_owned(), schedule_id: "s1".to_owned(), prompt: None, deploy_note: None };
        assert_eq!(host.start(kind, request).await, Err(AUDITOR_START_NOT_WIRED.to_owned()), "{kind:?}");
    }
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0), "an auditor schedule starts no manager");
    let request = SpawnRequest {
        agent_id: "a".to_owned(),
        schedule_id: "s1".to_owned(),
        prompt: Some("go".to_owned()),
        deploy_note: Some(NOTE.to_owned()),
    };
    let id = host.start(SpawnKind::Manager, request).await.unwrap();
    assert!(get(&rig, &id).await.scheduled_spawn);
    assert_eq!(
        host.read_deploy_note().await,
        Ok(DEPLOY_STALENESS_NOT_MEASURED_NOTICE.to_owned()),
        "a failing read renders the not-measured notice"
    );
}

#[tokio::test]
async fn the_host_reports_a_refused_start_as_its_error_text() {
    let rig = rig("scheduled-host-refused").await;
    let host = ResumeHost::new(rig.svc.clone(), unreadable());
    let request = SpawnRequest { agent_id: "ghost".to_owned(), schedule_id: "s1".to_owned(), prompt: None, deploy_note: None };
    let error = host.start(SpawnKind::Manager, request).await.expect_err("an unknown agent");
    assert_eq!(error, ResumeError::AgentNotFound.to_string(), "the failure text is what a failed fire records");
}

#[tokio::test]
async fn a_schedule_of_another_agent_vouches_for_nobody() {
    let rig = rig("scheduled-authority-other-agent").await;
    rig.store.call(|conn| Ok(conn.execute_batch(WORKER_WITH_VAULT_GRANT)?)).await.unwrap();
    add_schedule(&rig, "of-a", "a", Some("human")).await;
    let error = rig.svc.start_scheduled("bound", scheduled("of-a", None, Some(NOTE))).await.expect_err("the schedule is not this agent's");
    assert!(matches!(error, ResumeError::Resolve(_)), "{error:?}");
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0));
}

/// Holds the DB thread at the end of the first job that runs after it is armed, until released.
struct HeldJob {
    entered: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

fn hold_first_job(store: &Store) -> HeldJob {
    let (entered_tx, entered) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let (armed, release_rx) = (AtomicBool::new(true), Mutex::new(release_rx));
    store.set_job_hook(move || {
        if armed.swap(false, Ordering::SeqCst) {
            let _ = entered_tx.send(());
            let _ = release_rx.lock().map(|rx| rx.recv());
        }
    });
    HeldJob { entered, release }
}

#[tokio::test]
async fn a_rebind_and_demotion_that_land_between_the_start_reads_never_hand_the_new_profile_the_humans_authority() {
    let rig = rig("scheduled-authority-between-jobs").await;
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO profiles (id, name, role, vault_write) VALUES ('rig-worker', 'rig', 'worker', 1);
                 INSERT INTO agents (id, project_id, name) VALUES ('bound', 'p', 'bound');",
            )?)
        })
        .await
        .unwrap();
    add_schedule(&rig, "s1", "bound", Some("human")).await;
    let held = hold_first_job(&rig.store);
    let svc = rig.svc.clone();
    let start = tokio::spawn(async move { svc.start_scheduled("bound", scheduled("s1", None, Some(NOTE))).await });
    let HeldJob { entered, release } = held;
    let entered = tokio::task::spawn_blocking(move || (entered.recv_timeout(Duration::from_secs(30)), entered)).await.unwrap().0;
    entered.expect("the start's first store job ran");
    let store = rig.store.clone();
    let rebind = tokio::spawn(async move {
        store
            .call(|conn| {
                conn.execute("UPDATE agents SET profile_id = 'rig-worker' WHERE id = 'bound'", [])?;
                Ok(conn.execute("UPDATE schedules SET created_by = 'agent' WHERE id = 's1'", [])?)
            })
            .await
    });
    let queued = async {
        while rig.store.pending_jobs() == 0 {
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(30), queued).await.expect("the rebind queued behind the held job");
    release.send(()).expect("the DB thread is still held");
    rebind.await.unwrap().unwrap();
    let started = start.await.unwrap().expect("the start read one consistent agent and schedule");
    assert!(!started.vault_write, "the session carries the profile the agent had when its schedule was read, not the one bound after");
}
