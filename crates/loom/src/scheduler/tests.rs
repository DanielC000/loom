//! The runner over a real store, a scripted host, a scripted next-fire and manual ticks: what each outcome does to the schedule row and the audit trail.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};

use serde_json::json;
use tokio::sync::Notify;

use super::testing::{events, insert, now_ms, row, schedule, sql, world, Home, FUTURE, NOW, PAST};
use super::*;

const NEXT: &str = "2026-12-02T12:01:00.000Z";
const BAD: &str = "Invalid characters, got value: bad";

#[derive(Default)]
struct HostState {
    starts: Mutex<Vec<(SpawnKind, SpawnRequest)>>,
    note: Mutex<Option<Result<String, String>>>,
    note_reads: AtomicUsize,
    failing: Mutex<HashMap<String, String>>,
    claim_during_read: Mutex<Option<(Store, String)>>,
    started: Notify,
    /// Runs once, when the first start has been recorded.
    after_first_start: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

#[derive(Clone, Default)]
struct Host(Arc<HostState>);

impl Host {
    fn starts(&self) -> Vec<(SpawnKind, SpawnRequest)> {
        self.0.starts.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn fail(&self, agent_id: &str, error: &str) {
        self.0.failing.lock().unwrap_or_else(PoisonError::into_inner).insert(agent_id.to_owned(), error.to_owned());
    }

    fn note_reads(&self) -> usize {
        self.0.note_reads.load(Ordering::SeqCst)
    }
}

impl ScheduleHost for Host {
    async fn read_deploy_note(&self) -> Result<String, String> {
        self.0.note_reads.fetch_add(1, Ordering::SeqCst);
        let claim = self.0.claim_during_read.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some((store, id)) = claim {
            store.schedule_claim_fire(id, PAST.to_owned(), NOW.to_owned(), FUTURE.to_owned()).await.unwrap();
        }
        let scripted = self.0.note.lock().unwrap_or_else(PoisonError::into_inner).clone();
        scripted.unwrap_or_else(|| Ok("NOTE".to_owned()))
    }

