//! The periodic snapshot ticker. TS: `DbBackupWatcher` (`orchestration/db-backup.ts`, 131-182).
//!
//! Each tick takes one best-effort snapshot, supplied by the caller as a closure so this module owns only the schedule: off when
//! backups are disabled or the interval is not positive, one snapshot in flight at a time (a tick that finds the previous one still
//! running does nothing), the first tick one full period after the start, and a failing or panicking snapshot never ends the loop.

use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;
use tokio::time::{interval_at, Instant, MissedTickBehavior};

/// Node's `setInterval` limit: a delay outside 1..=this runs at 1 ms.
const MAX_TIMER_MS: f64 = 2_147_483_647.0;

/// What the ticker needs of the resolved `backup` config, and the test cadence from `LOOM_BACKUP_INTERVAL_MS`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WatcherConfig {
    pub enabled: bool,
    pub interval_minutes: f64,
    /// `Number(LOOM_BACKUP_INTERVAL_MS) || undefined`: already `None` for unset, empty, `0` and `NaN`.
    pub interval_ms: Option<f64>,
}

impl WatcherConfig {
    pub fn is_on(&self) -> bool {
        self.enabled && self.interval_minutes > 0.0
    }

    /// The time between ticks, `None` when the ticker is off.
    pub fn period(&self) -> Option<Duration> {
        let ms = self.interval_ms.unwrap_or(self.interval_minutes * 60_000.0);
        let ms = if (1.0..=MAX_TIMER_MS).contains(&ms) { ms } else { 1.0 };
        self.is_on().then(|| Duration::from_millis(ms as u64))
    }
}

#[derive(Clone)]
pub struct BackupWatcher {
    config: WatcherConfig,
    running: Arc<AtomicBool>,
}

/// The mark that a snapshot is in flight. It clears the flag when it is dropped, a panic or a dropped future included, so the snapshot
/// closure must keep it alive for as long as the real work runs: a snapshot abandoned by a timeout while its blocking job goes on must
/// not let the next tick start another.
pub struct InFlight(Arc<AtomicBool>);

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The running ticker. Dropping it stops the schedule; a snapshot already in flight finishes on its own.
pub struct Ticker(JoinHandle<()>);

impl Drop for Ticker {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl BackupWatcher {
    pub fn new(config: WatcherConfig) -> Self {
        Self { config, running: Arc::new(AtomicBool::new(false)) }
    }

    /// One periodic snapshot. `None` when the ticker is off, when a snapshot is already in flight, and when the snapshot fails.
    pub async fn tick<Fut: Future<Output = Option<PathBuf>>>(&self, snapshot: impl FnOnce(InFlight) -> Fut) -> Option<PathBuf> {
        if !self.config.is_on() || self.running.swap(true, Ordering::AcqRel) {
            return None;
        }
        snapshot(InFlight(self.running.clone())).await
    }

