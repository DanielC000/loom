//! The watcher and the bail over a real store, a real usage record and a scripted host: what each state of an episode does to its row, the record and the
//! audit trail.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use loom_contract::config::EnvLayer;
use loom_contract::event::OrchestrationEvent;
use loom_contract::iso_date::iso_from_millis;
use loom_engine::ClaudeUsageFile;
use loom_store::Store;
use serde_json::json;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::*;

mod cap;
mod clear;
mod deadline;
mod home_check;
mod late;

static HOMES: AtomicUsize = AtomicUsize::new(0);

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

/// 2026-12-02T12:00:00Z.
const NOW_ISO: &str = "2026-12-02T12:00:00.000Z";
const NOW_MS: f64 = 1_796_212_800_000.0;
const PAST: &str = "2026-12-02T11:00:00.000Z";
const FUTURE: &str = "2026-12-02T13:00:00.000Z";
const LONG_PAST: &str = "2026-12-02T08:00:00.000Z";
const HOUR_MS: i64 = 3_600_000;
/// For the tests that run the ticker, which reads the real clock: a time that never comes.
const FAR: &str = "2999-01-01T00:00:00.000Z";

async fn world(tag: &str) -> (Store, Home) {
    let dir = std::env::temp_dir().join(format!("lrl-{tag}-{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::SeqCst)));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir).unwrap();
    let home = Home(dir);
    let store = Store::boot(&home.0).await.unwrap();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, created_at, last_activity)
                 VALUES ('boss', 'p', 'a', '/w', 'live', 'resumable', 'manager', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
            )?)
        })
        .await
        .unwrap();
    (store, home)
}

fn quoted(value: Option<&str>) -> String {
    value.map_or_else(|| "NULL".to_owned(), |text| format!("'{text}'"))
}

struct Seed<'a> {
    id: &'a str,
    role: &'a str,
    state: &'a str,
    until: Option<&'a str>,
    deadline: Option<&'a str>,
}

impl<'a> Seed<'a> {
    fn live(id: &'a str, until: Option<&'a str>, deadline: Option<&'a str>) -> Self {
        Self { id, role: "worker", state: "live", until, deadline }
    }

    /// The row never carries `busy`: nothing in production writes the column, so a turn in flight is only ever the host's answer (`Scripted::busy`).
    async fn plant(self, store: &Store) {
        let sql = format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, parent_session_id,
                                   rate_limited_until, rate_limit_deadline, rate_limit_loop_recap_count, created_at, last_activity)
             VALUES ('{}', 'p', 'a', '/w', '{}', 'resumable', '{}', 'boss', {}, {}, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
            self.id,
            self.state,
            self.role,
            quoted(self.until),
            quoted(self.deadline),
        );
        store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await.unwrap();
    }
}

async fn events(store: &Store, kind: &str) -> Vec<OrchestrationEvent> {
    store.events_since(0, 1000).await.unwrap().into_iter().map(|row| row.event).filter(|event| event.kind == kind).collect()
}

async fn row(store: &Store, id: &str) -> loom_contract::session::Session {
    store.session_get(id.to_owned()).await.unwrap().unwrap()
}

/// A host whose answers a test scripts, that records what it was asked and what the store held while it was asked.
struct Scripted {
    store: Store,
    alive: Mutex<HashSet<String>>,
    /// The sessions whose turn is in flight, as the live session says.
    busy: Mutex<HashSet<String>>,
    /// The sessions a cap is holding, as the live session says.
    held: Mutex<HashSet<String>>,
    /// The sessions a lift finds nothing held on: the host answers false and records no resume.
    unheld: Mutex<HashSet<String>>,
    /// Sessions a cap catches from the pass's next `is_held` read on: the read that decides the step still sees them free, and the cap's own writes
    /// (park, deadline, cap instant, re-cap count) land during it. The flag is whether the cap's resume stamp postdates its cap instant.
    capped_after_check: Mutex<HashMap<String, bool>>,
    rt: tokio::runtime::Handle,
    resumed: Mutex<Vec<String>>,
    /// The session's `rate_limited_until` as the host saw it during each resume.
    until_during_resume: Mutex<Vec<Option<String>>>,
    /// Whether the usage record still existed during each resume.
    record_during_resume: Mutex<Vec<bool>>,
    record: PathBuf,
    nudges: Mutex<Vec<(String, String)>>,
    drains: Mutex<Vec<String>>,
    passes: AtomicUsize,
    pass_at: Mutex<Vec<Instant>>,
    passed: Notify,
    panic_once: AtomicBool,
    panicked: Notify,
    /// A resume that never returns, as a hung host would.
    hang_resume: AtomicBool,
    /// The next resume returns once `release` is notified, as a slow host would; later ones are not slow.
    slow_resume: AtomicBool,
    release: Notify,
    in_resume: Notify,
    /// Notified when the hung resume's future is dropped, which is what an abort does.
    hung_dropped: Notify,
}

struct NotifyOnDrop<'a>(&'a Notify);

impl Drop for NotifyOnDrop<'_> {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

impl Scripted {
    fn new(store: &Store, usage: &ClaudeUsageFile) -> Arc<Self> {
        Arc::new(Self {
            store: store.clone(),
            alive: Mutex::new(HashSet::new()),
            busy: Mutex::new(HashSet::new()),
            held: Mutex::new(HashSet::new()),
            unheld: Mutex::new(HashSet::new()),
            capped_after_check: Mutex::new(HashMap::new()),
            rt: tokio::runtime::Handle::current(),
            resumed: Mutex::new(Vec::new()),
            until_during_resume: Mutex::new(Vec::new()),
            record_during_resume: Mutex::new(Vec::new()),
            record: usage.path().to_path_buf(),
            nudges: Mutex::new(Vec::new()),
            drains: Mutex::new(Vec::new()),
            passes: AtomicUsize::new(0),
            pass_at: Mutex::new(Vec::new()),
            passed: Notify::new(),
            panic_once: AtomicBool::new(false),
            panicked: Notify::new(),
            hang_resume: AtomicBool::new(false),
            slow_resume: AtomicBool::new(false),
            release: Notify::new(),
            in_resume: Notify::new(),
            hung_dropped: Notify::new(),
        })
    }