    async fn start(&self, kind: SpawnKind, request: SpawnRequest) -> Result<String, String> {
        let failure = self.0.failing.lock().unwrap_or_else(PoisonError::into_inner).get(&request.agent_id).cloned();
        self.0.starts.lock().unwrap_or_else(PoisonError::into_inner).push((kind, request));
        self.0.started.notify_one();
        let after = self.0.after_first_start.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(after) = after {
            after();
        }
        failure.map_or_else(|| Ok("m1".to_owned()), Err)
    }
}

const PARK: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Cron {
    froms: Mutex<Vec<i64>>,
    /// Parks the first computation until the test releases it, and tells the test it is inside.
    parked: Mutex<Option<(Arc<Notify>, mpsc::Receiver<()>)>>,
    released: AtomicBool,
}

impl NextFire for Cron {
    fn next_fire_at(&self, cron: &str, from_ms: i64) -> Result<String, String> {
        self.froms.lock().unwrap_or_else(PoisonError::into_inner).push(from_ms);
        let parked = self.parked.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some((entered, release)) = parked {
            entered.notify_one();
            self.released.store(release.recv_timeout(PARK).is_ok(), Ordering::SeqCst);
        }
        match cron {
            "bad" => Err(BAD.to_owned()),
            _ => Ok(NEXT.to_owned()),
        }
    }
}

#[derive(Default)]
struct Gates {
    paused: AtomicBool,
    limited: AtomicBool,
    /// Blocks the first usage read until the test releases it, and tells the test the pass is inside it.
    hold: Mutex<Option<(Arc<Notify>, mpsc::Receiver<()>)>>,
    released: AtomicBool,
    reads: AtomicUsize,
    /// SQL run once inside the second usage read of a tick, which is the one right before the first claim.
    before_first_claim: Mutex<Option<(Store, String)>>,
    /// Cancelled inside the same read: a stop that begins while the usage is being read.
    stop_during_that_read: Mutex<Option<CancellationToken>>,
}

impl PauseControl for Gates {
    fn is_paused(&self, _manager_id: &str) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    fn is_globally_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }
}

impl UsageGate for Gates {
    fn is_limited(&self) -> bool {
        let held = self.hold.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some((entered, release)) = held {
            entered.notify_one();
            self.released.store(release.recv_timeout(PARK).is_ok(), Ordering::SeqCst);
        }
        if self.reads.fetch_add(1, Ordering::SeqCst) == 1 {
            let interference = self.before_first_claim.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some((store, text)) = interference {
                tokio::runtime::Handle::current().block_on(store.call(move |conn| Ok(conn.execute_batch(&text)?))).unwrap();
            }
            if let Some(cancel) = self.stop_during_that_read.lock().unwrap_or_else(PoisonError::into_inner).take() {
                cancel.cancel();
            }
        }
        self.limited.load(Ordering::SeqCst)
    }
}

struct Rig {
    store: Store,
    host: Host,
    cron: Arc<Cron>,
    gates: Arc<Gates>,
    scheduler: Scheduler<Host>,
    _home: Home,
}

impl Rig {
    fn scheduler_with(&self, caps: Caps) -> Scheduler<Host> {
        Scheduler::new(
            self.store.clone(),
            self.host.clone(),
            self.cron.clone(),
            self.gates.clone(),
            self.gates.clone(),
            caps,
            CancellationToken::new(),
        )
    }
}

async fn rig(tag: &str) -> Rig {
    let (store, home) = world(tag).await;
    let (host, cron, gates) = (Host::default(), Arc::new(Cron::default()), Arc::new(Gates::default()));
    let scheduler =
        Scheduler::new(store.clone(), host.clone(), cron.clone(), gates.clone(), gates.clone(), Caps::default(), CancellationToken::new());
    Rig { store, host, cron, gates, scheduler, _home: home }
}

fn report(fired: &[&str], deferred: &[&str], failed: &[&str], disabled: &[&str]) -> TickReport {
    let ids = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
    TickReport { fired: ids(fired), deferred: ids(deferred), failed: ids(failed), disabled: ids(disabled) }
}

async fn live_session(store: &Store, id: &str, role: &str, scheduled: u8) {
    sql(
        store,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, scheduled_spawn, created_at, last_activity)
             VALUES ('{id}', 'p', 'a', '/w', 'live', 'unknown', '{role}', {scheduled}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
        ),
    )
    .await;
}

#[tokio::test]
async fn a_due_schedule_starts_its_session_claims_its_slot_and_files_one_fired_event() {
    let r = rig("fire").await;
    insert(&r.store, ScheduleRow { prompt: Some("go".to_owned()), ..schedule("s1", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { next_fire_at: FUTURE.to_owned(), ..schedule("later", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { enabled: false, ..schedule("off", "* * * * *") }).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&["s1"], &[], &[], &[]));
    let request = SpawnRequest {
        agent_id: "a".to_owned(),
        schedule_id: "s1".to_owned(),
        prompt: Some("go".to_owned()),
        deploy_note: Some("NOTE".to_owned()),
    };
    assert_eq!(r.host.starts(), [(SpawnKind::Manager, request)], "only the due, enabled schedule starts, and it names itself");
    let stored = row(&r.store, "s1").await;
    assert_eq!((stored.last_fired_at.as_deref(), stored.next_fire_at.as_str()), (Some(NOW), NEXT));
    assert_eq!((row(&r.store, "later").await.next_fire_at, row(&r.store, "off").await.next_fire_at), (FUTURE.to_owned(), PAST.to_owned()));
    let fired = events(&r.store, "schedule_fired").await;
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].manager_session_id, "m1");
    assert_eq!(fired[0].detail, Some(json!({ "scheduleId": "s1", "cron": "* * * * *", "kind": "manager" })));
    assert_eq!(*r.cron.froms.lock().unwrap(), [now_ms()], "the next slot is computed from the tick's own instant");
}

