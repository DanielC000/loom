//! `boot`: when the runner starts, what `Settings` reads, and a due schedule fired through the same start context, resume service and host `main` builds.

#![allow(clippy::disallowed_methods, reason = "a test makes and reads its own temp files synchronously")]

use std::ffi::OsString;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use loom_contract::config::{resolve_config, EnvLayer, PlatformConfigOverride};
use loom_contract::number::JsNumber;
use loom_gateway::project_validate::probe::RealProbe;
use loom_pty::fake::FakeBackend;
use loom_skills::SkillStore;
use tokio::runtime::Handle;

use super::testing::{events, insert, insert_canary, make_due_after_reconcile, past_iso, row, schedule, world};
use super::*;
use crate::deploy_staleness::Packaged;
use crate::env::Env;
use crate::resume::ResumeService;
use crate::session_recorder::NoSignals;
use crate::spawn::claim::{ClaimBuilder, NoMerges};
use crate::spawn::prepare::tests::Fx;

const WAIT: Duration = Duration::from_secs(30);

fn env_with(vars: &[(&str, &str)]) -> Env {
    let home = std::env::temp_dir().join("loom-scheduler-settings");
    let mut all = vec![(OsString::from("LOOM_HOME"), home.into_os_string())];
    all.extend(vars.iter().map(|(name, value)| (OsString::from(*name), OsString::from(*value))));
    Env::from_vars(all, Some(std::env::temp_dir())).unwrap()
}

fn settings_of(env: &Env, platform: &PlatformConfigOverride) -> Settings {
    Settings::from_config(env, &resolve_config(None, Some(platform), &EnvLayer::default()))
}

#[test]
fn the_gate_is_the_env_flag_or_the_resolved_flag_and_the_env_flag_is_only_the_literal_one() {
    let off = PlatformConfigOverride::default();
    let on = PlatformConfigOverride { scheduler_enabled: Some(true), ..PlatformConfigOverride::default() };
    let rows = [
        (env_with(&[]), &off, false, "neither"),
        (env_with(&[("LOOM_SCHEDULER_ENABLED", "1")]), &off, true, "the env flag alone"),
        (env_with(&[]), &on, true, "the setting alone"),
        (env_with(&[("LOOM_SCHEDULER_ENABLED", "0")]), &on, true, "a zero env flag does not turn the setting off"),
        (env_with(&[("LOOM_SCHEDULER_ENABLED", "true")]), &off, false, "only the literal 1 counts"),
    ];
    for (env, platform, enabled, why) in rows {
        assert_eq!(settings_of(&env, platform).enabled, enabled, "{why}");
    }
}

#[test]
fn the_caps_are_the_platform_override_before_the_default_and_the_cadence_is_the_watcher_setting() {
    let none = settings_of(&env_with(&[]), &PlatformConfigOverride::default());
    assert_eq!((none.caps, none.tick_ms), (Caps { managers: 3.0, auditors: 2.0 }, 60_000.0));
    let over = PlatformConfigOverride {
        max_concurrent_managers: Some(JsNumber(7.0)),
        max_concurrent_auditors: Some(JsNumber(4.0)),
        ..PlatformConfigOverride::default()
    };
    assert_eq!(settings_of(&env_with(&[]), &over).caps, Caps { managers: 7.0, auditors: 4.0 });
    let half = PlatformConfigOverride { max_concurrent_managers: Some(JsNumber(0.0)), ..PlatformConfigOverride::default() };
    assert_eq!(
        settings_of(&env_with(&[]), &half).caps,
        Caps { managers: 0.0, auditors: 2.0 },
        "an explicit zero is a cap, not an absent one"
    );
}

#[test]
fn an_unusable_cadence_reads_as_the_default() {
    let at = |tick_ms: f64| Settings { enabled: true, tick_ms, caps: Caps::default() }.interval();
    assert_eq!(at(1500.0), Duration::from_millis(1500));
    for unusable in [0.0, -5.0, f64::NAN, f64::INFINITY] {
        assert_eq!(at(unusable), TICK_INTERVAL, "{unusable}");
    }
}

/// Counts the starts it is asked for.
#[derive(Clone, Default)]
struct Counting(Arc<AtomicUsize>);

impl ScheduleHost for Counting {
    async fn read_deploy_note(&self) -> Result<String, String> {
        Ok(String::new())
    }

    async fn start(&self, _kind: SpawnKind, _request: SpawnRequest) -> Result<String, String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok("m1".to_owned())
    }
}

struct Clear;

impl PauseControl for Clear {
    fn is_paused(&self, _manager_id: &str) -> bool {
        false
    }

    fn is_globally_paused(&self) -> bool {
        false
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }
}

impl UsageGate for Clear {
    fn is_limited(&self) -> bool {
        false
    }
}

fn gates() -> Option<Gates> {
    Some(Gates { pause: Arc::new(Clear), usage: Arc::new(Clear) })
}

/// Counts the cron computations: the runner's boot reconcile and every pass reach it, so a runner that was started leaves a count.
#[derive(Default)]
struct CountingCron(AtomicUsize);