    fn live(&self, ids: &[&str]) {
        self.alive.lock().unwrap().extend(ids.iter().map(|id| (*id).to_owned()));
    }

    fn busy(&self, ids: &[&str]) {
        self.busy.lock().unwrap().extend(ids.iter().map(|id| (*id).to_owned()));
    }

    fn not_held(&self, ids: &[&str]) {
        self.unheld.lock().unwrap().extend(ids.iter().map(|id| (*id).to_owned()));
    }

    fn cap_after_check(&self, id: &str, resume_stamped: bool) {
        self.capped_after_check.lock().unwrap().insert(id.to_owned(), resume_stamped);
    }

    /// The producer's writes of a fresh cap, as another thread's task while the step's own read is in flight.
    fn land_cap(&self, id: &str, resume_stamped: bool) {
        let (store, id) = (self.store.clone(), id.to_owned());
        let stamp = if resume_stamped { format!("'{FAR}'") } else { "NULL".to_owned() };
        let sql = format!(
            "UPDATE sessions SET rate_limit_loop_last_cap_at = '{NOW_ISO}', rate_limit_loop_recap_count = 2, rate_limit_loop_last_resumed_at = {stamp}, \
             rate_limited_until = '{FUTURE}', rate_limit_deadline = '{FAR}' WHERE id = '{id}';"
        );
        let rt = self.rt.clone();
        std::thread::scope(|scope| {
            scope.spawn(move || rt.block_on(store.call(move |conn| Ok(conn.execute_batch(&sql)?)))).join().unwrap().unwrap();
        });
        self.held.lock().unwrap().insert(id);
    }

    fn hold(&self, ids: &[&str]) {
        self.held.lock().unwrap().extend(ids.iter().map(|id| (*id).to_owned()));
    }
}

struct Handle(Arc<Scripted>);

impl RateLimitHost for Handle {
    fn is_alive(&self, session_id: &str) -> bool {
        if self.0.panic_once.swap(false, Ordering::SeqCst) {
            self.0.panicked.notify_one();
            panic!("the host fails for the test");
        }
        self.0.passes.fetch_add(1, Ordering::SeqCst);
        self.0.pass_at.lock().unwrap().push(Instant::now());
        self.0.passed.notify_one();
        self.0.alive.lock().unwrap_or_else(PoisonError::into_inner).contains(session_id)
    }

    fn is_busy(&self, session_id: &str) -> bool {
        self.0.busy.lock().unwrap_or_else(PoisonError::into_inner).contains(session_id)
    }

    fn is_held(&self, session_id: &str) -> bool {
        let landing = self.0.capped_after_check.lock().unwrap().remove(session_id);
        if let Some(resume_stamped) = landing {
            self.0.land_cap(session_id, resume_stamped);
            return false;
        }
        self.0.held.lock().unwrap_or_else(PoisonError::into_inner).contains(session_id)
    }

    async fn resume_after_rate_limit(&self, session_id: &str) -> bool {
        if self.0.hang_resume.load(Ordering::SeqCst) {
            let _dropped = NotifyOnDrop(&self.0.hung_dropped);
            self.0.in_resume.notify_one();
            std::future::pending::<()>().await;
        }
        if self.0.slow_resume.swap(false, Ordering::SeqCst) {
            self.0.in_resume.notify_one();
            self.0.release.notified().await;
        }
        if self.0.unheld.lock().unwrap_or_else(PoisonError::into_inner).contains(session_id) {
            return false;
        }
        let until = self.0.store.session_get(session_id.to_owned()).await.unwrap().unwrap().rate_limited_until;
        self.0.until_during_resume.lock().unwrap().push(until);
        self.0.record_during_resume.lock().unwrap().push(self.0.record.exists());
        self.0.resumed.lock().unwrap().push(session_id.to_owned());
        true
    }

    fn enqueue_stdin(&self, session_id: &str, text: &str) {
        self.0.nudges.lock().unwrap().push((session_id.to_owned(), text.to_owned()));
    }

    fn drain_cap_queue(&self, manager_session_id: &str) {
        self.0.drains.lock().unwrap().push(manager_session_id.to_owned());
    }
}

struct Fixture {
    store: Store,
    host: Arc<Scripted>,
    usage: Arc<ClaudeUsageFile>,
    home: Home,
    cancel: CancellationToken,
    caps: CapsInFlight,
}

impl Fixture {
    async fn new(tag: &str) -> Self {
        Self::with_usage(tag, |home| ClaudeUsageFile::new(home, 12)).await
    }

    async fn with_usage(tag: &str, usage: impl FnOnce(&std::path::Path) -> ClaudeUsageFile) -> Self {
        let (store, home) = world(tag).await;
        let usage = Arc::new(usage(&home.0));
        let host = Scripted::new(&store, &usage);
        Self { store, host, usage, home, cancel: CancellationToken::new(), caps: CapsInFlight::default() }
    }

    fn watcher(&self) -> RateLimitWatcher<Handle> {
        self.watcher_every(Duration::from_secs(60))
    }

    /// A watcher whose tick cadence is `interval`: what a late resume is measured against.
    fn watcher_every(&self, interval: Duration) -> RateLimitWatcher<Handle> {
        RateLimitWatcher::new(
            self.store.clone(),
            Handle(Arc::clone(&self.host)),
            Arc::clone(&self.usage),
            EnvLayer::default(),
            self.cancel.clone(),
            self.caps.clone(),
            interval,
        )
    }