    /// Starts the schedule, or does nothing (`None`) when the ticker is off. Must run inside a tokio runtime. Every tick runs as its
    /// own task, so a slow snapshot makes the next tick skip rather than delay the schedule.
    pub fn start<Fut>(&self, snapshot: impl Fn(InFlight) -> Fut + Send + Sync + 'static) -> Option<Ticker>
    where
        Fut: Future<Output = Option<PathBuf>> + Send + 'static,
    {
        let period = self.config.period()?;
        let (watcher, snapshot) = (self.clone(), Arc::new(snapshot));
        Some(Ticker(tokio::spawn(async move {
            let mut timer = interval_at(Instant::now() + period, period);
            timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let (watcher, snapshot) = (watcher.clone(), snapshot.clone());
                tokio::spawn(async move { watcher.tick(|held| snapshot(held)).await });
            }
        })))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use tokio::sync::{mpsc, oneshot};

    use super::*;

    const ON: WatcherConfig = WatcherConfig { enabled: true, interval_minutes: 1.0, interval_ms: None };
    const SECOND: Duration = Duration::from_secs(1);

    fn snapshotted() -> PathBuf {
        PathBuf::from("snapshot")
    }

    /// Runs `work` holding the in-flight mark, as the production snapshot does.
    async fn holding(held: InFlight, work: impl Future<Output = Option<PathBuf>>) -> Option<PathBuf> {
        let _held = held;
        work.await
    }

    async fn never() -> Option<PathBuf> {
        panic!("a snapshot that must not run ran");
    }

    /// The next snapshot call. On the paused clock an hour passes the moment everything is idle, so a tick that never comes fails here.
    async fn next<T>(calls: &mut mpsc::UnboundedReceiver<T>) -> T {
        let waited = tokio::time::timeout(Duration::from_secs(3600), calls.recv()).await;
        waited.expect("no snapshot call within an hour of the schedule").expect("the snapshot channel closed")
    }

    #[test]
    fn the_period_is_the_test_cadence_or_the_minutes() {
        let cadence = |interval_ms| WatcherConfig { interval_ms, ..ON }.period();
        assert_eq!(cadence(None), Some(Duration::from_secs(60)));
        assert_eq!(cadence(Some(400.0)), Some(Duration::from_millis(400)));
        assert_eq!(WatcherConfig { interval_minutes: 0.5, ..ON }.period(), Some(Duration::from_secs(30)));
    }

    #[test]
    fn a_delay_node_cannot_run_is_one_millisecond() {
        let cadence = |ms: f64| WatcherConfig { interval_ms: Some(ms), ..ON }.period();
        assert_eq!(cadence(-5.0), Some(Duration::from_millis(1)));
        assert_eq!(cadence(0.5), Some(Duration::from_millis(1)));
        assert_eq!(cadence(f64::NEG_INFINITY), Some(Duration::from_millis(1)));
        assert_eq!(cadence(MAX_TIMER_MS + 1.0), Some(Duration::from_millis(1)));
        assert_eq!(cadence(MAX_TIMER_MS), Some(Duration::from_millis(MAX_TIMER_MS as u64)));
        assert_eq!(WatcherConfig { interval_minutes: 40_000.0, ..ON }.period(), Some(Duration::from_millis(1)));
    }

    #[test]
    fn a_disabled_ticker_or_one_whose_interval_is_not_positive_has_no_period() {
        for config in [
            WatcherConfig { enabled: false, ..ON },
            WatcherConfig { interval_minutes: 0.0, ..ON },
            WatcherConfig { interval_minutes: -1.0, ..ON },
            WatcherConfig { enabled: false, interval_ms: Some(400.0), ..ON },
            WatcherConfig { interval_minutes: 0.0, interval_ms: Some(400.0), ..ON },
        ] {
            assert_eq!(config.period(), None, "{config:?}");
            assert!(!config.is_on(), "{config:?}");
        }
    }

    #[tokio::test]
    async fn a_ticker_that_is_off_starts_nothing_and_takes_no_snapshot() {
        for config in [WatcherConfig { enabled: false, ..ON }, WatcherConfig { interval_minutes: 0.0, ..ON }] {
            let watcher = BackupWatcher::new(config);
            assert!(watcher.start(|held| holding(held, never())).is_none(), "{config:?}");
            assert_eq!(watcher.tick(|held| holding(held, never())).await, None, "{config:?}");
        }
    }

    #[tokio::test]
    async fn a_tick_runs_the_snapshot_once_and_answers_its_path() {
        let calls = AtomicUsize::new(0);
        let calls = &calls;
        let watcher = BackupWatcher::new(ON);
        let taken = watcher
            .tick(|held| {
                holding(held, async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Some(snapshotted())
                })
            })
            .await;
        assert_eq!((taken, calls.load(Ordering::SeqCst)), (Some(snapshotted()), 1));
    }

