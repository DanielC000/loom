//! The schedule runner's public surface, named and driven from outside the crate: every type its signatures carry is reachable, and a tick over a real store
//! with the wake scheduler's stand-in gates fires a due schedule and files its event.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use loom::deploy_staleness::StalenessSource;
use loom::resume::{ResumeService, ScheduledStart};
use loom::scheduler::{
    Caps, NextFire, ResumeHost, ScheduleHost, Scheduler, SpawnKind, SpawnRequest, TickReport, AUDITOR_START_NOT_WIRED, TICK_INTERVAL,
};
use loom::wake::{PauseControl, UsageGate};
use loom_store::Store;
use tokio_util::sync::CancellationToken;

struct Home(std::path::PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

#[derive(Clone)]
struct Recorder(Arc<Mutex<Vec<(SpawnKind, SpawnRequest)>>>);

impl ScheduleHost for Recorder {
    async fn read_deploy_note(&self) -> Result<String, String> {
        Ok(String::new())
    }

    async fn start(&self, kind: SpawnKind, request: SpawnRequest) -> Result<String, String> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).push((kind, request));
        Ok("m1".to_owned())
    }
}

struct EveryMinute;

impl NextFire for EveryMinute {
    fn next_fire_at(&self, _cron: &str, _from_ms: i64) -> Result<String, String> {
        Ok("2026-12-02T12:01:00.000Z".to_owned())
    }
}

/// Nothing paused and no usage limit: what a test says when a pause or a usage read is not the subject. The daemon has no such stand-in.
struct Clear;

impl PauseControl for Clear {
    fn is_paused(&self, _manager_id: &str) -> bool {
        false
    }

    fn is_globally_paused(&self) -> bool {
        false
    }

    fn kill_epoch(&self) -> loom::wake::KillEpoch {
        loom::wake::KillEpoch::default()
    }
}

impl UsageGate for Clear {
    fn is_limited(&self) -> bool {
        false
    }
}

/// Names the pieces a wiring card builds on without running them: a signature that stops being nameable from outside fails to compile here.
#[allow(dead_code, reason = "compiled, never called: it names the public signatures")]
fn names(resume: ResumeService, staleness: Arc<dyn StalenessSource>) -> (ResumeHost, ScheduledStart) {
    let _: &dyn PauseControl = &Clear;
    let _: &dyn UsageGate = &Clear;
    (ResumeHost::new(resume, staleness), ScheduledStart::default())
}

#[tokio::test]
async fn a_tick_over_a_real_store_fires_a_due_schedule_through_the_public_seams() -> Result<(), Box<dyn std::error::Error>> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("ss-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    let store = Store::boot(&home.0).await?;
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO schedules (id, agent_id, cron, enabled, next_fire_at, created_at, kind, created_by)
                 VALUES ('s1', 'a', '* * * * *', 1, '2026-12-02T11:00:00.000Z', '2026-01-01T00:00:00.000Z', 'auditor', 'human');",
            )?)
        })
        .await?;
    let host = Recorder(Arc::default());
    let scheduler = Scheduler::new(
        store,
        host.clone(),
        Arc::new(EveryMinute),
        Arc::new(Clear),
        Arc::new(Clear),
        Caps::default(),
        CancellationToken::new(),
    );
    let now = loom_store::millis_from_iso("2026-12-02T12:00:00.000Z").ok_or("a canonical instant")?;
    let report: TickReport = scheduler.tick(now).await?;
    assert_eq!(report.fired, ["s1"]);
    let starts = host.0.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let request = SpawnRequest { agent_id: "a".to_owned(), schedule_id: "s1".to_owned(), prompt: None, deploy_note: None };
    assert_eq!(starts, [(SpawnKind::Auditor, request)]);
    assert_eq!((TICK_INTERVAL.as_secs(), AUDITOR_START_NOT_WIRED), (60, "auditor start not wired"));
    Ok(())
}