    /// A record whose reset and whose hit's whole window are long past at `NOW_MS`: nothing in it holds the account beyond a resume.
    fn arm_latch(&self) {
        self.usage.record(NOW_MS as i64 - 8 * HOUR_MS, Some((NOW_MS - 7.0 * HOUR_MS as f64) / 1000.0)).unwrap();
        std::fs::write(self.home.0.join("tmp").join("claude-usage.json.tmp"), "{}").unwrap();
    }

    fn latch_armed(&self) -> bool {
        self.usage.path().exists()
    }
}

#[tokio::test]
async fn a_parked_session_whose_reset_has_passed_is_resumed_and_the_global_latch_dropped() {
    let fx = Fixture::new("resume").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport { resumed: vec!["w1".to_owned()], ..TickReport::default() });
    let after = row(&fx.store, "w1").await;
    assert_eq!(after.rate_limited_until, None, "the park is cleared");
    assert_eq!(after.rate_limit_deadline.as_deref(), Some(FUTURE), "the episode's deadline is kept");
    assert!(!fx.latch_armed(), "the global latch is dropped");
    assert!(!fx.home.0.join("tmp").join("claude-usage.json.tmp").exists(), "and its legacy temp file");
    assert_eq!(*fx.host.resumed.lock().unwrap(), ["w1"]);
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert!(state.last_resumed_at.is_some(), "the actual resume instant is stamped for the loop breaker");
    assert_eq!(state.recap_count, 3, "the re-cap count survives a resume: the episode continues");
    assert_eq!(events(&fx.store, "rate_limit_resumed").await.len(), 1);
    let cleared = events(&fx.store, "usage_latch_cleared").await;
    assert_eq!(cleared.len(), 1);
    assert_eq!(cleared[0].manager_session_id, "w1");
    assert_eq!(cleared[0].detail.as_ref().map(|detail| detail["actor"].clone()), Some(json!("watcher")));
    assert!(fx.host.drains.lock().unwrap().is_empty(), "a worker has no cap-queue to drain");
}

/// @decision 9a9e6249 — a park cleared over a session that was not held lifted nothing: no resume is stamped or filed, the record's own clear is still
/// said, and a manager's cap-queue is still drained.
#[tokio::test]
async fn a_park_cleared_over_a_session_that_is_not_held_records_no_resume_but_still_says_the_latch_cleared_and_drains_a_manager() {
    let fx = Fixture::new("not-held").await;
    Seed { role: "manager", ..Seed::live("m1", Some(PAST), Some(FUTURE)) }.plant(&fx.store).await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["m1", "w1"]);
    fx.host.not_held(&["m1", "w1"]);
    fx.arm_latch();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport::default(), "nothing was resumed");
    for id in ["m1", "w1"] {
        let after = row(&fx.store, id).await;
        assert_eq!(
            (after.rate_limited_until, after.rate_limit_deadline.as_deref()),
            (None, Some(FUTURE)),
            "{id}: the park is cleared, the deadline kept"
        );
        let state = fx.store.session_loop_breaker_state(id.to_owned()).await.unwrap().unwrap();
        assert_eq!(state.last_resumed_at, None, "{id}: no resume instant is stamped");
    }
    assert!(events(&fx.store, "rate_limit_resumed").await.is_empty());
    assert!(fx.host.resumed.lock().unwrap().is_empty());
    assert!(!fx.latch_armed(), "the record is dropped whatever the lift did");
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1, "and its audit event precedes the not-lifted return");
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"], "the manager's cap-queue is drained; a worker has none");
}

/// The park is gone and no resume was ever stamped, so the next tick would finish a resume forever if a not-held lift were not the end of the episode.
#[tokio::test]
async fn the_tick_after_a_not_lifted_clear_ends_the_episode_instead_of_finishing_a_resume_forever() {
    let fx = Fixture::new("not-held-next").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 1).await.unwrap();
    fx.host.live(&["w1"]);
    fx.host.not_held(&["w1"]);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default());
    let second = fx.watcher().tick(NOW_MS + 1_000.0).await.unwrap();
    assert_eq!(second, TickReport { recovered: vec!["w1".to_owned()], ..TickReport::default() });
    assert_eq!(row(&fx.store, "w1").await.rate_limit_deadline, None, "the episode is over");
    assert!(events(&fx.store, "rate_limit_resumed").await.is_empty(), "and nothing was ever said to be resumed");
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1);
    assert_eq!(fx.watcher().tick(NOW_MS + 2_000.0).await.unwrap(), TickReport::default(), "a third tick has no episode left");
}

#[tokio::test]
async fn the_park_is_cleared_and_the_latch_dropped_before_the_turn_is_resubmitted() {
    let fx = Fixture::new("order").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(*fx.host.until_during_resume.lock().unwrap(), [None], "the host saw the park already cleared");
    assert_eq!(*fx.host.record_during_resume.lock().unwrap(), [false], "and the record already gone");
}

#[tokio::test]
async fn a_resumed_manager_drains_its_own_cap_queue_and_a_worker_does_not() {
    let fx = Fixture::new("drain").await;
    Seed { role: "manager", ..Seed::live("m1", Some(PAST), Some(FUTURE)) }.plant(&fx.store).await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["m1", "w1"]);
    fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"]);
}