    #[tokio::test]
    async fn a_tick_that_finds_a_snapshot_in_flight_does_nothing_and_the_next_one_runs() {
        let watcher = BackupWatcher::new(ON);
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let first = tokio::spawn({
            let watcher = watcher.clone();
            async move {
                watcher
                    .tick(|held| {
                        holding(held, async move {
                            entered_tx.send(()).unwrap();
                            release_rx.await.unwrap();
                            Some(snapshotted())
                        })
                    })
                    .await
            }
        });
        entered_rx.await.unwrap();
        assert_eq!(watcher.tick(|held| holding(held, never())).await, None);
        release_tx.send(()).unwrap();
        assert_eq!(first.await.unwrap(), Some(snapshotted()));
        assert_eq!(watcher.tick(|held| holding(held, async { Some(snapshotted()) })).await, Some(snapshotted()), "the flag was left set");
    }

    #[tokio::test]
    async fn a_snapshot_that_panics_or_fails_does_not_block_the_next_tick() {
        let watcher = BackupWatcher::new(ON);
        let panicked = tokio::spawn({
            let watcher = watcher.clone();
            async move { watcher.tick(|held| holding(held, never())).await }
        })
        .await;
        assert!(panicked.is_err());
        assert_eq!(watcher.tick(|held| holding(held, async { None })).await, None);
        assert_eq!(watcher.tick(|held| holding(held, async { Some(snapshotted()) })).await, Some(snapshotted()), "the flag was left set");
    }

    /// A paused clock: each wait is for the snapshot to be called, and the runtime advances time only when everything is idle.
    #[tokio::test(start_paused = true)]
    async fn the_first_snapshot_comes_one_period_after_the_start_and_then_every_period() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let ticker = BackupWatcher::new(ON)
            .start(move |held| {
                called.send(Instant::now()).unwrap();
                holding(held, async { Some(snapshotted()) })
            })
            .unwrap();
        let started = Instant::now();
        let first = next(&mut calls).await;
        let second = next(&mut calls).await;
        assert_eq!((first - started, second - first), (Duration::from_secs(60), Duration::from_secs(60)));
        drop(ticker);
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_taken_before_the_first_period_has_passed() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let _ticker = BackupWatcher::new(ON)
            .start(move |held| {
                called.send(()).unwrap();
                holding(held, async { Some(snapshotted()) })
            })
            .unwrap();
        tokio::task::yield_now().await; // the ticker's first poll, which anchors its first deadline at t = 0
        tokio::time::advance(Duration::from_secs(60) - SECOND).await;
        assert!(calls.try_recv().is_err(), "a snapshot ran before the first period");
        tokio::time::advance(SECOND).await;
        next(&mut calls).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_snapshot_makes_the_following_ticks_skip_and_never_overlaps() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let running = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let _ticker = BackupWatcher::new(ON)
            .start({
                let (running, most) = (running.clone(), most.clone());
                move |held| {
                    called.send(()).unwrap();
                    let (running, most) = (running.clone(), most.clone());
                    holding(held, async move {
                        most.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_secs(150)).await;
                        running.fetch_sub(1, Ordering::SeqCst);
                        Some(snapshotted())
                    })
                }
            })
            .unwrap();
        // Ticks at 60 s, 120 s (skipped: the first is running until 210 s), 180 s (skipped), 240 s (runs).
        next(&mut calls).await;
        tokio::time::sleep(Duration::from_secs(60 + 150)).await;
        next(&mut calls).await;
        assert!(calls.try_recv().is_err(), "a skipped tick still took a snapshot");
        assert_eq!(most.load(Ordering::SeqCst), 1, "two snapshots ran at once");
    }

    #[tokio::test(start_paused = true)]
    async fn a_panicking_snapshot_does_not_end_the_schedule() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let _ticker = BackupWatcher::new(ON)
            .start(move |held| {
                called.send(()).unwrap();
                holding(held, never())
            })
            .unwrap();
        next(&mut calls).await;
        next(&mut calls).await;
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_the_ticker_stops_the_schedule() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let ticker = BackupWatcher::new(ON)
            .start(move |held| {
                called.send(()).unwrap();
                holding(held, async { Some(snapshotted()) })
            })
            .unwrap();
        next(&mut calls).await;
        drop(ticker);
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert!(calls.try_recv().is_err(), "a snapshot ran after the stop");
    }
}