#[tokio::test]
async fn a_slot_due_exactly_now_fires_and_a_tick_with_nothing_due_reads_nothing() {
    let r = rig("boundary").await;
    insert(&r.store, ScheduleRow { next_fire_at: FUTURE.to_owned(), ..schedule("later", "* * * * *") }).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
    assert_eq!((r.host.note_reads(), r.host.starts().len()), (0, 0), "no due schedule, no staleness read");
    insert(&r.store, ScheduleRow { next_fire_at: NOW.to_owned(), ..schedule("now", "* * * * *") }).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap().fired, ["now"]);
}

#[tokio::test]
async fn a_start_that_fails_has_already_consumed_its_slot_and_is_recorded_never_retried() {
    let r = rig("claim-first").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    r.host.fail("a", "spawn refused");
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&[], &[], &["s1"], &[]));
    let stored = row(&r.store, "s1").await;
    assert_eq!(
        (stored.next_fire_at.as_str(), stored.last_fired_at.as_deref(), stored.enabled),
        (NEXT, Some(NOW), true),
        "claimed, and not disabled"
    );
    assert!(events(&r.store, "schedule_fired").await.is_empty());
    let failed = events(&r.store, "schedule_fire_failed").await;
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].manager_session_id, "");
    assert_eq!(failed[0].detail, Some(json!({ "scheduleId": "s1", "cron": "* * * * *", "kind": "manager", "error": "spawn refused" })));
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
    assert_eq!(r.host.starts().len(), 1, "the consumed slot is not started a second time");
}

#[tokio::test]
async fn a_next_fire_that_throws_fails_that_schedule_only_and_claims_nothing() {
    let r = rig("next-throws").await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T10:00:00.000Z".to_owned(), ..schedule("broken", "bad") }).await;
    insert(&r.store, schedule("good", "* * * * *")).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&["good"], &[], &["broken"], &[]));
    let broken = row(&r.store, "broken").await;
    assert_eq!((broken.next_fire_at.as_str(), broken.last_fired_at), ("2026-12-02T10:00:00.000Z", None));
    let failed = events(&r.store, "schedule_fire_failed").await;
    assert_eq!(failed[0].detail, Some(json!({ "scheduleId": "broken", "cron": "bad", "kind": "manager", "error": BAD })));
    assert_eq!(r.host.starts().len(), 1, "the broken schedule started nothing");
    assert_eq!(broken_reason(&r.store).await.as_deref(), Some(format!("next fire could not be computed: {BAD}").as_str()));
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&[], &[], &["broken"], &[]), "it is still due and still failing");
    assert_eq!(events(&r.store, "schedule_fire_failed").await.len(), 1, "the failure is recorded on a transition only, not once per tick");
}

async fn broken_reason(store: &Store) -> Option<String> {
    row(store, "broken").await.last_deferred_reason
}

#[tokio::test]
async fn the_next_fire_is_computed_off_the_runtime_thread() {
    let r = rig("next-off-runtime").await;
    insert(&r.store, schedule("s1", "slow")).await;
    let (entered, release) = (Arc::new(Notify::new()), mpsc::channel());
    *r.cron.parked.lock().unwrap() = Some((entered.clone(), release.1));
    let scheduler = Arc::new(r.scheduler_with(Caps::default()));
    let pass = tokio::spawn({
        let scheduler = scheduler.clone();
        async move { scheduler.tick(now_ms()).await.unwrap() }
    });
    entered.notified().await;
    let _ = release.0.send(());
    pass.await.unwrap();
    assert!(r.cron.released.load(Ordering::SeqCst), "the runtime stayed free while the matcher ran, so the test task could release it");
}

#[tokio::test]
async fn the_usage_read_is_made_off_the_runtime_thread() {
    let r = rig("usage-off-runtime").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    let (entered, release) = (Arc::new(Notify::new()), mpsc::channel());
    *r.gates.hold.lock().unwrap() = Some((entered.clone(), release.1));
    let scheduler = Arc::new(r.scheduler_with(Caps::default()));
    let pass = tokio::spawn({
        let scheduler = scheduler.clone();
        async move { scheduler.tick(now_ms()).await.unwrap() }
    });
    entered.notified().await;
    let _ = release.0.send(());
    pass.await.unwrap();
    assert!(r.gates.released.load(Ordering::SeqCst), "the runtime stayed free while the usage read ran, so the test task could release it");
}