#[tokio::test]
async fn a_resume_still_happens_when_the_usage_record_is_held() {
    let fx = Fixture::new("stuck").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    std::fs::create_dir_all(fx.usage.path().join("inside")).unwrap();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report.resumed, ["w1"], "the clear is best-effort: a directory in the way does not stop the resume");
    assert!(fx.usage.path().is_dir(), "and the directory is left alone: a record that cannot be read is kept, never cleared");
    assert!(events(&fx.store, "usage_latch_cleared").await.is_empty(), "nothing was cleared, so nothing is said to be");
}

/// The resume tests below seed a record by hand-timed hits (the writer's own clock is its `now_ms`), park `w1` with the cap instant `cap_ms`, and tick at
/// `NOW_MS`. @decision c075805d — each mirrors one case of primary's usage-limit-resume-keeps-newer-record / usage-limit-hold-window-merge tests.
async fn resume_with(tag: &str, cap_ms: Option<i64>, seed: impl FnOnce(&ClaudeUsageFile)) -> Fixture {
    let fx = Fixture::new(tag).await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    if let Some(cap_ms) = cap_ms {
        fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(iso_from_millis(cap_ms)), 3).await.unwrap();
    }
    fx.host.live(&["w1"]);
    seed(fx.usage.as_ref());
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report.resumed, ["w1"], "the session is resumed whatever happens to the record");
    assert_eq!(events(&fx.store, "rate_limit_resumed").await.len(), 1);
    fx
}

#[tokio::test]
async fn a_failed_read_before_the_resume_leaves_the_park_in_place_so_the_next_tick_retries() {
    let fx = Fixture::new("read-fails").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE platform_config RENAME TO platform_config_away;")?)).await.unwrap();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport::default(), "the recency window cannot be read, so this session's step fails and is logged, not resumed");
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(PAST), "the park is NOT cleared: the held turn is not lost");
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "and nothing was re-submitted");
    fx.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE platform_config_away RENAME TO platform_config;")?)).await.unwrap();
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().resumed, ["w1"], "the next tick finds the park and resumes it");
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until, None);
}

#[tokio::test]
async fn another_sessions_later_reset_survives_this_sessions_resume_and_files_no_latch_cleared() {
    let now = NOW_MS as i64;
    let fx = resume_with("keep-reset", Some(now - 5 * HOUR_MS), |usage| {
        usage.record(now - 5 * HOUR_MS, Some((NOW_MS + 72.0 * HOUR_MS as f64) / 1000.0)).unwrap();
    })
    .await;
    assert!(fx.latch_armed(), "the weekly reset another session recorded still holds the account");
    assert!(events(&fx.store, "usage_latch_cleared").await.is_empty());
}

#[tokio::test]
async fn another_sessions_newer_no_reset_hit_survives_and_the_sessions_own_hit_is_cleared() {
    let now = NOW_MS as i64;
    let cap = now - 3 * HOUR_MS;
    let foreign = resume_with("keep-newer", Some(cap), |usage| {
        usage.record(now - HOUR_MS, None).unwrap();
    })
    .await;
    assert!(foreign.latch_armed(), "a hit newer than this session's own cap is another session's");
    assert!(events(&foreign.store, "usage_latch_cleared").await.is_empty());

    let own = resume_with("clear-own", Some(cap), |usage| {
        usage.record(cap, None).unwrap();
    })
    .await;
    assert!(!own.latch_armed(), "POSITIVE CONTROL: the session's own hit, stamped at its cap instant, is cleared");
    assert_eq!(events(&own.store, "usage_latch_cleared").await.len(), 1);
}

#[tokio::test]
async fn the_own_hit_slack_is_inclusive_at_five_seconds() {
    let now = NOW_MS as i64;
    let cap = now - 3 * HOUR_MS;
    let at_slack = resume_with("slack-in", Some(cap), |usage| {
        usage.record(cap + 5_000, None).unwrap();
    })
    .await;
    assert!(!at_slack.latch_armed(), "a hit exactly 5s after the cap is still the session's own");
    let past_slack = resume_with("slack-out", Some(cap), |usage| {
        usage.record(cap + 5_001, None).unwrap();
    })
    .await;
    assert!(past_slack.latch_armed(), "one millisecond more is another session's");
}

#[tokio::test]
async fn a_no_reset_hit_merged_under_an_earlier_reset_is_held_until_its_own_window_ends() {
    let now = NOW_MS as i64;
    // The reset W lands 10s before NOW; the later no-reset hit (at W - 4h) keeps W and its own 6h window runs on past NOW.
    let cap = now - 5 * HOUR_MS - 10_000;
    let held = resume_with("window-ahead", Some(cap), |usage| {
        usage.record(cap, Some((NOW_MS - 10_000.0) / 1000.0)).unwrap();
        usage.record(cap + HOUR_MS, None).unwrap();
    })
    .await;
    assert!(held.latch_armed(), "W has passed but the later hit's window is ahead: the record stays");
    assert!(events(&held.store, "usage_latch_cleared").await.is_empty());

    let unknown_cap = resume_with("window-ahead-unknown", None, |usage| {
        usage.record(cap, Some((NOW_MS - 10_000.0) / 1000.0)).unwrap();
        usage.record(cap + HOUR_MS, None).unwrap();
    })
    .await;
    assert!(unknown_cap.latch_armed(), "an unknown cap instant fails closed");

    let own = resume_with("window-own", Some(cap + HOUR_MS), |usage| {
        usage.record(cap, Some((NOW_MS - 10_000.0) / 1000.0)).unwrap();
        usage.record(cap + HOUR_MS, None).unwrap();
    })
    .await;
    assert!(!own.latch_armed(), "the hit's OWN session clears it once the reset has passed");
}

#[tokio::test]
async fn a_parked_session_before_its_reset_waits() {
    let fx = Fixture::new("wait").await;
    Seed::live("w1", Some(FUTURE), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default());
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(FUTURE));
    assert!(fx.latch_armed(), "the latch stays while nothing resumed");
}