impl NextFire for CountingCron {
    fn next_fire_at(&self, _cron: &str, _from_ms: i64) -> Result<String, String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok("2099-01-01T00:00:00.000Z".to_owned())
    }
}

#[tokio::test]
async fn an_enabled_boot_with_no_gates_starts_nothing_and_a_disabled_one_starts_nothing_either() {
    let (store, _home) = world("boot-gates").await;
    // A slot already due: a started runner's reconcile would compute its next fire at once.
    insert(&store, ScheduleRow { next_fire_at: past_iso(), ..schedule("s1", "* * * * *") }).await;
    let (host, cron) = (Counting::default(), Arc::new(CountingCron::default()));
    let enabled = Settings { enabled: true, tick_ms: 1.0, caps: Caps::default() };
    let missing = boot(enabled, store.clone(), host.clone(), cron.clone(), None, CancellationToken::new());
    assert!(matches!(missing, Booted::GatesMissing), "an enabled boot without gates must not start the runner");
    let off = Settings { enabled: false, ..enabled };
    assert!(matches!(boot(off, store.clone(), host.clone(), cron.clone(), gates(), CancellationToken::new()), Booted::Disabled));
    let running = boot(enabled, store, host.clone(), cron.clone(), gates(), CancellationToken::new());
    let Booted::Running(runner) = running else { panic!("an enabled boot with gates did not start the runner") };
    // The started runner reconciles the due slot at once, which is the cron count the two refusals above never reached.
    let deadline = tokio::time::Instant::now() + WAIT;
    while cron.0.load(Ordering::SeqCst) == 0 {
        assert!(tokio::time::Instant::now() < deadline, "the started runner never reconciled");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(cron.0.load(Ordering::SeqCst), 1, "the refused boots computed nothing: only the started runner's reconcile did");
    assert_eq!(host.0.load(Ordering::SeqCst), 0);
    assert_eq!(runner.stop(Duration::from_secs(5), std::future::pending()).await, StopEnd::Joined);
}

/// A booted home holding project `p` (its repo the fixture's work dir), agent `a`, the reconcile canary and a manager schedule that is not due yet.
async fn manager_schedule_not_yet_due(fx: &Fx, store: &Store) {
    let cwd = fx.cwd.to_string_lossy().replace('\'', "''");
    let sql = format!(
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '{cwd}', '/v', '2026-01-01T00:00:00.000Z');
         INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');"
    );
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await.unwrap();
    insert_canary(store).await;
    insert(store, ScheduleRow { next_fire_at: "2098-01-01T00:00:00.000Z".to_owned(), ..schedule("s1", "* * * * *") }).await;
}

#[tokio::test]
async fn a_due_schedule_fires_a_live_manager_through_the_start_context_the_resume_service_and_the_host_main_builds() {
    let fx = Arc::new(Fx::new("sched-boot-build"));
    std::fs::write(fx.claude_bin(), "").unwrap();
    let vars = [
        (OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string()),
        (OsString::from("LOOM_CLAUDE_BIN"), fx.claude_bin().into_os_string()),
    ];
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    manager_schedule_not_yet_due(&fx, &store).await;
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let backend = Arc::new(FakeBackend::new());
    let usage = Arc::new(loom_engine::ClaudeUsageFile::new(&env.home, 12));
    let parts = crate::start::build(&env, &store, &skills, Arc::new(NoSignals), backend.clone(), CancellationToken::new(), usage);
    let sources = Arc::new(crate::spawn::sources::SpawnSources::new(&env, &store).with_hook_assets(fx.assets.clone()));
    let claims = ClaimBuilder::new(store.clone(), Handle::current(), Arc::new(NoMerges), Arc::new(loom_gateway::PauseLatch::new()));
    let staleness: Arc<dyn crate::deploy_staleness::StalenessSource> = Arc::new(Packaged);
    let service = ResumeService::new(
        store.clone(),
        Arc::clone(&parts.ctx),
        sources,
        claims,
        Arc::new(RealProbe),
        env.clone(),
        Arc::clone(&staleness),
    );
    let settings = Settings { enabled: true, tick_ms: 5.0, caps: Caps::default() };
    let booted = boot(settings, store.clone(), ResumeHost::new(service, staleness), Arc::new(OsCron), gates(), CancellationToken::new());
    let Booted::Running(runner) = booted else { panic!("the runner was not started") };
    let due = make_due_after_reconcile(&store, &["s1"]).await;
    let deadline = tokio::time::Instant::now() + WAIT;
    while events(&store, "schedule_fired").await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline, "the due schedule never fired through the booted runner");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let fired = events(&store, "schedule_fired").await;
    assert_eq!(fired.len(), 1, "one slot, one start");
    let session = store.session_get(fired[0].manager_session_id.clone()).await.unwrap().expect("the started session's row");
    assert_eq!((session.process_state.as_str(), session.role.as_deref(), session.scheduled_spawn), ("live", Some("manager"), true));
    assert_eq!(backend.spawns(), 1, "the start reached the pty backend");
    let slot = row(&store, "s1").await;
    assert!(slot.last_fired_at.is_some() && slot.next_fire_at > due, "the slot is claimed and advanced to the next real minute");
    runner.stop(Duration::from_secs(5), std::future::pending()).await;
}