#[tokio::test]
async fn a_pause_or_a_usage_limit_holds_every_slot_untouched_until_it_clears() {
    for pause in [true, false] {
        let r = rig("gates").await;
        insert(&r.store, schedule("s1", "* * * * *")).await;
        let flag = if pause { &r.gates.paused } else { &r.gates.limited };
        flag.store(true, Ordering::SeqCst);
        assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
        assert_eq!((row(&r.store, "s1").await.next_fire_at, r.host.starts().len()), (PAST.to_owned(), 0), "pause={pause}");
        assert!(events(&r.store, "schedule_fire_deferred").await.is_empty(), "a held slot is not a recorded deferral");
        flag.store(false, Ordering::SeqCst);
        assert_eq!(r.scheduler.tick(now_ms()).await.unwrap().fired, ["s1"]);
    }
}

#[tokio::test]
async fn the_manager_cap_defers_a_manager_and_records_the_deferral_on_a_transition_only() {
    let r = rig("cap").await;
    live_session(&r.store, "live1", "manager", 1).await;
    live_session(&r.store, "standing", "manager", 0).await;
    let capped = r.scheduler_with(Caps { managers: 1.0, auditors: 2.0 });
    insert(&r.store, schedule("s1", "* * * * *")).await;
    assert_eq!(capped.tick(now_ms()).await.unwrap(), report(&[], &["s1"], &[], &[]));
    let stored = row(&r.store, "s1").await;
    assert_eq!(
        (stored.next_fire_at.as_str(), stored.last_deferred_at.as_deref(), stored.last_deferred_reason.as_deref()),
        (PAST, Some(NOW), Some("manager cap (1) reached")),
        "the slot is kept so the schedule is due again, and the standing manager never counted"
    );
    let deferred = events(&r.store, "schedule_fire_deferred").await;
    assert_eq!(deferred.len(), 1);
    assert_eq!(deferred[0].manager_session_id, "");
    assert_eq!(
        deferred[0].detail,
        Some(json!({ "scheduleId": "s1", "cron": "* * * * *", "kind": "manager", "reason": "manager cap (1) reached" }))
    );
    capped.tick(now_ms() + 60_000).await.unwrap();
    assert_eq!(events(&r.store, "schedule_fire_deferred").await.len(), 1, "the same reason on the next tick writes nothing");
    assert_eq!(row(&r.store, "s1").await.last_deferred_at.as_deref(), Some(NOW), "and does not restamp the episode");
    live_session(&r.store, "live2", "manager", 1).await;
    r.scheduler_with(Caps { managers: 2.0, auditors: 2.0 }).tick(now_ms() + 120_000).await.unwrap();
    let again = events(&r.store, "schedule_fire_deferred").await;
    assert_eq!(again.len(), 2, "a changed reason is a new transition");
    assert_eq!(again[1].detail.as_ref().and_then(|d| d["reason"].as_str()), Some("manager cap (2) reached"));
    assert!(r.host.starts().is_empty());
}