#[tokio::test]
async fn a_reset_exactly_now_is_due() {
    let fx = Fixture::new("exact").await;
    Seed::live("w1", Some(NOW_ISO), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().resumed, ["w1"], "<= now, as the reference compares");
}

#[tokio::test]
async fn a_parked_session_past_its_deadline_with_its_reset_still_ahead_is_abandoned_not_resumed_and_the_latch_stays() {
    let fx = Fixture::new("bail").await;
    Seed::live("w1", Some(FUTURE), Some(LONG_PAST)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(
        report,
        TickReport { bailed: vec!["w1".to_owned()], ..TickReport::default() },
        "the backstop: a deadline past while the reset is ahead"
    );
    assert!(fx.host.resumed.lock().unwrap().is_empty());
    assert!(fx.latch_armed(), "a bail does not relax global awareness");
    let after = row(&fx.store, "w1").await;
    assert_eq!(after.rate_limited_until, None);
    assert_eq!(after.rate_limit_deadline, None);
    assert!(after.rate_limit_bailed_at.is_some(), "the durable needs-a-human marker");
    assert_eq!(after.last_error.as_deref(), Some(&*format!("usage limit not cleared by {LONG_PAST} — auto-resume abandoned")));
    assert_eq!(fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap().recap_count, 0, "the re-cap count is cleared");
    let bailed = events(&fx.store, "rate_limit_bailed").await;
    assert_eq!(bailed.len(), 1);
    let detail = bailed[0].detail.clone().unwrap();
    assert_eq!((detail["deadline"].as_str(), detail["reason"].as_str()), (Some(LONG_PAST), Some("watcher_deadline")));
    assert_eq!(
        *fx.host.nudges.lock().unwrap(),
        [(
            "boss".to_owned(),
            "[loom:rate-limit-watcher-deadline] session w1 hit the usage-limit watcher's give-up deadline — auto-resume has been abandoned; see its lastError."
                .to_owned()
        )]
    );
}

#[tokio::test]
async fn a_recovering_idle_session_ends_its_episode_and_a_busy_one_waits() {
    let fx = Fixture::new("recover").await;
    Seed::live("idle", None, Some(FUTURE)).plant(&fx.store).await;
    Seed::live("busy", None, Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["idle", "busy"]);
    fx.host.busy(&["busy"]);
    fx.arm_latch();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport { recovered: vec!["idle".to_owned()], ..TickReport::default() });
    let idle = row(&fx.store, "idle").await;
    assert_eq!(idle.rate_limit_deadline, None, "the episode ends");
    assert_eq!(
        fx.store.session_loop_breaker_state("idle".to_owned()).await.unwrap().unwrap().recap_count,
        0,
        "and its re-cap count with it"
    );
    assert_eq!(row(&fx.store, "busy").await.rate_limit_deadline.as_deref(), Some(FUTURE), "a busy session is still recovering");
    let recovered = events(&fx.store, "rate_limit_recovered").await;
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].manager_session_id, "idle");
    assert_eq!(recovered[0].detail.as_ref().map(|detail| detail["actor"].clone()), Some(json!("watcher")));
    assert!(fx.latch_armed(), "success does not touch the latch");
}

/// The window between a cap's StopFailure (the queue is held, the turn is over) and the park write: the session looks idle with an old deadline, and
/// a pass there would file a false recovery, or replay the killed turn into the account that just capped it.
#[tokio::test]
async fn a_session_whose_cap_is_being_handled_is_neither_recovered_nor_replayed() {
    let fx = Fixture::new("in-flight").await;
    for id in ["done", "unfinished"] {
        Seed::live(id, None, Some(FUTURE)).plant(&fx.store).await;
    }
    fx.store.session_set_loop_breaker_state("unfinished".to_owned(), Some(NOW_ISO.to_owned()), 1).await.unwrap();
    fx.host.live(&["done", "unfinished"]);
    let marks = [fx.caps.begin("done"), fx.caps.begin("unfinished")];
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default());
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "no replay into the capped account");
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty(), "no false recovery");
    assert_eq!(row(&fx.store, "done").await.rate_limit_deadline.as_deref(), Some(FUTURE));
    drop(marks);
    let after = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(after.recovered, ["done", "unfinished"], "the mark ends with its ticket, and an unfinished resume ends without a replay");
    assert!(after.resumed.is_empty() && fx.host.resumed.lock().unwrap().is_empty());
}

/// A cap's StopFailure can land between the pass's idle check and the end of the episode. The cap's park, deadline, cap instant and re-cap count all
/// survive, no recovery is filed or counted, the killed turn is not replayed, no resume is stamped, and the record the cap armed is left alone.
async fn assert_the_cap_survives(fx: &Fixture) {
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport::default(), "the session is not recovered");
    let after = row(&fx.store, "w1").await;
    assert_eq!(after.rate_limited_until.as_deref(), Some(FUTURE), "the cap's park survives");
    assert_eq!(after.rate_limit_deadline.as_deref(), Some(FAR), "so does its deadline: a parked row with none is never watched again");
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert_eq!((state.last_cap_at.as_deref(), state.recap_count), (Some(NOW_ISO), 2), "and its cap instant and re-cap count");
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty(), "no recovery is filed over a capped session");
    assert!(events(&fx.store, "rate_limit_resumed").await.is_empty());
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "no replay of the killed turn");
    assert!(events(&fx.store, "usage_latch_cleared").await.is_empty());
    assert!(fx.latch_armed(), "the record the cap armed is not dropped");
}

