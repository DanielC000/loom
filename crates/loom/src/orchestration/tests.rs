//! The wiring `main` calls: one latch for every consumer, both tickers started with the real gates (the real latch, and the real usage read over a real
//! `claude-usage.json`), the status honest about the runner, and the stop order. Spawns and the session layer are fakes; the gates, the store and the
//! tickers are the real ones. Every wait is on an event the fakes signal.

use std::collections::HashSet;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use loom_gateway::GLOBAL_SCOPE;
use loom_store::{iso_from_millis, iso_now, millis_from_iso, ScheduleRow, WakeRow};
use serde_json::json;
use tokio::sync::Notify;

use super::*;
use crate::nudge::{Dispatch, Nudge, NudgeReceipt};
use crate::scheduler::{Caps, SpawnKind, SpawnRequest};
use crate::spawn::claim::NoMerges;
use crate::wake::{Presence, WakeFailure, WakeResume};

const WAIT: Duration = Duration::from_secs(30);
const PAST: &str = "2026-12-02T11:00:00.000Z";
static HOMES: AtomicUsize = AtomicUsize::new(0);

struct World {
    env: Env,
    store: Store,
}

impl Drop for World {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.env.home).unwrap_or_default();
    }
}

async fn world(tag: &str) -> World {
    let dir = std::env::temp_dir().join(format!("lo-{tag}-{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::SeqCst)));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir).unwrap();
    let env = Env::from_vars([(OsString::from("LOOM_HOME"), dir.into_os_string())], Some(std::env::temp_dir())).unwrap();
    let store = Store::boot(&env.home).await.unwrap();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, created_at, last_activity)
                 VALUES ('s1', 'p', 'a', '/w', 'exited', 'resumable', 'worker', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
            )?)
        })
        .await
        .unwrap();
    World { env, store }
}

fn usage_file(world: &World) -> PathBuf {
    world.env.home.join("tmp").join("claude-usage.json")
}

fn limit_the_account(world: &World) {
    let now = millis_from_iso(&iso_now()).unwrap();
    let record = json!({ "lastRateLimitAt": iso_from_millis(now), "lastResetsAt": iso_from_millis(now + 3_600_000) });
    std::fs::create_dir_all(usage_file(world).parent().unwrap()).unwrap();
    std::fs::write(usage_file(world), record.to_string()).unwrap();
}

fn clear_the_limit(world: &World) {
    std::fs::remove_file(usage_file(world)).unwrap();
}

async fn until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !condition() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