#[tokio::test]
async fn a_capped_manager_never_blocks_an_auditor_behind_it_and_the_auditor_budget_is_its_own() {
    let r = rig("budgets").await;
    live_session(&r.store, "live1", "manager", 1).await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("mgr", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { kind: "auditor".to_owned(), ..schedule("aud", "* * * * *") }).await;
    let tight = r.scheduler_with(Caps { managers: 1.0, auditors: 2.0 });
    assert_eq!(
        tight.tick(now_ms()).await.unwrap(),
        report(&["aud"], &["mgr"], &[], &[]),
        "the manager is deferred and the auditor behind it still fires"
    );
    assert_eq!(r.host.starts()[0].0, SpawnKind::Auditor);
    live_session(&r.store, "a1", "auditor", 0).await;
    live_session(&r.store, "a2", "workspace-auditor", 0).await;
    insert(&r.store, ScheduleRow { kind: "workspace-auditor".to_owned(), next_fire_at: PAST.to_owned(), ..schedule("wsa", "* * * * *") })
        .await;
    let loose = r.scheduler_with(Caps { managers: 5.0, auditors: 2.0 });
    let second = loose.tick(now_ms() + 1000).await.unwrap();
    assert_eq!(
        second,
        report(&["mgr"], &["wsa"], &[], &[]),
        "two live auditors of either kind fill a budget of 2, and the manager fires under its own larger cap"
    );
    assert_eq!(row(&r.store, "wsa").await.last_deferred_reason.as_deref(), Some("auditor budget (2) reached"));
}

#[tokio::test]
async fn each_start_counts_against_the_budget_within_the_tick() {
    let r = rig("in-tick").await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("first", "* * * * *") }).await;
    insert(&r.store, schedule("second", "* * * * *")).await;
    let one = r.scheduler_with(Caps { managers: 1.0, auditors: 1.0 });
    assert_eq!(one.tick(now_ms()).await.unwrap(), report(&["first"], &["second"], &[], &[]));
}

#[tokio::test]
async fn a_schedule_whose_agent_is_gone_is_disabled_silently_and_the_pass_goes_on() {
    let r = rig("agent-gone").await;
    sql(&r.store, "INSERT INTO agents (id, project_id, name) VALUES ('gone', 'p', 'gone');").await;
    insert(
        &r.store,
        ScheduleRow { agent_id: "gone".to_owned(), next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("orphan", "* * * * *") },
    )
    .await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    sql(&r.store, "PRAGMA foreign_keys = OFF; DELETE FROM agents WHERE id = 'gone';").await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&["s1"], &[], &[], &["orphan"]));
    let orphan = row(&r.store, "orphan").await;
    assert_eq!((orphan.enabled, orphan.next_fire_at.as_str()), (false, "2026-12-02T09:00:00.000Z"));
    assert_eq!(events(&r.store, "schedule_fire_deferred").await.len() + events(&r.store, "schedule_fire_failed").await.len(), 0);
}

#[tokio::test]
async fn a_manager_schedule_on_a_board_gated_by_the_owner_is_deferred_and_an_auditor_is_not() {
    let r = rig("owner-gate").await;
    sql(
        &r.store,
        "INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('q', 'm1', 'p', 'ask', 'pending', '2026-01-01T00:00:00.000Z');",
    )
    .await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("mgr", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { kind: "auditor".to_owned(), ..schedule("aud", "* * * * *") }).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&["aud"], &["mgr"], &[], &[]));
    assert_eq!(
        row(&r.store, "mgr").await.last_deferred_reason.as_deref(),
        Some("board fully gated on a pending owner request (project p)")
    );
    assert_eq!(events(&r.store, "schedule_fire_deferred").await.len(), 1);
    sql(&r.store, "UPDATE questions SET state = 'answered' WHERE id = 'q';").await;
    assert_eq!(r.scheduler.tick(now_ms() + 1000).await.unwrap().fired, ["mgr"], "the owner's answer lifts the hold on the next tick");
    assert_eq!(
        (row(&r.store, "mgr").await.last_deferred_at, row(&r.store, "mgr").await.last_deferred_reason),
        (None, None),
        "a fire ends the episode"
    );
}