#[tokio::test]
async fn an_unfinished_resume_whose_session_is_capped_mid_step_keeps_the_cap_and_replays_nothing() {
    let fx = Fixture::new("capped-mid-step").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 1).await.unwrap();
    fx.host.live(&["w1"]);
    fx.host.cap_after_check("w1", false);
    fx.arm_latch();
    assert_the_cap_survives(&fx).await;
    assert_eq!(fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap().last_resumed_at, None, "no resume is stamped");
}

#[tokio::test]
async fn a_plainly_recovering_session_capped_mid_step_keeps_the_cap() {
    let fx = Fixture::new("capped-mid-plain").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 1).await.unwrap();
    fx.store.session_record_rate_limit_resume("w1".to_owned(), NOW_ISO.to_owned()).await.unwrap();
    fx.host.live(&["w1"]);
    fx.host.cap_after_check("w1", true);
    fx.arm_latch();
    assert_the_cap_survives(&fx).await;
}

/// A cap writes its instant before its park: ending the episode in the gap, with the instant the step read, must leave that instant and its count.
#[tokio::test]
async fn ending_an_episode_with_a_stale_cap_instant_keeps_the_newer_cap_counters() {
    let fx = Fixture::new("stale-cap-at").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(NOW_ISO.to_owned()), 2).await.unwrap();
    let ended = fx.watcher().succeed("w1", Some(PAST.to_owned())).await.unwrap();
    assert!(!ended);
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert_eq!((state.last_cap_at.as_deref(), state.recap_count), (Some(NOW_ISO), 2));
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty());
}

/// The same instant and no park: the episode ends, and only then is a recovery filed.
#[tokio::test]
async fn ending_an_episode_with_the_cap_instant_the_step_read_clears_it_and_files_the_recovery() {
    let fx = Fixture::new("same-cap-at").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 2).await.unwrap();
    assert!(fx.watcher().succeed("w1", Some(PAST.to_owned())).await.unwrap());
    let after = row(&fx.store, "w1").await;
    assert_eq!(after.rate_limit_deadline, None);
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert_eq!((state.last_cap_at, state.recap_count), (None, 0));
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1);
}

/// A manager's cap-queue is drained by the finish of an unfinished resume as it is by a resume.
#[tokio::test]
async fn an_unfinished_resume_drains_a_managers_cap_queue() {
    let fx = Fixture::new("finish-drain").await;
    Seed { role: "manager", ..Seed::live("m1", None, Some(FUTURE)) }.plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("m1".to_owned(), Some(PAST.to_owned()), 1).await.unwrap();
    fx.host.live(&["m1"]);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().recovered, ["m1"]);
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"]);
}

/// The actor's hold is the second witness: a session a cap still holds is in no state to have recovered, whatever the marker says.
#[tokio::test]
async fn a_session_the_actor_still_holds_is_neither_recovered_nor_replayed() {
    let fx = Fixture::new("held").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(NOW_ISO.to_owned()), 1).await.unwrap();
    fx.host.live(&["w1"]);
    fx.host.hold(&["w1"]);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default());
    assert!(fx.host.resumed.lock().unwrap().is_empty());
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty());
    assert_eq!(row(&fx.store, "w1").await.rate_limit_deadline.as_deref(), Some(FUTURE), "the episode is still open");
}

#[tokio::test]
async fn a_recovering_busy_session_past_its_deadline_is_abandoned() {
    let fx = Fixture::new("hung").await;
    Seed::live("w1", None, Some(LONG_PAST)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.host.busy(&["w1"]);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().bailed, ["w1"]);
}

/// The store's `busy` column is never written in production, so the watcher must ask the live session: a column that says busy over an idle host
/// ends the episode, and an idle column over a busy host does not.
#[tokio::test]
async fn the_watcher_reads_the_live_session_for_busy_never_the_store_column() {
    let fx = Fixture::new("busy-live").await;
    Seed::live("host-busy", None, Some(FUTURE)).plant(&fx.store).await;
    Seed::live("column-busy", None, Some(FUTURE)).plant(&fx.store).await;
    fx.store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET busy = 1 WHERE id = 'column-busy';")?)).await.unwrap();
    fx.host.live(&["host-busy", "column-busy"]);
    fx.host.busy(&["host-busy"]);
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport { recovered: vec!["column-busy".to_owned()], ..TickReport::default() });
    assert_eq!(row(&fx.store, "host-busy").await.rate_limit_deadline.as_deref(), Some(FUTURE), "a turn in flight is still recovering");
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1, "and no false recovery is filed for it");
}

#[tokio::test]
async fn a_session_with_no_live_process_is_left_alone_even_when_due() {
    let fx = Fixture::new("dead").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    Seed { state: "exited", ..Seed::live("w2", Some(PAST), Some(FUTURE)) }.plant(&fx.store).await;
    fx.host.live(&["w2"]);
    assert_eq!(
        fx.watcher().tick(NOW_MS).await.unwrap(),
        TickReport::default(),
        "w1: the store says live but the process is gone; w2: not live"
    );
    assert!(fx.host.resumed.lock().unwrap().is_empty());
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(PAST));
}

#[tokio::test]
async fn a_time_that_does_not_parse_never_comes_due() {
    let fx = Fixture::new("junk").await;
    Seed::live("w1", Some("soon"), Some(FUTURE)).plant(&fx.store).await;
    Seed::live("w2", Some(PAST), Some("later")).plant(&fx.store).await;
    fx.host.live(&["w1", "w2"]);
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report.resumed, ["w2"], "w1's reset is NaN in the reference, so it waits; w2's deadline is NaN, so it can still resume");
    assert!(report.bailed.is_empty());
}