async fn signalled(what: &str, notify: &Notify) {
    tokio::time::timeout(WAIT, notify.notified()).await.unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

/// A schedule host that records each tick's note read (a tick with a due manager schedule reads it before the gates) and each start.
#[derive(Default)]
struct Schedules {
    reads: AtomicUsize,
    starts: AtomicUsize,
    started: Notify,
    /// When set, a start waits here: a window that stays open.
    hold: Mutex<Option<Arc<Notify>>>,
}

struct ScheduleHandle(Arc<Schedules>);

impl ScheduleHost for ScheduleHandle {
    async fn read_deploy_note(&self) -> Result<String, String> {
        self.0.reads.fetch_add(1, Ordering::SeqCst);
        Ok("note".to_owned())
    }

    async fn start(&self, _kind: SpawnKind, request: SpawnRequest) -> Result<String, String> {
        self.0.starts.fetch_add(1, Ordering::SeqCst);
        self.0.started.notify_one();
        let hold = self.0.hold.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some(hold) = hold {
            hold.notified().await;
        }
        Ok(format!("started-{}", request.schedule_id))
    }
}

struct Daily;

impl NextFire for Daily {
    fn next_fire_at(&self, _cron: &str, from_ms: i64) -> Result<String, String> {
        Ok(iso_from_millis(from_ms + 86_400_000))
    }
}

/// A wake host that records every presence read (each one is a wake the tick claimed), every resume and every nudge.
#[derive(Default)]
struct Wakes {
    presences: AtomicUsize,
    exiting: Mutex<HashSet<String>>,
    resumed: Mutex<Vec<String>>,
    nudges: Mutex<Vec<Nudge>>,
    nudged: Notify,
}

struct WakeHandle(Arc<Wakes>);

impl WakeHost for WakeHandle {
    fn presence(&self, session_id: &str) -> Presence {
        self.0.presences.fetch_add(1, Ordering::SeqCst);
        if self.0.exiting.lock().unwrap_or_else(PoisonError::into_inner).contains(session_id) {
            Presence::Exiting
        } else {
            Presence::Absent
        }
    }

    async fn resume(&self, session_id: &str) -> Result<WakeResume, WakeFailure> {
        self.0.resumed.lock().unwrap_or_else(PoisonError::into_inner).push(session_id.to_owned());
        Ok(WakeResume::Resumed)
    }

    fn nudge(&self, nudge: Nudge) -> NudgeReceipt {
        self.0.nudges.lock().unwrap_or_else(PoisonError::into_inner).push(nudge);
        self.0.nudged.notify_one();
        NudgeReceipt::known(Dispatch::Dispatched)
    }
}

struct Rig {
    world: World,
    orchestration: Orchestration,
    schedules: Arc<Schedules>,
    wakes: Arc<Wakes>,
    draining: CancellationToken,
}

impl Rig {
    async fn new(tag: &str) -> Self {
        let world = world(tag).await;
        let orchestration = Orchestration::with_check(&world.env, world.store.clone(), Handle::current(), crate::usage::open_check());
        Self { world, orchestration, schedules: Arc::default(), wakes: Arc::default(), draining: CancellationToken::new() }
    }

    fn start(&self, enabled: bool, recovered: Option<CancellationToken>) -> Tickers {
        self.orchestration.start(Plan {
            scheduler: Settings { enabled, tick_ms: 10.0, caps: Caps::default() },
            wake_ms: 10.0,
            store: self.world.store.clone(),
            schedule_host: ScheduleHandle(Arc::clone(&self.schedules)),
            next_fire: Arc::new(Daily),
            wake_host: WakeHandle(Arc::clone(&self.wakes)),
            recovered,
            draining: self.draining.clone(),
        })
    }

    /// Starts an enabled runner and waits until its boot reconcile has read the table: a slot found due at boot is a missed one, never a fire. A yearly
    /// canary that is already due proves the reconcile ran; the schedule `due` exists but is not due yet.
    async fn start_reconciled(&self, recovered: Option<CancellationToken>) -> Tickers {
        let store = &self.world.store;
        store.schedule_insert(ScheduleRow { next_fire_at: ago(3_600_000), ..schedule("canary", "0 0 1 1 *") }).await.unwrap();
        store
            .schedule_insert(ScheduleRow { next_fire_at: "2999-01-01T00:00:00.000Z".to_owned(), ..schedule("due", "* * * * *") })
            .await
            .unwrap();
        let tickers = self.start(true, recovered);
        assert!(tickers.scheduler_running(), "an enabled runner with the gates is started");
        let deadline = tokio::time::Instant::now() + WAIT;
        while !self.world.store.events_since(0, 100).await.unwrap().iter().any(|row| row.event.kind == "schedule_fire_missed") {
            assert!(tokio::time::Instant::now() < deadline, "the runner's boot reconcile never ran");
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        tickers
    }

    async fn make_due(&self) {
        let due = ago(3_600_000);
        self.world
            .store
            .call(move |conn| Ok(conn.execute("UPDATE schedules SET next_fire_at = ?1 WHERE id = 'due'", [due])?))
            .await
            .unwrap();
    }

    async fn due_wake(&self, id: &str, session: &str) {
        let wake = WakeRow {
            id: id.to_owned(),
            session_id: session.to_owned(),
            wake_at: ago(60_000),
            note: format!("note {id}"),
            created_at: "2026-12-01T00:00:00.000Z".to_owned(),
            route: None,
        };
        self.world.store.wake_insert(wake).await.unwrap();
    }

    async fn wake_row(&self, id: &str) -> Option<WakeRow> {
        self.world.store.wake_get(id.to_owned()).await.unwrap()
    }

    /// Waits for `count` more ticks of the schedule runner with a due schedule it holds (each reads the deploy note before it asks the gates).
    async fn ticks_of_the_runner(&self, count: usize) {
        let target = self.schedules.reads.load(Ordering::SeqCst) + count;
        // A start ends the wait too: a runner that fired what it should have held is judged by the caller's assertion on `starts`, not by a timeout.
        until("the runner to tick", || {
            self.schedules.reads.load(Ordering::SeqCst) >= target || self.schedules.starts.load(Ordering::SeqCst) > 0
        })
        .await;
    }

    async fn stop(&self, tickers: Tickers) -> Stopped {
        tickers.stop(Bounds { scheduler: Duration::from_millis(20), wake: WAIT }, std::future::pending()).await
    }
}

fn ago(ms: i64) -> String {
    iso_from_millis(millis_from_iso(&iso_now()).unwrap() - ms)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_latch_the_gateway_mutates_is_the_one_every_other_consumer_reads() {
    let rig = Rig::new("latch").await;
    let tickers = rig.start(false, None);
    let context = rig.orchestration.context(&tickers);
    let (control, direct) = (rig.orchestration.pause_control(), rig.orchestration.pause());
    context.pause.pause("m1");
    assert!(
        control.is_paused("m1") && direct.is_paused("m1"),
        "a manager's pause through the gateway is seen by the recycler, the watcher and the tickers"
    );
    assert!(!control.is_globally_paused());
    context.pause.pause(GLOBAL_SCOPE);
    assert!(control.is_globally_paused() && direct.is_globally_paused());
    context.pause.resume(GLOBAL_SCOPE);
    assert!(!control.is_globally_paused(), "a resume through the gateway is seen too");
    rig.stop(tickers).await;
}

/// The recycler's lifecycle and the claim builder read the latch the gateway's kill route sets: the pause and the kill epoch both.
#[tokio::test(flavor = "multi_thread")]
async fn the_lifecycle_and_the_claim_builder_read_the_latch_a_kill_sets() {
    let rig = Rig::new("latch-kill").await;
    let life = rig.orchestration.lifecycle(CancellationToken::new(), 0);
    let claims = rig.orchestration.claims(rig.world.store.clone(), Handle::current(), Arc::new(NoMerges));
    assert_eq!((life.pause.kill_epoch().0, claims.kill_epoch().0), (0, 0));
    rig.orchestration.pause().kill();
    assert!(life.pause.is_globally_paused(), "the recycler's human pause is the gateway's");
    assert_eq!((life.pause.kill_epoch().0, claims.kill_epoch().0), (1, 1), "a kill moves the epoch every start decides against");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_enabled_runner_with_the_gates_starts_fires_a_due_schedule_and_the_status_says_so() {
    let rig = Rig::new("fires").await;
    let tickers = rig.start_reconciled(None).await;
    assert!(tickers.scheduler_running());
    assert!(rig.orchestration.context(&tickers).scheduler_enabled, "the status reports the runner's real state");
    rig.make_due().await;
    signalled("the due schedule's start", &rig.schedules.started).await;
    assert_eq!(rig.schedules.starts.load(Ordering::SeqCst), 1);
    let stopped = rig.stop(tickers).await;
    assert!(stopped.scheduler.is_some(), "a running runner is stopped");
    assert_eq!(stopped.wake, WakeEnd::Joined);
    assert_eq!(Arc::strong_count(&rig.wakes), 1, "the wake ticker has ended: its task dropped the host");
    assert_eq!(Arc::strong_count(&rig.schedules), 1, "the schedule runner has ended: its task and passes dropped the host");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_disabled_runner_starts_nothing_while_the_wake_ticker_still_runs_and_the_status_says_so() {
    let rig = Rig::new("disabled").await;
    rig.world.store.schedule_insert(schedule("due", "* * * * *")).await.unwrap();
    rig.due_wake("w1", "s1").await;
    let tickers = rig.start(false, None);
    assert!(!tickers.scheduler_running());
    assert!(!rig.orchestration.context(&tickers).scheduler_enabled);
    signalled("the wake ticker's note", &rig.wakes.nudged).await;
    assert_eq!(rig.schedules.reads.load(Ordering::SeqCst), 0, "the runner never ticked: the wake ticker had run by now");
    assert_eq!(rig.schedules.starts.load(Ordering::SeqCst), 0);
    let stopped = rig.stop(tickers).await;
    assert_eq!(stopped.scheduler, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_holds_a_due_schedule_and_the_resume_releases_it() {
    let rig = Rig::new("pause").await;
    let tickers = rig.start_reconciled(None).await;
    let context = rig.orchestration.context(&tickers);
    context.pause.pause(GLOBAL_SCOPE);
    rig.make_due().await;
    rig.ticks_of_the_runner(3).await;
    assert_eq!(rig.schedules.starts.load(Ordering::SeqCst), 0, "three ticks saw the schedule due and held it");
    context.pause.resume(GLOBAL_SCOPE);
    signalled("the released start", &rig.schedules.started).await;
    rig.stop(tickers).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_usage_limit_holds_a_due_schedule_and_clearing_it_releases_it() {
    let rig = Rig::new("usage-schedule").await;
    let tickers = rig.start_reconciled(None).await;
    limit_the_account(&rig.world);
    rig.make_due().await;
    rig.ticks_of_the_runner(3).await;
    assert_eq!(rig.schedules.starts.load(Ordering::SeqCst), 0, "the real usage read over the real record holds the slot");
    clear_the_limit(&rig.world);
    signalled("the released start", &rig.schedules.started).await;
    rig.stop(tickers).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_due_wake_resumes_its_session_and_is_delivered_through_the_wiring() {
    let rig = Rig::new("wake").await;
    rig.due_wake("w1", "s1").await;
    let tickers = rig.start(false, None);
    signalled("the wake's note", &rig.wakes.nudged).await;
    assert_eq!(*rig.wakes.resumed.lock().unwrap(), ["s1"]);
    assert_eq!(rig.wake_row("w1").await, None, "a fired wake is one-shot");
    rig.stop(tickers).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_usage_limit_holds_a_due_wake_and_clearing_it_releases_it() {
    let rig = Rig::new("usage-wake").await;
    limit_the_account(&rig.world);
    rig.due_wake("w1", "s1").await;
    let tickers = rig.start(false, None);
    until("the ticker to claim and defer the wake three times", || rig.wakes.presences.load(Ordering::SeqCst) >= 3).await;
    assert!(rig.wakes.resumed.lock().unwrap().is_empty() && rig.wakes.nudges.lock().unwrap().is_empty(), "nothing resumed into the cap");
    assert!(rig.wake_row("w1").await.is_some(), "the held wake is put back, not lost");
    clear_the_limit(&rig.world);
    signalled("the released wake's note", &rig.wakes.nudged).await;
    assert_eq!(*rig.wakes.resumed.lock().unwrap(), ["s1"]);
    rig.stop(tickers).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_wake_ticker_waits_for_the_recovery_to_end() {
    let rig = Rig::new("after-recovery").await;
    let recovered = CancellationToken::new();
    let tickers = rig.start_reconciled(Some(recovered.clone())).await;
    rig.orchestration.context(&tickers).pause.pause(GLOBAL_SCOPE);
    rig.due_wake("w1", "s1").await;
    rig.make_due().await;
    rig.ticks_of_the_runner(3).await;
    assert_eq!(
        rig.wakes.presences.load(Ordering::SeqCst),
        0,
        "the runner ticked three times and the wake ticker did not touch the due wake"
    );
    recovered.cancel();
    signalled("the wake's note once the recovery ended", &rig.wakes.nudged).await;
    rig.stop(tickers).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_wake_ticker_ends_after_the_schedule_runner() {
    let rig = Rig::new("order").await;
    let hold = Arc::new(Notify::new());
    *rig.schedules.hold.lock().unwrap() = Some(Arc::clone(&hold));
    let tickers = rig.start_reconciled(None).await;
    rig.make_due().await;
    signalled("the held start", &rig.schedules.started).await;
    let bounds = Bounds { scheduler: Duration::from_millis(20), wake: WAIT };
    let begun = tickers.scheduler_stopping();
    let stopping = tokio::spawn(async move { tickers.stop(bounds, std::future::pending()).await });
    // The runner's stop has begun, so a wake ticker stopped before it has already ended: only one still running delivers this wake.
    tokio::time::timeout(WAIT, begun.cancelled()).await.expect("the runner's stop began");
    rig.due_wake("w1", "s1").await;
    signalled("a wake delivered while the runner's stop is still waiting", &rig.wakes.nudged).await;
    hold.notify_one();
    let stopped = stopping.await.unwrap();
    assert!(matches!(stopped.scheduler, Some(StopEnd::Aborted | StopEnd::Joined)), "the runner's stop ended: {:?}", stopped.scheduler);
    assert_eq!(stopped.wake, WakeEnd::Joined);
}

fn schedule(id: &str, cron: &str) -> ScheduleRow {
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