#[tokio::test]
async fn the_staleness_is_read_once_per_tick_for_managers_only_and_a_failing_read_never_fails_a_fire() {
    let r = rig("staleness").await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("m1s", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:30:00.000Z".to_owned(), ..schedule("m2s", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { kind: "auditor".to_owned(), ..schedule("aud", "* * * * *") }).await;
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap().fired.len(), 3);
    assert_eq!(r.host.note_reads(), 1, "one read for the whole tick");
    let notes: Vec<_> = r.host.starts().into_iter().map(|(kind, request)| (kind, request.deploy_note)).collect();
    assert_eq!(
        notes,
        [(SpawnKind::Manager, Some("NOTE".to_owned())), (SpawnKind::Manager, Some("NOTE".to_owned())), (SpawnKind::Auditor, None)],
        "an auditor never carries a notice"
    );
    let degraded = rig("staleness-fails").await;
    *degraded.host.0.note.lock().unwrap() = Some(Err("git hung".to_owned()));
    insert(&degraded.store, schedule("s1", "* * * * *")).await;
    assert_eq!(degraded.scheduler.tick(now_ms()).await.unwrap().fired, ["s1"], "the fire is not failed by a failing read");
    assert_eq!(degraded.host.starts()[0].1.deploy_note.as_deref(), Some(DEPLOY_STALENESS_NOT_MEASURED_NOTICE));
    let auditors = rig("staleness-auditors").await;
    insert(&auditors.store, ScheduleRow { kind: "workspace-auditor".to_owned(), ..schedule("aud", "* * * * *") }).await;
    auditors.scheduler.tick(now_ms()).await.unwrap();
    assert_eq!(auditors.host.note_reads(), 0, "a tick with only auditors due reads nothing");
}