#[tokio::test]
async fn a_loop_breaker_bail_names_its_own_mechanism_and_a_session_with_no_parent_is_not_nudged() {
    let fx = Fixture::new("breaker").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    let detail = serde_json::Map::from_iter([("reason".to_owned(), json!("loop_breaker"))]);
    bail_episode(
        &fx.store,
        &Handle(Arc::clone(&fx.host)),
        "w1",
        "usage-limit loop breaker: 3 consecutive quick re-caps — auto-resume abandoned",
        detail,
    )
    .await
    .unwrap();
    assert_eq!(
        fx.host.nudges.lock().unwrap()[0].1,
        "[loom:rate-limit-loop-breaker] session w1 hit the usage-limit loop breaker — auto-resume has been abandoned; see its lastError."
    );
    bail_episode(&fx.store, &Handle(Arc::clone(&fx.host)), "boss", "x", serde_json::Map::new()).await.unwrap();
    assert_eq!(fx.host.nudges.lock().unwrap().len(), 1, "the manager has no parent to tell");
    assert_eq!(events(&fx.store, "rate_limit_bailed").await.len(), 2);
}

#[tokio::test]
async fn the_first_pass_comes_one_interval_after_the_start_the_rest_no_sooner_and_a_cancel_ends_it() {
    let fx = Fixture::new("cadence").await;
    Seed::live("w1", Some(FAR), Some(FAR)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    let interval = Duration::from_millis(120);
    let running = Arc::new(fx.watcher_every(interval));
    let started = Instant::now();
    let task = tokio::spawn(Arc::clone(&running).run());
    while fx.host.passes.load(Ordering::SeqCst) < 3 {
        tokio::time::timeout(Duration::from_secs(30), fx.host.passed.notified()).await.expect("the ticker stopped ticking");
    }
    fx.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(30), task).await.expect("the ticker ignored the cancel").unwrap();
    let at = fx.host.pass_at.lock().unwrap().clone();
    assert!(
        at[0] - started >= interval,
        "the first pass came {:?} after the start, under the {interval:?} interval (TS: setInterval)",
        at[0] - started
    );
    for pair in at.windows(2) {
        assert!(pair[1] - pair[0] >= interval, "two passes {:?} apart, under the {interval:?} interval", pair[1] - pair[0]);
    }
}

#[tokio::test]
async fn a_stop_aborts_a_pass_that_is_hung_in_the_host_once_the_grace_is_over() {
    let fx = Fixture::new("hung-host").await;
    Seed::live("w1", Some(PAST), Some(FAR)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.host.hang_resume.store(true, Ordering::SeqCst);
    let running = Arc::new(fx.watcher_every(Duration::from_millis(10)));
    let task = tokio::spawn(Arc::clone(&running).run_with_grace(Duration::from_millis(50)));
    tokio::time::timeout(Duration::from_secs(30), fx.host.in_resume.notified()).await.expect("the pass never reached the host");
    fx.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(30), task).await.expect("a stop did not end the watcher over the hung pass").unwrap();
    tokio::time::timeout(Duration::from_secs(30), fx.host.hung_dropped.notified()).await.expect("the hung pass was not aborted");
}

/// A malformed `rate_limit_loop_*` row: the breaker read of this session fails while every other read, the recency window included, succeeds.
async fn corrupt_breaker_row(store: &Store, id: &str) {
    let sql = format!("UPDATE sessions SET rate_limit_loop_recap_count = 'not a number' WHERE id = '{id}';");
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await.unwrap();
}

#[tokio::test]
async fn a_failed_loop_breaker_read_alone_leaves_the_park_in_place_so_the_next_tick_retries() {
    let fx = Fixture::new("breaker-read-fails").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    corrupt_breaker_row(&fx.store, "w1").await;
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default(), "the session's own step failed and is logged");
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(PAST), "the park is NOT cleared: the held turn is not lost");
    assert!(fx.latch_armed(), "and the account record is untouched");
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "nothing was re-submitted");
    assert!(events(&fx.store, "rate_limit_resumed").await.is_empty());
}

#[tokio::test]
async fn one_session_whose_step_fails_stalls_neither_the_resume_nor_the_bail_of_the_sessions_after_it() {
    let fx = Fixture::new("one-bad").await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    Seed::live("w2", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    Seed::live("w3", Some(FUTURE), Some(LONG_PAST)).plant(&fx.store).await;
    fx.host.live(&["w1", "w2", "w3"]);
    corrupt_breaker_row(&fx.store, "w1").await;
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!((report.resumed, report.bailed), (vec!["w2".to_owned()], vec!["w3".to_owned()]));
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(PAST), "the bad session stays parked for the next pass");
    assert_eq!(row(&fx.store, "w2").await.rate_limited_until, None);
    assert!(row(&fx.store, "w3").await.rate_limit_bailed_at.is_some());
}

async fn recovering(tag: &str, cap: Option<&str>, resumed: Option<&str>) -> Fixture {
    let fx = Fixture::new(tag).await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    if let Some(cap) = cap {
        fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(cap.to_owned()), 1).await.unwrap();
    }
    if let Some(resumed) = resumed {
        fx.store.session_record_rate_limit_resume("w1".to_owned(), resumed.to_owned()).await.unwrap();
    }
    fx
}

/// A stop aborted the pass between the park's clear and the resume stamp (or a restart): the session is capped, parked no more, idle, and no resume
/// was stamped since its cap. The interrupted attempt or a human clear already lifted it, so nothing is replayed and nothing is stamped: the watcher
/// closes the episode, and the record's compare-and-clear is what tells this path apart from a plain recovery.
#[tokio::test]
async fn an_idle_session_with_no_resume_stamped_since_its_cap_is_closed_without_a_replay() {
    let fx = recovering("unfinished", Some(PAST), None).await;
    fx.arm_latch();
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport { recovered: vec!["w1".to_owned()], ..TickReport::default() });
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "nothing is replayed");
    assert!(events(&fx.store, "rate_limit_resumed").await.is_empty(), "no resume is claimed");
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap();
    assert!(state.is_none_or(|state| state.last_resumed_at.is_none()), "no resume is stamped");
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1, "the finish clears the record it owns");
    assert!(!fx.latch_armed());
    assert_eq!(row(&fx.store, "w1").await.rate_limit_deadline, None, "the episode is over");
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1);
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap(), TickReport::default(), "and no episode is left for a second pass");
}