#[tokio::test]
async fn a_schedule_another_pass_claimed_during_the_staleness_read_is_not_started_again() {
    let r = rig("reread").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    *r.host.0.claim_during_read.lock().unwrap() = Some((r.store.clone(), "s1".to_owned()));
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
    assert!(r.host.starts().is_empty(), "the claim of a slot another pass took during the staleness read is lost");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_overlapping_ticks_start_a_due_schedule_once() {
    let r = rig("overlap").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    let (entered, release) = (Arc::new(Notify::new()), mpsc::channel());
    *r.gates.hold.lock().unwrap() = Some((entered.clone(), release.1));
    let scheduler = Arc::new(r.scheduler_with(Caps::default()));
    let first = tokio::spawn({
        let scheduler = scheduler.clone();
        async move { scheduler.tick(now_ms()).await.unwrap() }
    });
    entered.notified().await;
    let second = scheduler.tick(now_ms()).await.unwrap();
    release.0.send(()).unwrap();
    let first = first.await.unwrap();
    assert_eq!((second, first), (TickReport::default(), report(&["s1"], &[], &[], &[])), "the late pass is a no-op, not a second claim");
    assert_eq!(r.host.starts().len(), 1);
    assert_eq!(events(&r.store, "schedule_fired").await.len(), 1);
}

#[tokio::test]
async fn the_boot_reconcile_skips_a_missed_slot_and_records_it_for_an_enabled_schedule_only() {
    let r = rig("reconcile").await;
    insert(&r.store, ScheduleRow { prompt: Some("p".to_owned()), ..schedule("missed", "* * * * *") }).await;
    insert(
        &r.store,
        ScheduleRow {
            enabled: false,
            last_deferred_at: Some("x".to_owned()),
            last_deferred_reason: Some("old".to_owned()),
            ..schedule("off", "* * * * *")
        },
    )
    .await;
    insert(&r.store, ScheduleRow { next_fire_at: FUTURE.to_owned(), ..schedule("future", "* * * * *") }).await;
    insert(&r.store, ScheduleRow { next_fire_at: "not a date".to_owned(), ..schedule("garbled", "* * * * *") }).await;
    insert(&r.store, schedule("broken", "bad")).await;
    insert(&r.store, ScheduleRow { next_fire_at: NOW.to_owned(), ..schedule("exact", "* * * * *") }).await;
    r.scheduler.reconcile_missed(now_ms()).await.unwrap();
    assert_eq!(row(&r.store, "exact").await.next_fire_at, NEXT, "a slot due at this very instant is already missed");
    let missed = row(&r.store, "missed").await;
    assert_eq!(
        (
            missed.next_fire_at.as_str(),
            missed.last_deferred_at.as_deref(),
            missed.last_deferred_reason.as_deref(),
            missed.last_fired_at.as_deref()
        ),
        (NEXT, Some(NOW), Some("missed — daemon down (was due 2026-12-02T11:00:00.000Z)"), None),
        "moved forward, never caught up"
    );
    let off = row(&r.store, "off").await;
    assert_eq!(
        (off.next_fire_at.as_str(), off.last_deferred_at, off.last_deferred_reason),
        (NEXT, None, None),
        "a disabled schedule's stale badge is cleared"
    );
    assert_eq!(
        (row(&r.store, "future").await.next_fire_at, row(&r.store, "garbled").await.next_fire_at),
        (FUTURE.to_owned(), "not a date".to_owned())
    );
    assert_eq!(row(&r.store, "broken").await.next_fire_at, PAST, "a next-fire that throws leaves that row as it was");
    let missed_events = events(&r.store, "schedule_fire_missed").await;
    let ids: Vec<_> = missed_events.iter().filter_map(|e| e.detail.as_ref().and_then(|d| d["scheduleId"].as_str())).collect();
    assert_eq!(ids.len(), 2, "one event per enabled missed schedule: the disabled and the broken one record none, {ids:?}");
    let first = missed_events.iter().find(|e| e.detail.as_ref().is_some_and(|d| d["scheduleId"] == "missed")).expect("the missed event");
    assert_eq!(first.manager_session_id, "");
    assert_eq!(
        first.detail,
        Some(json!({ "scheduleId": "missed", "cron": "* * * * *", "kind": "manager", "dueAt": PAST, "reason": "daemon down" }))
    );
    assert!(r.host.starts().is_empty(), "a reconcile starts nothing");
}

#[tokio::test]
async fn a_reconcile_that_runs_again_finds_nothing_left_to_miss() {
    let r = rig("reconcile-twice").await;
    insert(&r.store, schedule("missed", "* * * * *")).await;
    r.scheduler.reconcile_missed(now_ms()).await.unwrap();
    r.scheduler.reconcile_missed(now_ms()).await.unwrap();
    assert_eq!(events(&r.store, "schedule_fire_missed").await.len(), 1);
}

#[tokio::test]
async fn the_runner_reconciles_first_then_ticks_until_it_is_cancelled() {
    let r = rig("run").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    let cancel = CancellationToken::new();
    let scheduler = Arc::new(Scheduler::new(
        r.store.clone(),
        r.host.clone(),
        r.cron.clone(),
        r.gates.clone(),
        r.gates.clone(),
        Caps::default(),
        cancel.clone(),
    ));
    let runner = tokio::spawn(scheduler.run(Duration::from_millis(5)));
    tokio::time::timeout(Duration::from_secs(60), r.host.0.started.notified()).await.expect("a tick started the schedule");
    cancel.cancel();
    runner.await.unwrap();
    let kinds: Vec<String> = r.store.events_since(0, 1000).await.unwrap().into_iter().map(|row| row.event.kind).collect();
    assert_eq!(kinds.first().map(String::as_str), Some("schedule_fire_missed"), "the boot reconcile runs before any tick: {kinds:?}");
    assert!(kinds.iter().any(|kind| kind == "schedule_fired"), "{kinds:?}");
}

async fn two_due_managers(r: &Rig) {
    insert(&r.store, ScheduleRow { next_fire_at: "2026-12-02T09:00:00.000Z".to_owned(), ..schedule("first", "* * * * *") }).await;
    insert(&r.store, schedule("second", "* * * * *")).await;
}

#[tokio::test]
async fn a_standing_manager_never_counts_against_the_manager_cap() {
    let r = rig("cap-standing").await;
    live_session(&r.store, "live1", "manager", 1).await;
    live_session(&r.store, "standing", "manager", 0).await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    let capped = r.scheduler_with(Caps { managers: 2.0, auditors: 2.0 });
    assert_eq!(
        capped.tick(now_ms()).await.unwrap(),
        report(&["s1"], &[], &[], &[]),
        "one scheduled manager under a cap of two leaves room"
    );
}

#[tokio::test]
async fn a_stop_during_a_pass_starts_no_further_schedule() {
    let r = rig("stop-mid-pass").await;
    two_due_managers(&r).await;
    let cancel = CancellationToken::new();
    let scheduler =
        Scheduler::new(r.store.clone(), r.host.clone(), r.cron.clone(), r.gates.clone(), r.gates.clone(), Caps::default(), cancel.clone());
    *r.host.0.after_first_start.lock().unwrap() = Some(Box::new(move || cancel.cancel()));
    assert_eq!(scheduler.tick(now_ms()).await.unwrap(), report(&["first"], &[], &[], &[]));
    assert_eq!(r.host.starts().len(), 1, "the stop is checked before each claim");
    assert_eq!(row(&r.store, "second").await.next_fire_at, PAST, "the schedule the stop skipped keeps its slot");
}

#[tokio::test]
async fn a_stop_that_begins_during_the_usage_read_before_a_claim_claims_nothing() {
    let r = rig("stop-during-the-read").await;
    insert(&r.store, schedule("s1", "* * * * *")).await;
    let cancel = CancellationToken::new();
    let scheduler =
        Scheduler::new(r.store.clone(), r.host.clone(), r.cron.clone(), r.gates.clone(), r.gates.clone(), Caps::default(), cancel.clone());
    *r.gates.stop_during_that_read.lock().unwrap() = Some(cancel);
    assert_eq!(scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
    assert!(r.host.starts().is_empty(), "the stop is checked after the read, right before the claim");
    assert_eq!(row(&r.store, "s1").await.next_fire_at, PAST, "no claim was made");
}

#[tokio::test]
async fn a_pause_that_begins_during_a_pass_holds_the_schedules_behind_it() {
    let r = rig("pause-mid-pass").await;
    two_due_managers(&r).await;
    let gates = r.gates.clone();
    *r.host.0.after_first_start.lock().unwrap() = Some(Box::new(move || gates.paused.store(true, Ordering::SeqCst)));
    assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), report(&["first"], &[], &[], &[]));
    assert_eq!(row(&r.store, "second").await.next_fire_at, PAST, "the held schedule keeps its slot");
}

#[tokio::test]
async fn a_schedule_disabled_deleted_or_moved_between_the_read_and_the_claim_is_not_started() {
    let moved = format!("UPDATE schedules SET next_fire_at = '{FUTURE}' WHERE id = 's1';");
    for change in ["UPDATE schedules SET enabled = 0 WHERE id = 's1';", "DELETE FROM schedules WHERE id = 's1';", moved.as_str()] {
        let r = rig("claim-lost").await;
        insert(&r.store, schedule("s1", "* * * * *")).await;
        *r.gates.before_first_claim.lock().unwrap() = Some((r.store.clone(), change.to_owned()));
        assert_eq!(r.scheduler.tick(now_ms()).await.unwrap(), TickReport::default(), "{change}");
        assert!(r.host.starts().is_empty(), "{change}");
        assert!(events(&r.store, "schedule_fired").await.is_empty(), "{change}");
    }
}

#[tokio::test]
async fn a_failed_boot_reconcile_never_arms_the_runner() {
    let r = rig("reconcile-fails").await;
    sql(&r.store, "DROP TABLE schedules;").await;
    let scheduler = Arc::new(r.scheduler_with(Caps::default()));
    let runner = tokio::spawn(scheduler.run(Duration::from_millis(5)));
    tokio::time::timeout(Duration::from_secs(10), runner).await.expect("the runner ended by itself").unwrap();
}

#[tokio::test]
async fn a_started_session_counts_against_the_cap_even_when_its_fired_event_cannot_be_written() {
    let r = rig("event-fails").await;
    sql(
        &r.store,
        "CREATE TRIGGER refuse_fired BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'schedule_fired' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    )
    .await;
    two_due_managers(&r).await;
    let capped = r.scheduler_with(Caps { managers: 1.0, auditors: 2.0 });
    assert_eq!(capped.tick(now_ms()).await.unwrap(), report(&["first"], &["second"], &[], &[]));
    assert_eq!(r.host.starts().len(), 1);
}