#[tokio::test]
async fn an_idle_session_whose_resume_was_stamped_at_or_after_its_cap_is_recovered() {
    for (tag, resumed) in [("stamped-after", "2026-12-02T11:30:00.000Z"), ("stamped-at-cap", PAST)] {
        let fx = recovering(tag, Some(PAST), Some(resumed)).await;
        let report = fx.watcher().tick(NOW_MS).await.unwrap();
        assert_eq!(report, TickReport { recovered: vec!["w1".to_owned()], ..TickReport::default() }, "{tag}");
        assert!(fx.host.resumed.lock().unwrap().is_empty(), "{tag}: a finished resume is not replayed");
    }
}

#[tokio::test]
async fn an_idle_session_whose_resume_was_stamped_before_its_cap_is_closed_as_an_unfinished_resume() {
    let fx = recovering("stamped-before", Some(PAST), Some(LONG_PAST)).await;
    fx.arm_latch();
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().recovered, ["w1"]);
    assert_eq!(
        events(&fx.store, "usage_latch_cleared").await.len(),
        1,
        "a stamp from an older episode proves nothing about this cap, so the unfinished-resume finish ran"
    );
}

#[tokio::test]
async fn an_idle_session_with_no_cap_instant_is_recovered_as_before() {
    let fx = recovering("no-cap", None, None).await;
    assert_eq!(fx.watcher().tick(NOW_MS).await.unwrap().recovered, ["w1"]);
}

#[tokio::test]
async fn a_stop_lets_a_pass_that_is_slow_but_finishing_complete_within_the_grace() {
    let fx = Fixture::new("slow-host").await;
    Seed::live("w1", Some(PAST), Some(FAR)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.host.slow_resume.store(true, Ordering::SeqCst);
    let running = Arc::new(fx.watcher_every(Duration::from_millis(10)));
    let task = tokio::spawn(Arc::clone(&running).run_with_grace(Duration::from_secs(60)));
    tokio::time::timeout(Duration::from_secs(30), fx.host.in_resume.notified()).await.expect("the pass never reached the host");
    fx.cancel.cancel();
    fx.host.release.notify_one();
    tokio::time::timeout(Duration::from_secs(30), task).await.expect("the watcher did not end after its pass finished").unwrap();
    assert_eq!(*fx.host.resumed.lock().unwrap(), ["w1"], "the pass in flight was finished, not cut at the host call");
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert!(state.last_resumed_at.is_some(), "the resume that was submitted is stamped");
    assert_eq!(events(&fx.store, "rate_limit_resumed").await.len(), 1);
}

#[tokio::test]
async fn a_stop_during_a_pass_starts_no_further_session_and_lets_the_one_in_flight_finish() {
    let fx = Fixture::new("stop-between").await;
    Seed::live("w1", Some(PAST), Some(FAR)).plant(&fx.store).await;
    Seed::live("w2", Some(PAST), Some(FAR)).plant(&fx.store).await;
    fx.host.live(&["w1", "w2"]);
    fx.host.slow_resume.store(true, Ordering::SeqCst);
    let running = Arc::new(fx.watcher_every(Duration::from_millis(10)));
    let task = tokio::spawn(Arc::clone(&running).run_with_grace(Duration::from_secs(60)));
    tokio::time::timeout(Duration::from_secs(30), fx.host.in_resume.notified()).await.expect("the pass never reached the host");
    fx.cancel.cancel();
    fx.host.release.notify_one();
    tokio::time::timeout(Duration::from_secs(30), task).await.expect("the watcher did not end after its pass").unwrap();
    let resumed = fx.host.resumed.lock().unwrap().clone();
    assert_eq!(resumed.len(), 1, "the session in flight was finished and no other was started: {resumed:?}");
    let untouched = if resumed[0] == "w1" { "w2" } else { "w1" };
    assert_eq!(row(&fx.store, untouched).await.rate_limited_until.as_deref(), Some(PAST), "the park of the session not reached is kept");
    let stamped = fx.store.session_loop_breaker_state(untouched.to_owned()).await.unwrap().unwrap().last_resumed_at;
    assert!(stamped.is_none(), "and nothing is stamped for it");
    let filed = events(&fx.store, "rate_limit_resumed").await;
    assert_eq!(filed.len(), 1, "one resume event, for the session in flight");
    assert_eq!(filed[0].manager_session_id, resumed[0]);
}

#[tokio::test]
async fn a_pass_that_panics_does_not_end_the_ticker() {
    let fx = Fixture::new("panic").await;
    Seed::live("w1", Some(PAST), Some(FAR)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.host.panic_once.store(true, Ordering::SeqCst);
    let running = Arc::new(fx.watcher_every(Duration::from_millis(10)));
    let task = tokio::spawn(Arc::clone(&running).run());
    tokio::time::timeout(Duration::from_secs(30), fx.host.panicked.notified()).await.expect("the host never panicked");
    while fx.host.resumed.lock().unwrap().is_empty() {
        tokio::time::timeout(Duration::from_secs(30), fx.host.passed.notified()).await.expect("no pass ran after the panic");
    }
    fx.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(30), task).await.expect("the ticker ignored the cancel").unwrap();
    assert_eq!(*fx.host.resumed.lock().unwrap(), ["w1"], "a later pass still ran and resumed it");
}
